"""Session transcript capture and markdown archival."""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import stat
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ciao.agent_paths import claude_projects_dir
from ciao.claude_sessions import (
    SessionMessage,
    get_session_messages,
    is_visible_message,
    parse_transcript_entries,
    read_session_file,
    to_session_message,
    validate_uuid,
)
from ciao.frontmatter import yaml_scalar
from ciao.os_support.private import is_private_descriptor_strict
from ciao.memory_policy import is_unattended_turn
from ciao.models import (
    DEFAULT_CHAT_TITLE,
    AgentRequest,
    AssistantTextDelta,
    ChatContext,
    PromptParts,
    ThinkingEvent,
    ToolUseEvent,
    verified_prompt_parts,
)


logger = logging.getLogger(__name__)
_MAX_QUEUE_CHAT_EVIDENCE_CHARS = 12_000

# The SDK's slash-command / auto-activation marker, injected into an
# assistant's text when a skill is loaded without a tool call. Either plain
# ``<command-name>name</command-name>`` or namespaced ``plugin:name``; the full
# inner string is kept so namespaced skills stay distinct.
_SKILL_MARKER_RE = re.compile(r"<command-name>([^<\s]+)</command-name>")

# Turn-journal flush cadence: buffered event records spill to disk when this
# many seconds have elapsed since the last write or the buffer grows past the
# entry cap, whichever comes first. A crash loses at most this much tail.
_JOURNAL_FLUSH_SECONDS = 0.25
_JOURNAL_FLUSH_ENTRIES = 32


class TextStepJoiner:
    """Join one reply's top-level text steps into the text a stop persists.

    The live view draws each text step as its own block, and a tool call or a
    thinking block separates one step from the next. Concatenating the deltas
    with no separator reloads as "I'll check the file.The file says". A step
    boundary is recorded with :meth:`boundary`; the next text delta is then
    preceded by a paragraph break, made from just enough newlines that the
    reply never gets a leading break, a doubled one or a trailing one.
    """

    def __init__(self) -> None:
        self._parts: list[str] = []
        self._pending_break = False

    def feed(self, event: Any) -> None:
        """Advance the join for one stream event; subagent events are ignored."""
        if getattr(event, "parent_tool_use_id", None) is not None:
            return
        if isinstance(event, AssistantTextDelta):
            self.add(event.text)
        elif isinstance(event, (ToolUseEvent, ThinkingEvent)):
            self.boundary()

    def boundary(self) -> None:
        if self._parts:
            self._pending_break = True

    def add(self, text: str) -> None:
        if not text:
            return
        if self._pending_break:
            self._pending_break = False
            self._trim_trailing_blanks()
            leading = len(text) - len(text.lstrip("\n"))
            separator = "\n" * max(0, 2 - self._trailing_newlines() - leading)
            if separator:
                self._parts.append(separator)
        self._parts.append(text)

    def _trim_trailing_blanks(self) -> None:
        # "Working on " + break reads as trailing spaces in the stored reply.
        while self._parts:
            last = self._parts[-1].rstrip(" \t")
            if last:
                self._parts[-1] = last
                return
            self._parts.pop()

    def _trailing_newlines(self) -> int:
        count = 0
        for part in reversed(self._parts):
            stripped = part.rstrip("\n")
            count += len(part) - len(stripped)
            if stripped:
                break
        return count

    @property
    def text(self) -> str:
        return "".join(self._parts)


class FinalAnswerTracker:
    """Track the assistant text block a turn ends on.

    The live view commits accumulated text to the Activity trace whenever a
    tool call fires, so the response bubble is the text streamed after the
    turn's last top-level tool call. A thinking block does not end that
    bubble: the client keeps streaming into the same bubble across it. Text
    from inside a subagent carries a ``parent_tool_use_id`` and belongs to the
    subagent's own transcript, so it is ignored here.

    ``split`` reports whether a tool call separated the tracked text from what
    came before, which lets a caller tell "the answer is this later block"
    from "this provider streams one block and the terminal result is all there
    is". Only top-level events feed it; nothing is persisted.
    """

    def __init__(self) -> None:
        # Fragments, not one growing string: a turn can stream thousands of
        # deltas and `+=` on the accumulated text would copy it each time.
        # Same shape as TextStepJoiner's.
        self._parts: list[str] = []
        self._split = False

    def feed(self, event: Any) -> None:
        """Advance the tracker for one stream event."""
        if getattr(event, "parent_tool_use_id", None) is not None:
            return
        if isinstance(event, AssistantTextDelta):
            self._parts.append(event.text)
        elif isinstance(event, ToolUseEvent):
            # A result frame marks a call's completion; it paints no trace
            # line and does not end the response bubble, so only a call does.
            if event.type == "tool_result":
                return
            self._parts.clear()
            self._split = True

    @property
    def text(self) -> str:
        return "".join(self._parts).strip()

    @property
    def split(self) -> bool:
        return self._split


class TurnJournal:
    """Append-only crash journal for one in-flight turn.

    The normalized transcript (``record_turn``) is written only at end of
    turn, so a server crash or provider abort mid-turn previously lost the
    whole exchange. The journal mirrors the stream's user-visible events as
    JSON lines while the turn runs; on normal completion ``finish()`` deletes
    the file. A file left behind by a crash is folded back into the transcript
    as an ``is_partial`` turn by :meth:`TranscriptStore.recover_journals`.

    Writes are synchronous on purpose: cancellation cannot interrupt them
    mid-line, so no shield wrapper is needed around finalization.
    """

    def __init__(self, journal_dir: Path, provider: str) -> None:
        self._dir = journal_dir
        self._provider = provider
        self._path: Path | None = None
        self._handle: Any = None
        self._buffer: list[str] = []
        self._last_flush = 0.0
        # The elapsed deadline used to be checked only from `append()`, so a
        # turn that emitted a short burst and then went quiet held those records
        # until the next one arrived - a crash in the quiet stretch lost an
        # arbitrarily old reply rather than the documented 250ms tail. A timer
        # makes the deadline real; it fires on its own thread, so the buffer and
        # the handle are guarded.
        self._lock = threading.Lock()
        self._timer: threading.Timer | None = None

    @property
    def active(self) -> bool:
        return self._handle is not None

    def begin(self, header: dict[str, Any]) -> None:
        """Create the journal file and write the header record.

        Failures are log-only: a broken journal must never break the turn.
        """
        try:
            self._dir.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S")
            name = f"{_safe_slug(self._provider)}-{stamp}-{id(self):x}.jsonl"
            self._path = self._dir / name
            self._handle = self._path.open("a", encoding="utf-8", newline="")
            self._last_flush = time.monotonic()
            # Header goes straight to disk so a crash before any event still
            # leaves a recoverable prompt + provider record.
            self._handle.write(
                json.dumps({"type": "begin", **header}, ensure_ascii=False) + "\n"
            )
            self._handle.flush()
        except OSError:
            logger.exception("Failed opening turn journal under %s", self._dir)
            self._handle = None

    def append(self, record: dict[str, Any]) -> None:
        with self._lock:
            if self._handle is None:
                return
            self._buffer.append(json.dumps(record, ensure_ascii=False))
            now = time.monotonic()
            if (
                len(self._buffer) >= _JOURNAL_FLUSH_ENTRIES
                or now - self._last_flush >= _JOURNAL_FLUSH_SECONDS
            ):
                self._flush_locked()
            else:
                self._arm_locked()

    def flush(self) -> None:
        with self._lock:
            self._flush_locked()

    def _arm_locked(self) -> None:
        """Make sure the buffered tail lands even if nothing else arrives."""
        if self._timer is not None:
            return
        delay = max(0.0, _JOURNAL_FLUSH_SECONDS - (time.monotonic() - self._last_flush))
        timer = threading.Timer(delay, self._flush_from_timer)
        timer.daemon = True
        self._timer = timer
        timer.start()

    def _cancel_locked(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def _flush_from_timer(self) -> None:
        with self._lock:
            self._timer = None
            self._flush_locked()

    def _flush_locked(self) -> None:
        self._cancel_locked()
        if self._handle is None or not self._buffer:
            return
        try:
            self._handle.write("\n".join(self._buffer) + "\n")
            self._handle.flush()
        except OSError:
            logger.exception("Failed writing turn journal %s", self._path)
        finally:
            self._buffer.clear()
            self._last_flush = time.monotonic()

    def mark_committed(self) -> None:
        """Record that the normalized turn is durably written.

        ``record_turn`` and ``finish`` are two steps, and a process death
        between them left behind a journal whose turn was ALREADY in the
        transcript - recovery then folded it in a second time, duplicating the
        prompt and the reply into history, the archive and the insights input,
        after exactly the crash the journal exists to survive. A journal
        carrying this marker is dropped by recovery instead of replayed.
        """
        with self._lock:
            if self._handle is None:
                return
            self._buffer.append(json.dumps({"type": "committed"}, ensure_ascii=False))
            self._flush_locked()

    def finish(self) -> None:
        """Close and delete the journal — the turn completed normally."""
        with self._lock:
            self._flush_locked()
            self._finish_locked()

    def _finish_locked(self) -> None:
        if self._handle is not None:
            try:
                self._handle.close()
            except OSError:
                pass
            self._handle = None
        if self._path is not None:
            try:
                self._path.unlink(missing_ok=True)
            except OSError:
                logger.exception("Failed removing turn journal %s", self._path)
            self._path = None


def _journal_event_record(event: Any) -> dict[str, Any] | None:
    """Map a stream event to its compact journal record (None = skip).

    Only top-level events are journalled: subagent text belongs to the
    subagent, so recovery joins the same text a live stop persists.
    """
    type_name = type(event).__name__
    if getattr(event, "parent_tool_use_id", None) is not None:
        return None
    if type_name == "AssistantTextDelta":
        text = getattr(event, "text", "")
        return {"type": "text", "text": text} if text else None
    if type_name == "ToolUseEvent":
        return {"type": "tool", "name": getattr(event, "tool_name", "") or "tool"}
    if type_name == "ThinkingEvent":
        # Not recoverable content, but a step boundary for the joined text.
        return {"type": "break"}
    if type_name == "ResultEvent":
        return {"type": "result", "is_error": bool(getattr(event, "is_error", False))}
    # System/permission events carry no recoverable reply content.
    return None


def compact_tool_calls(tool_events: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """The per-call facts a turn keeps for the archive's ``### Tools`` section.

    Only the tool name, the input size and the error flag survive. The input and the
    result themselves are never stored here: they can hold secrets and are
    large.
    """
    calls: list[dict[str, Any]] = []
    for event in tool_events or []:
        if not isinstance(event, dict):
            continue
        call: dict[str, Any] = {"name": str(event.get("name") or "tool")}
        input_chars = event.get("input_chars")
        if isinstance(input_chars, int) and not isinstance(input_chars, bool):
            call["input_chars"] = input_chars
        if event.get("error") is True:
            call["error"] = True
        calls.append(call)
    return calls


def _tool_call_line(call: dict[str, Any]) -> str:
    """One ``### Tools`` row: ``- Bash · in 120 · error``."""
    name = " ".join(str(call.get("name") or "tool").split())
    parts = [f"- {name}"]
    input_chars = call.get("input_chars")
    if isinstance(input_chars, int):
        parts.append(f"in {input_chars:,}")
    if call.get("error") is True:
        parts.append("error")
    return " · ".join(parts)


def _now_iso() -> str:
    return datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


# The injected-context envelope stays in the stored turns — chat recovery
# parses its [CONTEXT]/[Project] lines to re-home a transcript — and is only
# stripped when turns are rendered as visible chat rows.
_INJECTED_CONTEXT_RE = re.compile(r"(?s)^\[CIAO_CONTEXT_BEGIN\].*?\[CIAO_CONTEXT_END\]\s*")
_RECALL_DIR = ".ciao-recall"


def _safe_slug(value: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", value).strip("-._")
    return cleaned or "session"


def _coerce_int(value: Any) -> int | None:
    if value is None:
        return None
    try:
        return int(str(value))
    except (TypeError, ValueError):
        return None


# ── Live transcript storage ────────────────────────────────────────────────
#
# A chat's live transcript is ``<provider>.json`` (the base, the format every
# release has written) plus ``<provider>.turns.jsonl`` beside it: an append-only
# log with one record per turn recorded since the base was last written. A turn
# costs one appended line instead of a rewrite of the whole transcript; the log
# is folded into the base (compacted) once it outgrows it, before an archive,
# and at engine shutdown. Every reader goes through ``read_transcript_file`` (or
# ``merge_transcript``), which applies the log onto the base.
#
# Each record carries a ``journal_id`` that its turn keeps in the base after a
# compaction, so a record already in the base is skipped: a crash between the
# base replace and the log unlink cannot duplicate a turn. A crash mid-append
# leaves a last line without its newline; readers ignore it and the next append
# truncates the unfinished suffix before writing the next complete line.
#
# An engine older than this format reads only the base: it sees every turn up
# to the last successful compaction, and a
# rewrite of the base by it keeps the ids, so log records it never saw are
# appended again when this engine reads the transcript.

TURN_LOG_SUFFIX = ".turns.jsonl"
#: Fold the log into the base once it is this large and larger than the base,
#: which keeps a compaction's cost amortized to a constant per turn.
TURN_LOG_COMPACT_MIN_BYTES = 256 * 1024


def turn_log_path(base: Path) -> Path:
    """The append-only turn log that sits beside the base transcript ``base``."""
    return base.with_name(base.stem + TURN_LOG_SUFFIX)


def parse_turn_log(raw: bytes, *, strict: bool = False) -> list[dict[str, Any]]:
    """The complete records of a turn log; a torn or malformed line is skipped."""
    records: list[dict[str, Any]] = []
    lines = raw.split(b"\n")
    # The segment after the last newline is either empty or a torn append.
    for line in lines[:-1]:
        try:
            record = json.loads(line)
            if not (isinstance(record, dict) and isinstance(record.get("turn"), dict)
                    and isinstance(record.get("init"), dict) and isinstance(record.get("set"), dict)
                    and isinstance(record.get("id"), str) and record["id"]
                    and record["turn"].get("journal_id") == record["id"]):
                raise ValueError("invalid transcript turn record")
        except (ValueError, UnicodeDecodeError):
            if strict:
                raise
            continue
        records.append(record)
    return records


def merge_transcript(base: object, records: list[dict[str, Any]]) -> dict[str, Any]:
    """Apply turn-log ``records`` onto a decoded ``base`` transcript (not mutated)."""
    transcript: dict[str, Any] = dict(base) if isinstance(base, dict) else {}
    if not records:
        return transcript
    turns = transcript.get("turns")
    turns = list(turns) if isinstance(turns, list) else []
    if transcript:
        transcript["turns"] = turns
    seen = {turn.get("journal_id") for turn in turns if isinstance(turn, dict) and turn.get("journal_id")}
    for record in records:
        if record["id"] in seen:
            continue
        seen.add(record["id"])
        if not transcript:
            init = record.get("init")
            transcript = dict(init) if isinstance(init, dict) else {}
            turns = []
            transcript["turns"] = turns
        label = record.get("context_label")
        if label and transcript.get("context_label") in ("", None, DEFAULT_CHAT_TITLE):
            transcript["context_label"] = label
        updates = record.get("set")
        if isinstance(updates, dict):
            transcript.update({key: value for key, value in updates.items() if key != "turns"})
        turns.append(record["turn"])
    return transcript


def _read_transcript_part(path: Path, directory_fd: int | None = None) -> bytes | None:
    try:
        fd = os.open(path if directory_fd is None else path.name,
                     os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as handle:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(f"not a regular transcript file: {path}")
        return handle.read()


def read_transcript_file(base: Path, *, strict: bool = False, directory_fd: int | None = None) -> dict[str, Any]:
    """Read the log first: a concurrent fold may repeat its IDs in the base,
    but can never remove them from both halves of this snapshot.
    Destructive callers require a valid complete record for every terminated line.
    """
    try:
        raw = _read_transcript_part(turn_log_path(base), directory_fd)
        base_raw = _read_transcript_part(base, directory_fd)
        data = json.loads(base_raw) if base_raw is not None else {}
        if base_raw is not None and not (isinstance(data, dict) and isinstance(data.get("turns"), list)
                                         and all(isinstance(turn, dict) and isinstance(turn.get("journal_id", ""), str)
                                                 for turn in data["turns"])):
            raise ValueError(f"invalid transcript base: {base}")
        return merge_transcript(data, parse_turn_log(raw or b"", strict=strict))
    except (OSError, ValueError):
        if strict:
            raise
        return {}


def live_transcript_files(directory: Path) -> list[Path]:
    """The base path of every live transcript in one chat's directory.

    A transcript may so far exist only as its turn log, so the base path is
    returned whether or not the base file exists.
    """
    stems: set[str] = set()
    try:
        for entry in directory.iterdir():
            name = entry.name
            if name.endswith(TURN_LOG_SUFFIX):
                stems.add(name[: -len(TURN_LOG_SUFFIX)])
            elif name.endswith(".json") and entry.is_file():
                stems.add(name[: -len(".json")])
    except OSError:
        return []
    return [directory / f"{stem}.json" for stem in sorted(stems) if stem]


@contextmanager
def _directory(path: Path | str, *, relative_to: int | None = None) -> Iterator[int]:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=relative_to)
    try:
        yield fd
    finally:
        os.close(fd)


@contextmanager
def _chat_directory(base: Path) -> Iterator[int | None]:
    """Anchor at the runtime's transcripts directory, then the chat. Only a
    missing directory is empty; symlinks and other I/O errors propagate."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        root_fd = os.open(base.parent.parent, flags)
    except FileNotFoundError:
        yield None
        return
    try:
        try:
            chat_fd = os.open(base.parent.name, flags, dir_fd=root_fd)
        except FileNotFoundError:
            yield None
            return
        try:
            yield chat_fd
        finally:
            os.close(chat_fd)
    finally:
        os.close(root_fd)


def _sync_directory(path: Path | int) -> None:
    if isinstance(path, int):
        os.fsync(path)
    else:
        with _directory(path) as fd:
            os.fsync(fd)


def _durable_directory(path: Path) -> None:
    if not path.parent.exists():
        _durable_directory(path.parent)
    path.mkdir(mode=0o700, exist_ok=True)
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise OSError(f"not a transcript directory: {path}")
    # The name may exist because a previous mkdir's parent sync failed.
    _sync_directory(path.parent)


@contextmanager
def _archive_directory(anchor: Path, path: Path) -> Iterator[int]:
    """Durably link every component back to the established workspace root.

    Replay every parent fsync: a visible name may be left by a previous
    failed mkdir/sync, even if that attempt was made by an earlier engine.
    """
    parts = path.relative_to(anchor).parts
    if ".." in parts:
        raise ValueError("archive directory escapes workspace")
    fd = os.open(anchor, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in parts:
            try:
                os.mkdir(part, 0o700, dir_fd=fd)
            except FileExistsError:
                pass
            _sync_directory(fd)
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def _write_atomically(path: Path, text: str, directory_fd: int) -> None:
    tmp = f".{path.name}.{uuid.uuid4().hex}.tmp"
    fd = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_WRONLY, 0o600, dir_fd=directory_fd)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            if not is_private_descriptor_strict(fd):
                raise OSError(f"transcript temp file is not private: {path}")
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path.name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
        _sync_directory(directory_fd)
    finally:
        try:
            os.unlink(tmp, dir_fd=directory_fd)
        except FileNotFoundError:
            pass


class TranscriptStore:
    """Persist in-progress provider sessions and archive them on demand."""

    def __init__(self, runtime_root: Path, archive_root: Path, *, archive_anchor: Path | None = None) -> None:
        self._runtime_root = runtime_root
        self._archive_root = archive_root
        self._archive_anchor = archive_anchor if archive_anchor is not None else (
            runtime_root.parent if archive_root.is_relative_to(runtime_root.parent) else archive_root.parent
        )
        self._archive_root_for: Callable[[str], Path] | None = None
        self._v1_migrated = False
        # Serializes appends and compactions: a streaming turn end and a
        # partial-turn fold in one process must not interleave records.
        self._write_lock = threading.RLock()

    def set_archive_root_resolver(self, resolver: Callable[[str], Path]) -> None:
        """Route each chat's archive to the root *resolver* names for its key.

        Wired by ``main`` once the project manager exists. Without it every chat
        archives under the constructor's ``archive_root``.
        """
        self._archive_root_for = resolver

    def record_turn(
        self,
        request: AgentRequest,
        *,
        ctx: ChatContext,
        response_text: str,
        effective_model: str,
        session_id: str | None,
        usage: dict[str, str],
        quota: dict[str, str],
        input_kind: str,
        context_label: str = "",
        provider: str = "claude",
        tool_events: list[dict[str, Any]] | None = None,
        is_error: bool = False,
        is_partial: bool = False,
        origin: str = "",
        foreground_origin: str = "",
        warning: str = "",
    ) -> None:
        # Appended, not rewritten: the record says how to build the transcript
        # when it is the first turn, and what to update on the existing one.
        init = {
            "provider": provider,
            "started_at": _now_iso(),
            "selected_model": request.model,
            "session_id": session_id or request.resume_session or "",
            "context_key": ctx.key,
            "context_label": context_label,
        }
        updates: dict[str, Any] = {"updated_at": _now_iso(), "selected_model": request.model}
        if session_id:
            updates["session_id"] = session_id
        # Record where the human display text starts, without copying it. An
        # injected delimiter or file expansion must never become Queue evidence.
        prompt = request.visible_prompt
        human_start: int | None = None
        if not (origin or foreground_origin or request.unattended or request.compact or request.exclude_queue_evidence):
            prefix = request.injected_context_prefix
            if prefix and request.display_prompt.startswith(prefix):
                human_start = len(prefix)
            elif not prefix and not prompt.startswith("[CIAO_CONTEXT_BEGIN]"):
                human_start = 0
        parts: PromptParts = ()
        if foreground_origin == "excluded" and not (origin or request.unattended or request.compact or request.exclude_queue_evidence):
            parts = verified_prompt_parts(
                request.archive_prompt_parts, prompt.removeprefix(request.injected_context_prefix)
            )
            if parts:
                prompt = "\n\n".join(text for _, text in parts)
        turn = (
            {
                "timestamp": _now_iso(),
                "input_kind": input_kind,
                "prompt": prompt,
                # Foreground notices still own the turn index recorded by the
                # chat registry. Keep their provenance separate from native
                # background notices, which do not own a foreground index.
                "foreground_origin": foreground_origin,
                "queue_human_start": human_start,
                **({"prompt_parts": parts} if parts else {}),
                "mode": request.mode,
                "resume_session": request.resume_session or "",
                "image_count": len(request.images),
                "response": response_text,
                "is_error": is_error,
                "effective_model": effective_model or request.model,
                "usage": usage,
                "quota": quota,
                "tool_events": list(tool_events or []),
                "tool_calls": compact_tool_calls(tool_events),
                # A force-stopped turn is durable but incomplete; renderers
                # already treat this flag as "the reply was cut short".
                **({"is_partial": True} if is_partial else {}),
                **({"warning": warning} if warning else {}),
                **({"origin": origin} if origin else {}),
            }
        )
        # A turn recorded before auto-title landed (the provider-error path
        # records turn 1 under the placeholder) must not pin the placeholder on
        # the archive: the reader lets a real title replace it.
        self._append_turn(ctx, provider, turn, init=init, updates=updates, context_label=context_label)

    def open_turn_journal(self, ctx: ChatContext, provider: str = "claude") -> TurnJournal:
        """Create a crash journal for one in-flight turn of this chat."""
        return TurnJournal(
            self._runtime_root / "transcripts" / ctx.key / "journal", provider
        )

    def record_partial_turn(
        self,
        ctx: ChatContext,
        *,
        provider: str,
        prompt: str,
        response_text: str,
        tool_events: list[dict[str, Any]] | None = None,
        started_at: str = "",
        journal_path: Path | None = None,
        foreground_origin: str = "",
        prompt_parts: PromptParts = (),
    ) -> bool:
        """Append an ``is_partial`` turn recovered from a crash journal.

        Returns whether a turn was actually appended, so the caller's count
        reports recoveries rather than journals seen.

        Idempotent on the journal's own name. `_append_turn` and the unlink
        below are two steps: a death between them - or an unlink that simply
        raises - leaves a journal whose turn is ALREADY durable, and the next
        startup folded it in again, duplicating the prompt and the reply after
        exactly the crash recovery exists to survive.

        A `committed` marker (as the normal turn path uses) would only narrow
        that window, because a death before the marker still replays a durable
        turn. Stamping the turn with the journal filename - which is unique per
        turn - and checking for it first closes the window wherever the crash
        lands.
        """
        source = journal_path.name if journal_path is not None else ""
        transcript = self._load_current(ctx, provider)
        if source and transcript:
            for turn in transcript.get("turns") or []:
                if turn.get("recovered_from") == source:
                    # Already folded in by an earlier startup; this journal only
                    # outlived its own unlink.
                    self._drop_journal(journal_path)
                    return False
        init = {
            "provider": provider,
            "started_at": started_at or _now_iso(),
            "selected_model": "",
            "session_id": "",
            "context_key": ctx.key,
        }
        turn = (
            {
                "timestamp": started_at or _now_iso(),
                "input_kind": "recovered",
                "prompt": prompt,
                **({"foreground_origin": foreground_origin} if foreground_origin else {}),
                **({"prompt_parts": prompt_parts} if prompt_parts else {}),
                "mode": "",
                "resume_session": "",
                "image_count": 0,
                "response": response_text,
                "is_error": False,
                "is_partial": True,
                "effective_model": "",
                "usage": {},
                "quota": {},
                "tool_events": list(tool_events or []),
                "tool_calls": compact_tool_calls(tool_events),
                # The journal this turn came from, so a replay can recognise it.
                "recovered_from": source,
            }
        )
        self._append_turn(ctx, provider, turn, init=init, updates={"updated_at": _now_iso()})
        self._drop_journal(journal_path)
        return True

    def _drop_journal(self, journal_path: Path | None) -> None:
        if journal_path is None:
            return
        try:
            journal_path.unlink(missing_ok=True)
        except OSError:
            logger.exception("Failed removing recovered journal %s", journal_path)

    def recover_journals(self) -> int:
        """Fold journals left behind by crashed turns into their transcripts.

        Runs once at startup. Each leftover journal becomes one ``is_partial``
        turn (recovered prompt + streamed text + tool names); the journal file
        is deleted after a successful fold. Returns the number recovered.
        """
        journals_root = self._runtime_root / "transcripts"
        if not journals_root.exists():
            return 0
        recovered = 0
        for journal_file in sorted(journals_root.glob("*/journal/*.jsonl")):
            try:
                provider = "claude"
                prompt = ""
                foreground_origin = ""
                prompt_parts: PromptParts = ()
                started_at = ""
                committed = False
                steps = TextStepJoiner()
                tool_events: list[dict[str, Any]] = []
                with journal_file.open("r", encoding="utf-8") as handle:
                    for line in handle:
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            record = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        kind = record.get("type")
                        if kind == "begin":
                            provider = str(record.get("provider") or "claude")
                            prompt = str(record.get("prompt") or "")
                            foreground_origin = str(record.get("foreground_origin") or "")
                            prompt_parts = verified_prompt_parts(record.get("prompt_parts"), prompt)
                            started_at = str(record.get("started_at") or "")
                        elif kind == "text":
                            steps.add(str(record.get("text") or ""))
                        elif kind == "tool":
                            steps.boundary()
                            tool_events.append({
                                "id": "",
                                "name": str(record.get("name") or "tool"),
                                "input": {"summary": ""},
                            })
                        elif kind == "break":
                            steps.boundary()
                        elif kind == "committed":
                            committed = True
                if committed:
                    # The turn is already in the transcript; this journal only
                    # outlived the unlink. Replaying it would duplicate the
                    # exchange, so drop it and move on.
                    journal_file.unlink(missing_ok=True)
                    continue
                ctx = ChatContext(chat_id=0, key_override=journal_file.parent.parent.name)
                appended = self.record_partial_turn(
                    ctx,
                    provider=provider,
                    prompt=prompt,
                    response_text=steps.text.strip(),
                    tool_events=tool_events,
                    started_at=started_at,
                    journal_path=journal_file,
                    foreground_origin=foreground_origin,
                    prompt_parts=prompt_parts,
                )
                # Only a real append counts: a journal that outlived its own
                # unlink is dropped, not recovered, and reporting it would
                # claim a turn was restored twice.
                recovered += 1 if appended else 0
            except (OSError, json.JSONDecodeError):
                logger.exception("Failed recovering turn journal %s", journal_file)
        if recovered:
            logger.info("Recovered %d partial turn(s) from crash journals", recovered)
        return recovered

    def archive_session(
        self,
        *,
        ctx: ChatContext,
        active_model: str,
        last_effective_model: str,
        session_id: str,
        provider: str = "claude",
        queue_evidence: Callable[[str], None] | None = None,
        consume_current: bool = True,
        staging_directory: Path | None = None,
    ) -> Path | None:
        with self._write_lock:
            self._maybe_migrate_v1()
            base = self._current_path(ctx, provider)
            with _chat_directory(base) as chat_fd:
                if chat_fd is None:
                    return None
                transcript = read_transcript_file(base, strict=True, directory_fd=chat_fd)
                if not transcript or not transcript.get("turns"):
                    return None
                ended_at = _now_iso()
                transcript["ended_at"] = ended_at
                transcript["active_model"] = active_model
                transcript["last_effective_model"] = last_effective_model or active_model
                transcript["session_id"] = transcript.get("session_id") or session_id
                body = self._render_markdown(transcript)
                archive_dir = staging_directory or self._archive_dir(ctx, provider)
                started_at = str(transcript.get("started_at") or ended_at).replace(":", "-")
                session_slug = _safe_slug(str(transcript.get("session_id") or "no-session-id"))
                path = archive_dir / f"{started_at}-{session_slug}.md"
                with _archive_directory(self._archive_anchor, archive_dir) as archive_fd:
                    _write_atomically(path, body, archive_fd)
                if consume_current:
                    self._delete_open(base, chat_fd)
        if queue_evidence is not None:
            queue_evidence(self._queue_human_evidence(transcript))
        return path

    def current_path(self, ctx: ChatContext, provider: str = "claude") -> Path:
        return self._current_path(ctx, provider)

    def delete_current(self, ctx: ChatContext, provider: str = "claude") -> None:
        """Delete an in-progress normalized transcript after an explicit delete."""

        self._delete_current(ctx, provider)

    def archive_dir(self, ctx: ChatContext, provider: str = "claude") -> Path:
        return self._archive_dir(ctx, provider)

    def peek_turn_count(self, ctx: ChatContext, provider: str = "claude") -> int:
        """Number of recorded turns in the current (pre-archive) transcript.

        Used by archive_chat to size-gate the post-archive memory pass before
        archive_session consumes the in-memory transcript file.
        """
        transcript = self._load_current(ctx, provider)
        turns = transcript.get("turns") if isinstance(transcript, dict) else None
        return len(turns) if isinstance(turns, list) else 0

    @staticmethod
    def _queue_human_evidence(transcript: dict[str, Any]) -> str:
        """Select bounded user text from the exact input to this archive."""
        turns = transcript.get("turns")
        remaining = _MAX_QUEUE_CHAT_EVIDENCE_CHARS
        prompts: list[str] = []
        for turn in turns if isinstance(turns, list) else ():
            if not isinstance(turn, dict) or turn.get("origin"):
                continue
            # Older transcripts do not prove whether an attended prompt came
            # from a person or from the engine, even without a capsule.
            prompt = turn.get("prompt")
            if not isinstance(prompt, str):
                continue
            if turn.get("foreground_origin") == "excluded" and not turn.get("recovered_from"):
                parts = verified_prompt_parts(turn.get("prompt_parts"), prompt)
                human = "\n\n".join(text for origin, text in parts if not origin)
            elif turn.get("foreground_origin") == "":
                start = turn.get("queue_human_start")
                if type(start) is not int or not 0 <= start <= len(prompt):
                    continue
                human = prompt[start:]
            else:
                continue
            prompt = human.strip()[:remaining]
            if prompt:
                prompts.append(prompt)
                remaining -= len(prompt) + 2
                if remaining <= 0:
                    break
        return "\n\n".join(prompts)

    def recall_snapshot(
        self, ctx: ChatContext, provider: str, prior: list[dict], *, start_turn: int, agent_root: Path
    ) -> tuple[Path, int] | None:
        """Replace one private, disposable view of this chat at a context boundary."""
        base = self._current_path(ctx, provider)
        path = agent_root / _RECALL_DIR / f"{_safe_slug(ctx.key)}.md"
        with self._write_lock:
            self.discard_recall(ctx, agent_root)
            self._maybe_migrate_v1()
            with _chat_directory(base) as fd:
                data = read_transcript_file(base, strict=True, directory_fd=fd) if fd is not None else {}
            current = self.current_messages_from_data(data, start_turn=start_turn)
            if not prior and not current:
                return None
            with _archive_directory(agent_root.parent, path.parent) as output:
                lines = ["# Chat history (reference only)", ""]
                count = 0
                for row in (*prior, *current):
                    role = row.get("role")
                    text = str(row.get("content") or "")
                    if role not in ("user", "assistant", "system") or not text:
                        continue
                    if row.get("origin") == "handover":
                        continue
                    if role == "user" or not count or (role == "system" and row.get("origin")):
                        count += 1
                        lines.extend([f"## Turn {count}", ""])
                    label = "Notice" if role == "system" or row.get("origin") == "loop" else role.title()
                    if row.get("is_error") or row.get("partial"):
                        label += " (incomplete)"
                    lines.extend([f"### {label}", "", *_text_block(text), ""])
                if not count:
                    return None
                ignore = path.parent / ".gitignore"
                rules = _read_transcript_part(ignore, output)
                if rules is None:
                    _write_atomically(ignore, "*\n", output)
                elif rules != b"*\n":
                    raise OSError("unexpected Git rules in recall directory")
                _write_atomically(path, "\n".join(lines), output)
                return path.absolute(), count

    def discard_recall(self, ctx: ChatContext, agent_root: Path) -> None:
        """A handover can leave a snapshot even without a new provider turn."""
        try:
            with self._write_lock, _directory(agent_root) as root, _directory(_RECALL_DIR, relative_to=root) as fd:
                os.unlink(f"{_safe_slug(ctx.key)}.md", dir_fd=fd)
        except FileNotFoundError:
            pass
        except OSError:
            # A broken cache must not prevent archiving or deleting the source.
            logger.warning("Unable to remove transcript recall for %s", ctx.key, exc_info=True)

    def current_messages(
        self, ctx: ChatContext, provider: str = "claude", *, start_turn: int = 0
    ) -> list[dict[str, Any]]:
        """Render the durable in-progress transcript as PWA message rows.

        ``start_turn`` skips the turns before it (an earlier stint on this
        provider that a handover already carried); later rows keep the turn
        indices they would have had.
        """
        transcript = self._load_current(ctx, provider)
        return self.current_messages_from_data(transcript, start_turn=start_turn)

    @staticmethod
    def current_messages_from_data(
        transcript: object, *, start_turn: int = 0
    ) -> list[dict[str, Any]]:
        """Render already-decoded durable transcript data as PWA message rows."""
        turns = transcript.get("turns") if isinstance(transcript, dict) else None
        if not isinstance(turns, list):
            return []
        rows: list[dict[str, Any]] = []
        user_index = 0
        for position, turn in enumerate(turns):
            if not isinstance(turn, dict):
                continue
            timestamp = str(turn.get("timestamp") or "")
            raw_prompt = str(turn.get("prompt") or "")
            prompt = _INJECTED_CONTEXT_RE.sub("", raw_prompt).strip()
            response = str(turn.get("response") or "").strip()
            origin = str(turn.get("origin") or "")
            index = user_index
            if not origin:
                user_index += 1
            if position < start_turn:
                continue
            if prompt and origin:
                # A turn the engine ran on its own (a background wake): its
                # prompt is a notice, not something the person sent, and it
                # does not take a user turn index.
                rows.append({
                    "role": "system",
                    "content": prompt,
                    "origin": origin,
                    "sent_at": timestamp,
                })
            elif prompt:
                user_row: dict[str, Any] = {
                    "role": "user",
                    "content": prompt,
                    "turn_index": index,
                    "sent_at": timestamp,
                }
                if turn.get("foreground_origin") == "loop":
                    user_row.update(origin="loop", unattended=True)
                rows.append(user_row)
            if response:
                row: dict[str, Any] = {
                    "role": "assistant",
                    "content": response,
                    "sent_at": timestamp,
                }
                if origin:
                    row["origin"] = origin
                if turn.get("is_error"):
                    row["is_error"] = True
                if turn.get("is_partial"):
                    row["partial"] = True
                usage = turn.get("usage")
                if isinstance(usage, dict) and usage:
                    row["usage"] = usage
                quota = turn.get("quota")
                if isinstance(quota, dict) and quota:
                    row["quota"] = quota
                effective = str(turn.get("effective_model") or "")
                if effective:
                    row["effective_model"] = effective
                rows.append(row)
            warning = str(turn.get("warning") or "").strip()
            if warning:
                rows.append({
                    "role": "system",
                    "content": warning,
                    "sent_at": timestamp,
                })
        return rows

    def has_failed_turn(
        self, ctx: ChatContext, provider: str = "claude"
    ) -> bool:
        """Whether any recorded turn failed (error or kept-answer warning)."""
        transcript = self._load_current(ctx, provider)
        turns = transcript.get("turns") if isinstance(transcript, dict) else None
        if not isinstance(turns, list):
            return False
        return any(
            isinstance(turn, dict) and bool(turn.get("is_error") or turn.get("warning"))
            for turn in turns
        )

    # ── Global reads (for curation / weekly review) ───────────────────────

    def all_current_transcripts(self) -> list[tuple[str, str, dict]]:
        """Yield (context_key, provider, transcript_dict) across all contexts."""
        results: list[tuple[str, str, dict]] = []
        transcripts_root = self._runtime_root / "transcripts"
        if transcripts_root.is_symlink():
            raise OSError(f"not a transcript directory: {transcripts_root}")
        if not transcripts_root.exists():
            return results
        for ctx_dir in transcripts_root.iterdir():
            if not ctx_dir.is_dir():
                continue
            for base in live_transcript_files(ctx_dir):
                data = read_transcript_file(base)
                if data:
                    results.append((ctx_dir.name, base.stem, data))
        return results


    # ── Internal paths ────────────────────────────────────────────────────

    def _current_path(self, ctx: ChatContext, provider: str = "claude") -> Path:
        return self._runtime_root / "transcripts" / ctx.key / f"{_safe_slug(provider)}.json"

    def _archive_dir(self, ctx: ChatContext, provider: str = "claude") -> Path:
        root = (
            self._archive_root_for(ctx.key)
            if self._archive_root_for is not None
            else self._archive_root
        )
        return root / ctx.key / _safe_slug(provider)

    def _load_current(self, ctx: ChatContext, provider: str = "claude") -> dict[str, Any]:
        path = self._current_path(ctx, provider)
        if not path.exists() and not turn_log_path(path).exists():
            self._maybe_migrate_v1()
        return read_transcript_file(path)

    def has_current(self, ctx: ChatContext, provider: str = "claude") -> bool:
        """Whether a live transcript exists, as a base, a turn log or both."""
        path = self._current_path(ctx, provider)
        return path.exists() or turn_log_path(path).exists()

    def _append_turn(
        self,
        ctx: ChatContext,
        provider: str,
        turn: dict[str, Any],
        *,
        init: dict[str, Any],
        updates: dict[str, Any],
        context_label: str = "",
    ) -> None:
        """Append one turn record to the chat's turn log, durably, then maybe compact."""
        record_id = uuid.uuid4().hex
        record: dict[str, Any] = {
            "id": record_id,
            "init": init,
            "set": updates,
            "turn": {**turn, "journal_id": record_id},
        }
        if context_label:
            record["context_label"] = context_label
        line = (json.dumps(record, ensure_ascii=False, sort_keys=True) + "\n").encode("utf-8")
        path = self._current_path(ctx, provider)
        log = turn_log_path(path)
        with self._write_lock:
            self._maybe_migrate_v1()
            for directory in (self._runtime_root, path.parent.parent, path.parent):
                _durable_directory(directory)
            with _chat_directory(path) as chat_fd:
                if chat_fd is None:
                    raise FileNotFoundError(path.parent)
                flags = os.O_RDWR | os.O_APPEND | os.O_NONBLOCK
                fd = os.open(log.name, flags | os.O_CREAT | os.O_NOFOLLOW, 0o600, dir_fd=chat_fd)
                with os.fdopen(fd, "r+b") as handle:
                    info = os.fstat(fd)
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid():
                        raise OSError(f"unsafe transcript log: {log}")
                    if stat.S_IMODE(info.st_mode) != 0o600:
                        os.fchmod(fd, 0o600)
                    if not is_private_descriptor_strict(fd):
                        raise OSError(f"transcript log is not private: {log}")
                    end = handle.seek(0, os.SEEK_END)
                    if end:
                        handle.seek(end - 1)
                        if handle.read(1) != b"\n":
                            # Remove only the uncommitted suffix, otherwise it
                            # would become a corrupt *complete* line on append.
                            start = end
                            while start:
                                size = min(start, 8192)
                                start -= size
                                handle.seek(start)
                                index = handle.read(size).rfind(b"\n")
                                if index >= 0:
                                    start += index + 1
                                    break
                            handle.truncate(start)
                            handle.seek(0, os.SEEK_END)
                    handle.write(line)
                    handle.flush()
                    os.fsync(handle.fileno())
                    log_size = handle.tell()
                    # Retry even if an earlier sync failed after creating the name.
                    _sync_directory(chat_fd)
                try:
                    base_size = os.stat(path.name, dir_fd=chat_fd, follow_symlinks=False).st_size
                except OSError:
                    base_size = 0
                if log_size >= TURN_LOG_COMPACT_MIN_BYTES and log_size >= base_size:
                    self._compact_open(path, chat_fd)

    def compact(self, ctx: ChatContext, provider: str = "claude") -> None:
        """Fold the chat's turn log into its base transcript."""
        self._compact_path(self._current_path(ctx, provider))

    def compact_all(self) -> int:
        """Fold every pending turn log into its base; returns how many were folded.

        Run at engine shutdown so an older engine started next reads every turn.
        """
        root = self._runtime_root / "transcripts"
        try:
            root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except FileNotFoundError:
            return 0
        folded = 0
        failed = []
        try:
            with self._write_lock, os.scandir(root_fd) as chats:
                for chat in chats:
                    if not chat.is_dir(follow_symlinks=False):
                        continue
                    with _directory(chat.name, relative_to=root_fd) as chat_fd:
                        for name in os.listdir(chat_fd):
                            if not name.endswith(TURN_LOG_SUFFIX):
                                continue
                            base = root / chat.name / (name.removesuffix(TURN_LOG_SUFFIX) + ".json")
                            try:
                                self._compact_open(base, chat_fd)
                                folded += 1
                            except (ValueError, OSError):
                                failed.append(base)
                                logger.exception("Failed compacting transcript %s", base)
        finally:
            os.close(root_fd)
        if failed:
            raise OSError(f"Incomplete transcript fold ({len(failed)} logs); do not downgrade")
        return folded

    def _compact_path(self, path: Path) -> None:
        with self._write_lock, _chat_directory(path) as chat_fd:
            if chat_fd is not None:
                self._compact_open(path, chat_fd)

    def _compact_open(self, path: Path, chat_fd: int) -> None:
        log_name = turn_log_path(path).name
        try:
            os.stat(log_name, dir_fd=chat_fd, follow_symlinks=False)
        except FileNotFoundError:
            return
        merged = read_transcript_file(path, strict=True, directory_fd=chat_fd)
        if merged:
            _write_atomically(path, json.dumps(merged, indent=2, sort_keys=True), chat_fd)
        os.unlink(log_name, dir_fd=chat_fd)
        _sync_directory(chat_fd)

    def _delete_current(self, ctx: ChatContext, provider: str = "claude") -> None:
        path = self._current_path(ctx, provider)
        with self._write_lock:
            self._maybe_migrate_v1()
            with _chat_directory(path) as chat_fd:
                if chat_fd is not None:
                    self._delete_open(path, chat_fd)

    @staticmethod
    def _delete_open(path: Path, chat_fd: int) -> None:
        for name in (turn_log_path(path).name, path.name):
            try:
                os.unlink(name, dir_fd=chat_fd)
            except FileNotFoundError:
                pass
        _sync_directory(chat_fd)

    # ── V1 migration ──────────────────────────────────────────────────────

    def _maybe_migrate_v1(self) -> None:
        """Move flat .runtime/transcripts/<provider>.json → transcripts/default/."""
        if self._v1_migrated:
            return
        transcripts_root = self._runtime_root / "transcripts"
        try:
            root_fd = os.open(transcripts_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except FileNotFoundError:
            return
        try:
            with os.scandir(root_fd) as entries:
                for entry in entries:
                    if not entry.name.endswith(".json") or not entry.is_file(follow_symlinks=False):
                        continue
                    try:
                        os.mkdir("default", 0o700, dir_fd=root_fd)
                    except FileExistsError:
                        pass
                    _sync_directory(root_fd)
                    with _directory("default", relative_to=root_fd) as dest_fd:
                        try:
                            os.link(entry.name, entry.name, src_dir_fd=root_fd,
                                    dst_dir_fd=dest_fd, follow_symlinks=False)
                        except FileExistsError:
                            # Resume a death between link and unlink; preserve a genuine collision.
                            existing = os.stat(entry.name, dir_fd=dest_fd, follow_symlinks=False)
                            if not os.path.samestat(entry.stat(follow_symlinks=False), existing):
                                continue
                        _sync_directory(dest_fd)
                        os.unlink(entry.name, dir_fd=root_fd)
                        _sync_directory(root_fd)
        finally:
            os.close(root_fd)
        # Also migrate flat archive dirs
        if not self._archive_root.exists():
            self._v1_migrated = True
            return
        for provider_dir in self._archive_root.iterdir():
            if provider_dir.is_dir() and provider_dir.name == "claude":
                dest = self._archive_root / "default" / provider_dir.name
                dest.parent.mkdir(parents=True, exist_ok=True)
                if not dest.exists():
                    shutil.move(str(provider_dir), str(dest))
        self._v1_migrated = True

    # ── Markdown rendering ────────────────────────────────────────────────

    def _render_markdown(self, transcript: dict[str, Any]) -> str:
        turns = transcript.get("turns", [])
        usage_totals = self._usage_totals(turns)
        context_label = transcript.get("context_label", "")
        context_key = transcript.get("context_key", "")
        frontmatter = {
            "provider": transcript.get("provider", ""),
            "context": context_label or context_key or "",
            "selected_model": transcript.get("selected_model", ""),
            "active_model": transcript.get("active_model", ""),
            "last_effective_model": transcript.get("last_effective_model", ""),
            "session_id": transcript.get("session_id", ""),
            "started": transcript.get("started_at", ""),
            "ended": transcript.get("ended_at", ""),
            "turn_count": len(turns),
            "tags": ["transcript", str(transcript.get("provider", ""))],
            "usage_totals": usage_totals,
        }
        lines = ["---"]
        for key, value in frontmatter.items():
            lines.extend(self._yaml_lines(key, value))
        lines.extend(
            [
                "---",
                "",
                f"# Chat Transcript ({transcript.get('provider', '')})",
                "",
                f"- Started: {transcript.get('started_at', '-')}",
                f"- Ended: {transcript.get('ended_at', '-')}",
                f"- Selected model: {transcript.get('selected_model', '-')}",
                f"- Last effective model: {transcript.get('last_effective_model', '-')}",
                f"- Session id: {transcript.get('session_id', '-') or '-'}",
                "",
            ]
        )
        if usage_totals:
            lines.append("## Usage Totals")
            lines.append("")
            for key, value in usage_totals.items():
                lines.append(f"- {key}: {value}")
            lines.append("")
        for index, turn in enumerate(turns, start=1):
            meta = [
                f"- Time: {turn.get('timestamp', '-')}",
                f"- Input kind: {turn.get('input_kind', '-')}",
                f"- Mode: {turn.get('mode', '-')}",
                f"- Effective model: {turn.get('effective_model', '-')}",
                f"- Images: {turn.get('image_count', 0)}",
            ]
            used = turn_skills(turn)
            if used:
                meta.append(f"- Skills: {_SKILL_LIST_SEP.join(used)}")
            foreground_origin = str(turn.get("foreground_origin") or "")
            foreground_notice = foreground_origin in _ARCHIVE_FOREGROUND_NOTICES
            if foreground_notice:
                meta.append(f"{_ARCHIVE_FOREGROUND_ORIGIN}{foreground_origin}")
            prompt = str(turn.get("prompt", ""))
            parts = verified_prompt_parts(turn.get("prompt_parts"), prompt) if foreground_origin == "excluded" else ()
            if not parts:
                notice = foreground_origin if foreground_notice else str(turn.get("origin") or "")
                parts = ((notice, prompt),)
            inputs = []
            for origin, body in parts:
                inputs.extend(["### Notice" if origin else "### User", "", *_text_block(body), ""])
            lines.extend(
                [
                    f"## Turn {index}",
                    "",
                    *meta,
                    "",
                    *inputs,
                    "### Assistant",
                    "",
                    *_text_block(str(turn.get("response", ""))),
                    "",
                ]
            )
            warning = str(turn.get("warning") or "").strip()
            if warning:
                lines.extend([f"> {warning}", ""])
            calls = turn.get("tool_calls") or []
            if calls:
                lines.append("### Tools")
                lines.append("")
                for call in calls:
                    lines.append(_tool_call_line(call))
                lines.append("")
            usage = turn.get("usage") or {}
            if usage:
                lines.append("### Usage")
                lines.append("")
                for key, value in usage.items():
                    lines.append(f"- {key}: {value}")
                lines.append("")
            quota = turn.get("quota") or {}
            if quota:
                lines.append("### Quota")
                lines.append("")
                for key, value in quota.items():
                    lines.append(f"- {key}: {value}")
                lines.append("")
        return "\n".join(lines).rstrip() + "\n"

    def _usage_totals(self, turns: list[dict[str, Any]]) -> dict[str, int]:
        totals: dict[str, int] = {}
        for turn in turns:
            for key, value in (turn.get("usage") or {}).items():
                parsed = _coerce_int(value)
                if parsed is None:
                    continue
                totals[key] = totals.get(key, 0) + parsed
        return dict(sorted(totals.items()))

    def _yaml_lines(self, key: str, value: Any) -> list[str]:
        if isinstance(value, list):
            lines = [f"{key}:"]
            for item in value:
                lines.append(f"  - {yaml_scalar(item)}")
            return lines
        if isinstance(value, dict):
            lines = [f"{key}:"]
            for subkey, subvalue in value.items():
                lines.append(f"  {subkey}: {yaml_scalar(subvalue)}")
            return lines
        return [f"{key}: {yaml_scalar(value)}"]


# ── Skill evidence in the archive ─────────────────────────────────────────
#
# A turn's rendered blocks are prose: the user's text and the agent's text. A
# skill enters a conversation in neither — it is loaded by a tool call, or
# injected as a `<command-name>` marker — so which skills the conversation
# actually used was, until now, in the transcript's ``tool_events`` and gone
# from the archive the moment the transcript JSON was deleted. The pass reads
# the archive, so the pass could not know, and a skill-improvement proposal
# would have had nothing to point at.
#
# What is retained is the minimum a proposal can cite: the skill name, and the
# turn it was used in — the ``## Turn N`` heading the archive already numbers,
# which is the anchor the pass quotes. The third thing a proposal carries, a
# short excerpt, needs nothing added: the turn's own fenced blocks are the
# source a reader quotes it from. Not a tool dump: `ciao.memory_pass` reads these names back
# and resolves them against the workspace's own `skills/` catalog, and anything
# that fails that resolution is simply never a candidate.


#: The provider tools that load a skill. Claude names it `Skill`; opencode
#: lowercases its tool names, and its skill tool is `skill`. The summary below
#: is provider-neutral, so the name is all that differs.
_SKILL_TOOL_NAMES = frozenset({"Skill", "skill"})

#: A path to a skill's own source, as any of the providers' read tools reports
#: it. Covers the opencode shape, where a skill arrives as a file the model
#: opened rather than as a skill tool call, and the two provider layouts
#: (``skills/<name>/`` and the installed ``.claude/skills/<name>/``).
_SKILL_SOURCE_RE = re.compile(r"(?:^|[/\\])skills[/\\]([^/\\]+)[/\\]SKILL\.md\b")

#: The keys a skill tool's serialized input may carry the name under, in the
#: order the more specific ones win.
_SKILL_INPUT_KEYS = ("skill", "skill_name", "name", "id")

#: What joins the names on one ``- Skills:`` line. A tab, because a skill
#: directory name may legally hold a comma — ``_check_skill_name`` refuses
#: only separators and dot-names — and a comma would round-trip a single name
#: as two names no catalog ever listed. A tab is the one character a rendered
#: line cannot carry inside a field, so the split back out is exact.
_SKILL_LIST_SEP = "\t"


def turn_skills(turn: dict[str, Any]) -> tuple[str, ...]:
    """The skills this turn used, in first-seen order and deduplicated.

    Three signals, because no one of them covers both providers: a skill tool
    call (the name is the whole argument, so the summary is the name), a read
    of a skill's own ``SKILL.md`` (opencode loads a skill natively, and the
    path is the only trace), and the ``<command-name>`` marker (a slash command
    or a description match, neither of which is a tool call).

    The marker is read out of both the prompt and the response, because the
    providers put it in either: an SDK session records a slash command in the
    *user* message.

    Everything is read from the normalized turn, so both providers answer the
    same question. A name that is not a plain directory segment is dropped: it
    cannot be a catalog entry, and this only ever feeds an intersection.
    """
    found: list[str] = []

    def _add(candidate: str) -> None:
        name = candidate.strip().strip("`'\"")
        if len(name) < 2 or "/" in name or "\\" in name or name in found:
            return
        found.append(name)

    events = turn.get("tool_events")
    for event in events if isinstance(events, list) else []:
        if not isinstance(event, dict):
            continue
        raw = event.get("input")
        if isinstance(raw, dict):
            value = raw.get("summary")
            summary = value if isinstance(value, str) else ""
        else:
            summary = raw if isinstance(raw, str) else ""
        for match in _SKILL_SOURCE_RE.finditer(summary):
            _add(match.group(1))
        if str(event.get("name") or "") in _SKILL_TOOL_NAMES:
            _add(_skill_name_from_summary(summary))
    for field in ("response", "prompt"):
        for match in _SKILL_MARKER_RE.finditer(str(turn.get(field) or "")):
            _add(match.group(1))
    return tuple(found)


def _skill_name_from_summary(summary: str) -> str:
    """The skill a skill tool's one-line summary names, or ``""``.

    Claude summarizes the call down to the bare name; opencode serializes the
    whole argument map, whose name lives under one of
    :data:`_SKILL_INPUT_KEYS`. A summary that is neither is not a name, and an
    unrecognised one must not become a catalog entry.
    """
    text = summary.strip()
    if not text:
        return ""
    if text.startswith("{"):
        try:
            raw = json.loads(text)
        except ValueError:
            return ""
        if not isinstance(raw, dict):
            return ""
        for key in _SKILL_INPUT_KEYS:
            value = raw.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        return ""
    match = _SKILL_SOURCE_RE.search(text)
    if match is not None:
        return match.group(1)
    return text.split()[0] if text.split() else ""


#: The opening fence the renderer writes around a user or assistant message.
#: Its length is chosen per message by :func:`_text_block`, so the reader
#: accepts any run of three or more backticks.
_ARCHIVE_TEXT_OPEN_RE = re.compile(r"^(`{3,})text\s*$")
#: A closing fence per CommonMark: at most three spaces of indent, a run of
#: backticks, then nothing but spaces.
_ARCHIVE_FENCE_RUN_RE = re.compile(r"^ {0,3}(`{3,})\s*$")
#: Lines that end a legacy (three-backtick) message body: the next turn, or a
#: sub-heading the renderer writes after a message.
_ARCHIVE_BOUNDARY_RE = re.compile(
    r"^(?:## Turn \d+|### (?:User|Notice|Assistant|Tools|Usage|Quota))\s*$"
)
_ARCHIVE_MESSAGE_HEADING_RE = re.compile(r"^### (?:User|Notice|Assistant)\s*$")
_ARCHIVE_TURN_LINE_RE = re.compile(r"^## Turn \d+\s*$")
_ARCHIVE_TIME_RE = re.compile(r"^- Time:\s*(.+)$")
_ARCHIVE_EFFECTIVE_MODEL_RE = re.compile(r"^- Effective model:\s*(.*)$")
_ARCHIVE_FOREGROUND_ORIGIN = "- Foreground origin: "
# Engine-authored wakes and inputs with no provable human provenance.
# An excluded turn can still carry separately verified human parts.
_ARCHIVE_FOREGROUND_NOTICES = frozenset({
    "background_run", "chat_action", "cli_task_wake", "loop_stop", "restart_resume", "reload",
    "retry", "excluded",
})


def _text_block(body: str) -> list[str]:
    """Lines that carry ``body`` verbatim inside a fenced ``text`` block.

    The fence is one backtick longer than the longest backtick run in the body
    (never shorter than three), so no line of the body can close it: a
    CommonMark closing fence must be at least as long as the opener. A reply
    that holds its own fenced code block therefore stays inside the turn.
    """
    longest = max((len(run) for run in re.findall(r"`+", body)), default=0)
    fence = "`" * max(3, longest + 1)
    return [f"{fence}text", body, fence]


def _opens_text_block(lines: list[str], start: int) -> bool:
    """Whether the first non-blank line from ``start`` opens a ``text`` fence."""
    index = start
    while index < len(lines) and not lines[index].strip():
        index += 1
    return index < len(lines) and _ARCHIVE_TEXT_OPEN_RE.match(lines[index]) is not None


def _is_legacy_boundary(lines: list[str], index: int) -> bool:
    """Whether the boundary line at ``index`` really ends a legacy message body.

    A message body may quote the renderer's own headings. A ``### User`` or
    ``### Assistant`` heading ends a body only when a ``text`` fence opens
    after it, which is what the renderer writes. A ``### Usage`` or
    ``### Quota`` heading ends a body only when the rest of the turn is trailer
    (no fence line, no message heading) up to the next turn, since the trailer
    never holds a fence. A ``## Turn`` heading always counts; the caller still
    needs a fence before it.
    """
    line = lines[index]
    if _ARCHIVE_TURN_LINE_RE.match(line) is not None:
        return True
    if _ARCHIVE_MESSAGE_HEADING_RE.match(line) is not None:
        return _opens_text_block(lines, index + 1)
    for row in lines[index + 1 :]:
        if _ARCHIVE_TURN_LINE_RE.match(row) is not None:
            break
        if _ARCHIVE_FENCE_RUN_RE.match(row) is not None or _ARCHIVE_MESSAGE_HEADING_RE.match(row):
            return False
    return True


def _read_text_block(lines: list[str], start: int) -> tuple[str, int] | None:
    """The message body whose ``text`` fence opens after ``start``.

    ``start`` is the index of the line after a ``### User`` or
    ``### Assistant`` heading. Returns the body and the index just past its
    closing fence, or ``None`` when no fence opens there or it never closes.

    A fence of four or more backticks is closed by the first line that is a
    closing fence of at least that length, which the renderer guarantees is the
    wrapper: no line of the body can be one. A three-backtick fence is the
    legacy shape, written before the fence grew, and its body may hold fences of
    its own. Its close is the last closing fence before the next section
    boundary (:data:`_ARCHIVE_BOUNDARY_RE`), and a boundary with no fence before
    it is passed over for the next one, so a stray ``## Turn`` inside a legacy
    body does not truncate it.
    """
    index = start
    while index < len(lines) and not lines[index].strip():
        index += 1
    if index >= len(lines):
        return None
    opening = _ARCHIVE_TEXT_OPEN_RE.match(lines[index])
    if opening is None:
        return None
    length = len(opening.group(1))
    close: int | None = None
    if length >= 4:
        for candidate in range(index + 1, len(lines)):
            run = _ARCHIVE_FENCE_RUN_RE.match(lines[candidate])
            if run is not None and len(run.group(1)) >= length:
                close = candidate
                break
    else:
        for boundary in range(index + 1, len(lines) + 1):
            if boundary < len(lines) and (
                _ARCHIVE_BOUNDARY_RE.match(lines[boundary]) is None
                or not _is_legacy_boundary(lines, boundary)
            ):
                continue
            for candidate in range(boundary - 1, index, -1):
                if _ARCHIVE_FENCE_RUN_RE.match(lines[candidate]) is not None:
                    close = candidate
                    break
            if close is not None:
                break
    if close is None:
        return None
    return "\n".join(lines[index + 1 : close]), close + 1


def _section_at(lines: list[str], start: int, heading: str) -> tuple[str | None, int]:
    """The fenced body under ``heading`` within one turn, and where to go on.

    Scans from ``start`` up to the next turn heading. Returns the body (or
    ``None`` when the heading or its fence is absent) and the index to resume
    from, which is past the body so a ``## Turn`` line inside it is never read
    as a turn.
    """
    _found, body, index = _section_at_any(lines, start, (heading,))
    return body, index


def _section_at_any(
    lines: list[str], start: int, headings: tuple[str, ...]
) -> tuple[str | None, str | None, int]:
    """:func:`_section_at` for the first of ``headings`` met: (heading, body, next)."""
    index = start
    while index < len(lines) and not _ARCHIVE_TURN_LINE_RE.match(lines[index]):
        found = lines[index].rstrip()
        if found in headings:
            block = _read_text_block(lines, index + 1)
            if block is None:
                return found, None, index + 1
            return found, block[0], block[1]
        index += 1
    return None, None, index


def parse_archive_turns(text: str) -> list[dict[str, Any]]:
    """The turns of an archived transcript, in order, read fence-aware.

    Each turn contains ``timestamp``, ``effective_model``, ``user``,
    ``notice``, ordered ``inputs``, ``foreground_origin``, ``assistant``
    and ``trailer``.
    ``effective_model`` is the header's ``- Effective model:``
    value (``""`` when the line is missing, empty or ``-``), read from the
    header lines only, never from a user body; ``user``
    and ``assistant`` are the raw message bodies (``None`` when absent), and
    ``trailer`` is the text after the assistant body up to the next turn, which
    carries the ``### Usage`` and ``### Quota`` sections. Works on both the
    current shape (see :func:`_text_block`) and transcripts written before it.
    """
    lines = text.split("\n")
    turns: list[dict[str, Any]] = []
    index = 0
    while index < len(lines):
        if _ARCHIVE_TURN_LINE_RE.match(lines[index]) is None:
            index += 1
            continue
        index += 1
        meta_start = index
        heading, body, index = _section_at_any(
            lines, index, ("### User", "### Notice")
        )
        timestamp = ""
        effective_model = ""
        foreground_origin = ""
        for row in lines[meta_start:index]:
            if row.rstrip() in ("### User", "### Notice") or _ARCHIVE_TURN_LINE_RE.match(row):
                break
            match = _ARCHIVE_TIME_RE.match(row)
            if match is not None and not timestamp:
                timestamp = match.group(1).strip()
                continue
            match = _ARCHIVE_EFFECTIVE_MODEL_RE.match(row)
            if match is not None and not effective_model:
                value = match.group(1).strip()
                effective_model = "" if value == "-" else value
            value = row.removeprefix(_ARCHIVE_FOREGROUND_ORIGIN)
            if value in _ARCHIVE_FOREGROUND_NOTICES:
                foreground_origin = value
        inputs: list[tuple[str, str]] = []
        while heading is not None and body is not None:
            inputs.append(("user" if heading == "### User" else "system", body))
            if foreground_origin != "excluded":
                break
            # Coalesced sections are consecutive and fenced independently.
            while index < len(lines) and not lines[index].strip():
                index += 1
            if index == len(lines) or lines[index].rstrip() not in ("### User", "### Notice"):
                break
            heading = lines[index].rstrip()
            block = _read_text_block(lines, index + 1)
            if block is None:
                break
            body, index = block
        users = [body for role, body in inputs if role == "user"]
        notices = [body for role, body in inputs if role == "system"]
        assistant, index = _section_at(lines, index, "### Assistant")
        trailer_start = index
        while index < len(lines) and not _ARCHIVE_TURN_LINE_RE.match(lines[index]):
            index += 1
        turns.append({
            "timestamp": timestamp,
            "effective_model": effective_model,
            "user": "\n\n".join(users) if users else None,
            "notice": "\n\n".join(notices) if notices else None,
            "inputs": inputs,
            "foreground_origin": foreground_origin,
            "assistant": assistant,
            "trailer": "\n".join(lines[trailer_start:index]),
        })
    return turns


def transcript_has_human_turn(path: Path | str) -> bool:
    """Whether an archived transcript holds a turn a person typed.

    False only when the archive parses and every turn is a notice or carries
    the unattended marker (:func:`ciao.memory_policy.is_unattended_turn`): an
    all-automation transcript has nothing the memory pass may record. An
    archive that cannot be read, has no parseable turns, or has a turn whose
    user body cannot be read answers True. Unknown means do not skip.
    """
    try:
        text = Path(path).read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return True
    turns = parse_archive_turns(text)
    if not turns:
        return True
    for turn in turns:
        users = [body for role, body in turn["inputs"] if role == "user"]
        if not turn["inputs"]:
            return True
        if turn["foreground_origin"] == "excluded" and users:
            return True  # The writer already separated these trusted human parts.
        if any(not is_unattended_turn(user) for user in users):
            return True
    return False


# ── CLI JSONL transcript extraction ──────────────────────────────────────


def _claude_projects_dir(workspace_root: Path) -> Path:
    """Derive the Claude Code session directory for a workspace (``agent_paths``)."""
    return claude_projects_dir(workspace_root)


# The global session-lookup fallback (``~/.claude/projects/*/<sid>.jsonl``)
# walks every project slug dir. On a machine with a few hundred slugs that is
# hundreds of opendir calls per probe, and probes arrive on the event loop
# from polling endpoints — a multi-second scandir storm that stalls every
# in-flight stream (observed: 238 stale eval dirs, ~10ms per glob, loop wedged
# for minutes). Cache the *slug directory list* (one cheap iterdir of the
# projects root) and resolve each probe with one O(1) stat per slug dir —
# no per-dir content enumeration, so a session file created moments ago is
# found immediately. A brand-new cwd gets its slug dir on the next refresh,
# which a session-id miss forces (rate-limited so absent-session polling
# costs at most one extra iterdir per interval): callers treat a lookup miss
# as final — the subagent completion watcher exits without retrying, and the
# schedule wait reports the agents settled — so a miss must never be served
# from a listing that cannot contain the session.
_GLOBAL_SESSION_SCAN_TTL = 30.0
_GLOBAL_SESSION_RESCAN_MIN_INTERVAL = 2.0
# Serializes the slug walk so N concurrent probes cost one walk, and
# coalesces miss-triggered refreshes the same way.
_global_session_scan_lock = threading.Lock()
# Keyed by the projects root so a changed home() (tests, relocatable homes)
# invalidates naturally instead of serving another tree's listing. The float
# is the monotonic time the slug list was captured; it also gates the
# miss-triggered refresh.
_global_session_scan_cache: tuple[Path, float, list[Path]] | None = None


def _global_session_slugs_fresh(
    projects_root: Path, now: float
) -> list[Path] | None:
    """The cached slug-dir list when fresh for ``projects_root``, else None."""
    cached = _global_session_scan_cache
    if (
        cached is not None
        and cached[0] == projects_root
        and now - cached[1] < _GLOBAL_SESSION_SCAN_TTL
    ):
        return cached[2]
    return None


def _global_session_slugs_locked(
    projects_root: Path, now: float
) -> list[Path]:
    """Re-walk ``projects_root`` and refresh the slug list. Lock is held.

    A failed walk keeps the previous list (even a stale one) rather than
    poisoning the cache with an empty result over a transient OSError.
    """
    global _global_session_scan_cache
    slugs: list[Path] = []
    try:
        for entry in projects_root.iterdir():
            if entry.is_dir():
                slugs.append(entry)
    except OSError:
        cached = _global_session_scan_cache
        if cached is not None and cached[0] == projects_root:
            return cached[2]
        return []
    _global_session_scan_cache = (projects_root, now, slugs)
    return slugs


def _global_session_matches(
    session_id: str, *, force_refresh: bool = False
) -> list[Path]:
    """Cross-cwd paths for ``<session_id>.jsonl``, always fresh at file level.

    The slug-dir list is cached (one shared iterdir per TTL window); each
    lookup stats ``<slug>/<sid>.jsonl`` directly, so a session created under
    an existing cwd mid-window is found on the next probe. On a total miss
    the slug list is refreshed once per rescan interval — a brand-new cwd
    gets picked up without absent-session polling rebuilding the per-probe
    scandir storm this cache exists to prevent.

    ``force_refresh`` bypasses that interval. Callers whose single lookup
    miss is final (the subagent completion watcher stops tracking; the
    schedule wait reports the agents settled) must pass True so the gate
    cannot suppress their one decisive probe; high-frequency pollers keep
    the default and absorb the bounded window.
    """
    if not session_id:
        return []
    target = f"{session_id}.jsonl"
    projects_root = Path.home() / ".claude" / "projects"
    now = time.monotonic()
    slugs = _global_session_slugs_fresh(projects_root, now)
    if slugs is None:
        with _global_session_scan_lock:
            now = time.monotonic()
            slugs = _global_session_slugs_fresh(projects_root, now)
            if slugs is None:
                slugs = _global_session_slugs_locked(projects_root, now)
        if not slugs:
            return []
    matches = [slug / target for slug in slugs if (slug / target).exists()]
    if matches:
        return matches
    # Miss. A session created in a slug dir the cached list does not know
    # yet is only reachable after a refresh; coalesce and rate-limit it
    # unless the caller cannot tolerate a suppressed miss.
    with _global_session_scan_lock:
        now = time.monotonic()
        entry = _global_session_scan_cache
        if (
            not force_refresh
            and entry is not None
            and now - entry[1] < _GLOBAL_SESSION_RESCAN_MIN_INTERVAL
        ):
            # The list was captured moments ago (cold walk or a concurrent
            # refresh); a new slug dir cannot have appeared inside the
            # window often enough to justify another walk per probe.
            return []
        slugs = _global_session_slugs_locked(projects_root, now)
        return [slug / target for slug in slugs if (slug / target).exists()]


def _global_sessions_present(session_ids: set[str]) -> set[str]:
    """Return requested Claude session ids present in any projects slug.

    Unlike the single-session lookup this deliberately does not use the slug
    cache: chat listings need one fresh pass over each slug, rather than one
    stat per chat (and cached file-presence would make deletions stale).
    """
    if not session_ids:
        return set()
    targets = {f"{session_id}.jsonl": session_id for session_id in session_ids}
    projects_root = Path.home() / ".claude" / "projects"
    found: set[str] = set()
    try:
        slug_entries = os.scandir(projects_root)
    except OSError:
        return found
    with slug_entries:
        for slug_entry in slug_entries:
            try:
                if not slug_entry.is_dir():
                    continue
                with os.scandir(slug_entry.path) as files:
                    for file_entry in files:
                        session_id = targets.get(file_entry.name)
                        if session_id is not None and Path(file_entry.path).exists():
                            found.add(session_id)
            except OSError:
                continue
    return found


def find_claude_session_file(
    session_id: str,
    workspace_root: Path | str,
    *,
    agent_root: Path | str | None = None,
    force_refresh: bool = False,
) -> Path | None:
    """Locate ``<session_id>.jsonl`` for a Claude session on this machine.

    Checks the workspace slug dir first, then falls back to the cached scan
    over ``~/.claude/projects`` for sessions recorded under a different cwd
    (see :func:`_global_session_matches` for the freshness contract and when
    ``force_refresh`` is required). Returns the path (not verified to be
    non-empty) or None.
    """
    if not session_id:
        return None
    root = Path(agent_root) if agent_root is not None else Path(workspace_root)
    preferred = _claude_projects_dir(root) / f"{session_id}.jsonl"
    if preferred.exists():
        return preferred
    matches = _global_session_matches(session_id, force_refresh=force_refresh)
    return matches[0] if matches else None


def _lift_compact_summary_flags(
    messages: list[SessionMessage], session_id: str, directory: str | None
) -> list[SessionMessage]:
    if not messages:
        return messages
    raw = read_session_file(session_id, directory)
    lines: list[str] | None = raw.splitlines() if raw else None
    if lines is None:
        root = Path(directory) if directory is not None else Path.cwd()
        try:
            path = find_claude_session_file(session_id, root, force_refresh=True)
        except (OSError, ValueError):
            path = None
        if path is not None:
            try:
                lines = path.read_text(encoding="utf-8").splitlines()
            except OSError:
                return messages
        else:
            try:
                candidates = sorted(
                    (root / ".claude" / "projects").glob(
                        f"*/{session_id}.jsonl"
                    )
                )
            except OSError:
                candidates = []
            if not candidates:
                return messages
            try:
                lines = candidates[0].read_text(encoding="utf-8").splitlines()
            except OSError:
                return messages
    flagged: set[str] = set()
    for line in lines:
        try:
            entry = json.loads(line)
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(entry, dict) or not isinstance(entry.get("uuid"), str):
            continue
        payload = entry.get("message")
        flagged_on_message = isinstance(payload, dict) and bool(
            payload.get("isCompactSummary")
        )
        if entry.get("isCompactSummary") or flagged_on_message:
            flagged.add(entry["uuid"])
    if not flagged:
        return messages
    for message in messages:
        uuid = getattr(message, "uuid", "")
        payload = getattr(message, "message", None)
        if uuid not in flagged:
            continue
        if isinstance(payload, dict):
            payload["isCompactSummary"] = True
        else:
            try:
                setattr(message, "isCompactSummary", True)
            except (AttributeError, TypeError):
                continue
    return messages


def _steered_user_entry(entry: dict) -> dict | None:
    """The user record a mid-turn steer stands for, or None for any other entry.

    The CLI stores a message absorbed mid-turn as a ``queued_command``
    attachment on the parent chain rather than a ``user`` record, so the SDK's
    visibility filter drops it. ``prompt`` is a string or a list of content
    blocks and is passed through unchanged.
    """
    if entry.get("type") != "attachment":
        return None
    attachment = entry.get("attachment")
    if not isinstance(attachment, dict):
        return None
    if attachment.get("type") != "queued_command" or attachment.get("commandMode") != "prompt":
        return None
    return {
        "type": "user",
        "uuid": entry.get("uuid"),
        "parentUuid": entry.get("parentUuid"),
        "sessionId": entry.get("sessionId"),
        "timestamp": entry.get("timestamp"),
        "message": {"role": "user", "content": attachment.get("prompt")},
    }


def _page(messages: list[SessionMessage], limit: int | None, offset: int) -> list[SessionMessage]:
    if limit is not None and limit > 0:
        return messages[offset : offset + limit]
    if offset > 0:
        return messages[offset:]
    return messages


def get_session_messages_full(
    session_id: str,
    directory: str | None = None,
    limit: int | None = None,
    offset: int = 0,
) -> list[SessionMessage]:
    """Reads a session's conversation messages from its JSONL transcript file,
    stitching history across autocompact / compact_boundary entries by following
    both `parentUuid` and `logicalParentUuid`.
    """

    def _fallback() -> list[SessionMessage]:
        messages = get_session_messages(session_id, directory=directory)
        return _page(_lift_compact_summary_flags(messages, session_id, directory), limit, offset)

    if not validate_uuid(session_id):
        return []

    try:
        content = read_session_file(session_id, directory)
    except Exception:
        content = None

    if not content:
        return _fallback()

    try:
        entries = parse_transcript_entries(content)
        if not entries:
            return []

        by_uuid = {e["uuid"]: e for e in entries if "uuid" in e and isinstance(e["uuid"], str)}
        entry_index = {e["uuid"]: i for i, e in enumerate(entries) if "uuid" in e and isinstance(e["uuid"], str)}

        parent_uuids: set[str] = set()
        for e in entries:
            p = e.get("parentUuid")
            if p and isinstance(p, str):
                parent_uuids.add(p)

        terminals = [
            e for e in entries
            if "uuid" in e and isinstance(e["uuid"], str) and e["uuid"] not in parent_uuids
        ]

        leaves: list[dict] = []
        for terminal in terminals:
            cur: dict | None = terminal
            seen: set[str] = set()
            while cur is not None:
                uid = cur.get("uuid")
                if not uid or not isinstance(uid, str) or uid in seen:
                    break
                seen.add(uid)
                if cur.get("type") in ("user", "assistant"):
                    leaves.append(cur)
                    break
                parent = cur.get("parentUuid") or cur.get("logicalParentUuid")
                cur = by_uuid.get(parent) if parent and isinstance(parent, str) else None

        if not leaves:
            return []

        main_leaves = [
            leaf
            for leaf in leaves
            if not leaf.get("isSidechain")
            and not leaf.get("teamName")
            and not leaf.get("isMeta")
        ]

        def _pick_best(candidates: list[dict]) -> dict:
            best = candidates[0]
            best_idx = entry_index.get(best.get("uuid", ""), -1)
            for item in candidates[1:]:
                cur_idx = entry_index.get(item.get("uuid", ""), -1)
                if cur_idx > best_idx:
                    best = item
                    best_idx = cur_idx
            return best

        leaf = _pick_best(main_leaves) if main_leaves else _pick_best(leaves)

        chain: list[dict] = []
        seen = set()
        cur = leaf
        while cur is not None:
            uid = cur.get("uuid")
            if not uid or not isinstance(uid, str) or uid in seen:
                break
            seen.add(uid)
            chain.append(cur)
            parent = cur.get("parentUuid") or cur.get("logicalParentUuid")
            cur = by_uuid.get(parent) if parent and isinstance(parent, str) else None

        chain.reverse()
        visible: list[dict] = []
        for e in chain:
            steered = _steered_user_entry(e)
            if steered is not None:
                visible.append(steered)
            elif is_visible_message(e):
                visible.append(e)
        messages: list[SessionMessage] = []
        for e in visible:
            msg = to_session_message(e)
            if e.get("isCompactSummary") and isinstance(msg.message, dict):
                msg.message["isCompactSummary"] = True
            messages.append(msg)

        return _page(messages, limit, offset)
    except Exception:
        logger.exception("get_session_messages_full custom chain failed for %s; falling back", session_id)
        return _fallback()
