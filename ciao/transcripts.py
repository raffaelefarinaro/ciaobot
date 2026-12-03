"""Session transcript capture and markdown archival."""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import threading
import time
from collections.abc import Callable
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
from ciao.jsonio import read_json_dict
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


class TranscriptStore:
    """Persist in-progress provider sessions and archive them on demand."""

    def __init__(self, runtime_root: Path, archive_root: Path) -> None:
        self._runtime_root = runtime_root
        self._archive_root = archive_root
        self._archive_root_for: Callable[[str], Path] | None = None
        self._v1_migrated = False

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
    ) -> None:
        transcript = self._load_current(ctx, provider)
        if not transcript:
            transcript = {
                "provider": provider,
                "started_at": _now_iso(),
                "selected_model": request.model,
                "session_id": session_id or request.resume_session or "",
                "context_key": ctx.key,
                "context_label": context_label,
                "turns": [],
            }
        # A turn recorded before auto-title landed (the provider-error path
        # records turn 1 under the placeholder) must not pin the placeholder on
        # the archive: a real title replaces it.
        if context_label and transcript.get("context_label") in ("", None, DEFAULT_CHAT_TITLE):
            transcript["context_label"] = context_label
        transcript["updated_at"] = _now_iso()
        transcript["selected_model"] = request.model
        if session_id:
            transcript["session_id"] = session_id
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
        transcript.setdefault("turns", []).append(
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
                **({"origin": origin} if origin else {}),
            }
        )
        self._save_current(ctx, transcript, provider)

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

        Idempotent on the journal's own name. `_save_current` and the unlink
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
        if not transcript:
            transcript = {
                "provider": provider,
                "started_at": started_at or _now_iso(),
                "selected_model": "",
                "session_id": "",
                "context_key": ctx.key,
                "turns": [],
            }
        transcript["updated_at"] = _now_iso()
        transcript.setdefault("turns", []).append(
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
        self._save_current(ctx, transcript, provider)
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
        transcript = self._load_current(ctx, provider)
        if not transcript or not transcript.get("turns"):
            return None
        ended_at = _now_iso()
        transcript["ended_at"] = ended_at
        transcript["active_model"] = active_model
        transcript["last_effective_model"] = last_effective_model or active_model
        transcript["session_id"] = transcript.get("session_id") or session_id
        body = self._render_markdown(transcript)
        archive_dir = staging_directory
        if archive_dir is None:
            archive_dir = self._archive_dir(ctx, provider)
            archive_dir.mkdir(parents=True, exist_ok=True)
        started_at = str(transcript.get("started_at") or ended_at).replace(":", "-")
        session_slug = _safe_slug(str(transcript.get("session_id") or "no-session-id"))
        path = archive_dir / f"{started_at}-{session_slug}.md"
        path.write_text(body, encoding="utf-8", newline="")
        if consume_current:
            self._delete_current(ctx, provider)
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

    def current_messages(
        self, ctx: ChatContext, provider: str = "claude"
    ) -> list[dict[str, Any]]:
        """Render the durable in-progress transcript as PWA message rows."""
        transcript = self._load_current(ctx, provider)
        return self.current_messages_from_data(transcript)

    @staticmethod
    def current_messages_from_data(transcript: object) -> list[dict[str, Any]]:
        """Render already-decoded durable transcript data as PWA message rows."""
        turns = transcript.get("turns") if isinstance(transcript, dict) else None
        if not isinstance(turns, list):
            return []
        rows: list[dict[str, Any]] = []
        user_index = 0
        for turn in turns:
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
        return rows

    # ── Global reads (for curation / weekly review) ───────────────────────

    def all_current_transcripts(self) -> list[tuple[str, str, dict]]:
        """Yield (context_key, provider, transcript_dict) across all contexts."""
        results: list[tuple[str, str, dict]] = []
        transcripts_root = self._runtime_root / "transcripts"
        if not transcripts_root.exists():
            return results
        for ctx_dir in transcripts_root.iterdir():
            if not ctx_dir.is_dir():
                continue
            for f in ctx_dir.glob("*.json"):
                try:
                    data = json.loads(f.read_text(encoding="utf-8"))
                    results.append((ctx_dir.name, f.stem, data))
                except (json.JSONDecodeError, OSError):
                    continue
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
        if not path.exists():
            self._maybe_migrate_v1()
            path = self._current_path(ctx, provider)
            if not path.exists():
                return {}
        try:
            data = read_json_dict(path)
            return data
        except json.JSONDecodeError:
            return {}

    def _save_current(
        self, ctx: ChatContext, payload: dict[str, Any], provider: str = "claude"
    ) -> None:
        path = self._current_path(ctx, provider)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, indent=2, sort_keys=True), encoding="utf-8", newline="")

    def _delete_current(self, ctx: ChatContext, provider: str = "claude") -> None:
        path = self._current_path(ctx, provider)
        if path.exists():
            path.unlink()

    # ── V1 migration ──────────────────────────────────────────────────────

    def _maybe_migrate_v1(self) -> None:
        """Move flat .runtime/transcripts/<provider>.json → transcripts/default/."""
        if self._v1_migrated:
            return
        self._v1_migrated = True
        transcripts_root = self._runtime_root / "transcripts"
        if not transcripts_root.exists():
            return
        for f in transcripts_root.iterdir():
            if f.is_file() and f.suffix == ".json":
                dest_dir = transcripts_root / "default"
                dest_dir.mkdir(parents=True, exist_ok=True)
                shutil.move(str(f), str(dest_dir / f.name))
        # Also migrate flat archive dirs
        if not self._archive_root.exists():
            return
        for provider_dir in self._archive_root.iterdir():
            if provider_dir.is_dir() and provider_dir.name == "claude":
                dest = self._archive_root / "default" / provider_dir.name
                dest.parent.mkdir(parents=True, exist_ok=True)
                if not dest.exists():
                    shutil.move(str(provider_dir), str(dest))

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

#: The rendered per-turn evidence line and the heading that anchors it. The
#: renderer numbers its turns from one, so a heading that does not is not one of
#: its own and carries no anchor a proposal could cite.
_ARCHIVE_TURN_RE = re.compile(r"^## Turn ([1-9]\d*)\s*$")
_ARCHIVE_SKILLS_RE = re.compile(r"^- Skills: (?P<names>.+)$")

#: The keys of the metadata block the renderer writes under every turn heading,
#: in the order it writes them: the four values each turn has, then the image
#: count. What follows them is the evidence line, and only when the turn used a
#: skill — nothing else. A block carrying them whole is the renderer's own and
#: nothing else, so a ``## Turn N`` somebody *typed* — inside the renderer's own
#: prose fence, where all user and assistant text lives — is not a heading this
#: reader can open a block from.
_ARCHIVE_META_KEYS = (
    "- Time",
    "- Input kind",
    "- Mode",
    "- Effective model",
    "- Images",
)

#: The sub-heading the renderer writes immediately after a turn's metadata
#: block, so the block is bound to a turn as a whole: a paste that happens to
#: carry the keys does not also carry the line the renderer writes next.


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


def _rendered_turn_skills(lines: list[str], start: int) -> list[str] | None:
    """The skills one rendered turn's metadata block records, or ``None``.

    ``lines[start]`` is the line after a ``## Turn N`` heading. What the
    renderer writes there is the metadata block — one blank line under the
    heading, the keys of :data:`_ARCHIVE_META_KEYS` in order, the evidence line
    when the turn used a skill — and then its own ``### User`` or ``### Notice`` sub-heading,
    which is the only line in the file that may follow the block. A block that
    is not all of that is not a turn's.

    That is what keeps pasted text out. The renderer writes user and assistant
    text *raw* inside a ``text`` fence, so a pasted document, a
    pasted transcript or a snippet is prose that happens to hold a ``## Turn
    N`` and a ``- Skills:`` line — and prose that opens a fence of its own,
    closes one, or leaves one unbalanced decides nothing here. The heading and
    the evidence line are recognised by the block they sit in, which a paste
    does not bring with it. A paste of an archive copied byte for byte is the
    one thing that still reads as evidence, and the backstop for that is
    upstream: the pass intersects what this returns with the workspace's own
    catalog (``ciao.web.memory_pass.MemoryPassCoordinator._reviewable_skills``).
    """
    index = start
    if index < len(lines) and not lines[index].strip():
        index += 1
    meta: list[str] = []
    while index < len(lines) and lines[index].startswith("- "):
        meta.append(lines[index])
        index += 1
    keys = [row.partition(":")[0] for row in meta[: len(_ARCHIVE_META_KEYS)]]
    if keys != list(_ARCHIVE_META_KEYS):
        return None
    names: list[str] = []
    for row in meta[len(_ARCHIVE_META_KEYS) :]:
        # Optional renderer-owned metadata follows the fixed keys.
        if row.removeprefix(_ARCHIVE_FOREGROUND_ORIGIN) in _ARCHIVE_FOREGROUND_NOTICES:
            continue
        match = _ARCHIVE_SKILLS_RE.match(row)
        if match is None:
            return None
        for part in match.group("names").split(_SKILL_LIST_SEP):
            name = part.strip()
            if name:
                names.append(name)
    if index < len(lines) and not lines[index].strip():
        index += 1
    if index >= len(lines) or lines[index].rstrip() not in ("### User", "### Notice"):
        return None
    return names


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


def read_archive_skills(path: Path | str) -> dict[str, tuple[int, ...]]:
    """The skills an archived transcript records, mapped to the turns using them.

    The read side of what :meth:`TranscriptStore._render_markdown` writes, in
    this module so the two shapes cannot drift: a writer and a reader that each
    hold their own format is how an evidence line ends up parsed as something
    else. Turn numbers are the archive's own ``## Turn N`` anchors, which is
    what a proposal cites.

    Only the renderer's own metadata region is read, and a region is read
    whole: a ``## Turn N`` counts only when the block it introduces is the one
    the renderer writes (:func:`_rendered_turn_skills`), and a ``- Skills:``
    line is read only out of such a block, so no evidence line can outlive the
    turn it was written under. A ``## Turn N`` or a ``- Skills:`` line in the
    middle of a fenced block is a user or an assistant talking *about* a
    transcript, not one: pasting an old transcript, a document or a snippet
    would otherwise fabricate both a skill and the turn it is cited under,
    which is the integrity the evidence line exists to give. Nothing here is
    read on the strength of a fence, so a paste that opens one, closes one,
    leaves one unbalanced, or writes its own ``### Heading`` mid-block costs
    the reader nothing.

    Names are split on a tab, which a skill directory name may not contain
    (:func:`ciao.skills_inventory._check_skill_name` allows a comma), so a name
    that legally holds one round-trips as the one name it is instead of two
    that never existed.

    An archive this cannot read yields no skills, not an error: the file is
    evidence for a proposal, and a missing one means there is nothing to file
    against.
    """
    try:
        text = Path(path).read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return {}
    used: dict[str, list[int]] = {}
    lines = text.splitlines()
    index = 0
    while index < len(lines):
        heading = _ARCHIVE_TURN_RE.match(lines[index])
        index += 1
        if heading is None:
            continue
        names = _rendered_turn_skills(lines, index)
        if names is None:
            continue
        turn = int(heading.group(1))
        for name in names:
            used.setdefault(name, []).append(turn)
    return {name: tuple(turns) for name, turns in used.items()}


def archive_turn_line(text: str, turn: int) -> int | None:
    """The 1-based line of one turn's ``## Turn N`` heading, or ``None``.

    A filed fact names the turn it came from, and the file viewer jumps by
    line. Without this, "from this archive" opens a transcript that may hold
    hundreds of turns at its first line, which shows a reader the source
    without showing them the source.

    A ``## Turn N`` counts only when the block under it is the one the renderer
    writes (:func:`_rendered_turn_skills`), for the reason that function gives:
    user and assistant text is written raw inside a ``text`` fence, so a
    document, note or pasted snippet can carry a heading that looks identical.
    Returning a line for that would point a reader at the wrong place and call
    it evidence, which is worse than returning nothing and opening the file at
    the top.
    """
    lines = text.split("\n")
    for index, line in enumerate(lines):
        match = _ARCHIVE_TURN_RE.match(line)
        if match is None or int(match.group(1)) != turn:
            continue
        if _rendered_turn_skills(lines, index + 1) is None:
            continue
        return index + 1
    return None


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
