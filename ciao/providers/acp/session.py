"""One ACP agent session: open, one prompt at a time, config, late turns, journal (#3137).

``session_update`` is delivered to :meth:`AcpSession.on_update`, which only
enqueues. The SDK runs each notification in its own task, so the order the
client observes is the order of those enqueues, and there is no ``await``
before ``put_nowait``.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import os
import time
from collections.abc import AsyncGenerator, Callable, Iterator, Mapping, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

from acp.exceptions import RequestError
from acp.schema import (
    AudioContentBlock,
    EmbeddedResourceContentBlock,
    ImageContentBlock,
    ResourceContentBlock,
    TextContentBlock,
)
from pydantic import TypeAdapter

from ciao.background_notice import asks_the_person
from ciao.cli_envelopes import replayed_prompt
from ciao.model_tiers import resolve_tier
from ciao.models import (
    AssistantTextDelta,
    BridgeMode,
    ChildRoundEvent,
    ContextCompactedEvent,
    ModelChangedEvent,
    PermissionRequestEvent,
    PermissionResolvedEvent,
    ResultEvent,
    SessionTitleEvent,
    LATE_WAKE_NOTICE,
    ManagedMcpAttachment,
    ShellFinishedEvent,
    WakeNoticeEvent,
    WorkflowSettledEvent,
    StreamEvent,
    SystemStatusEvent,
    ToolUseEvent,
)
from ciao.os_support.processes import process_table
from ciao.providers.acp import workflows
from ciao.providers.acp.connection import SUBAGENT_SESSION_UPDATE, SUBAGENT_UPDATE_KINDS, AcpConnection, PromptWrite
from ciao.providers.acp.normalize import TurnText, UpdateNormalizer, bounded_text, canonical, chunk_text, result_event
from ciao.providers.acp.permissions import PermissionBroker, mode_choices, pick_value
from ciao.providers.acp.shell_liveness import CHECK_INTERVAL_S, ShellLiveness, TrackedShell
from ciao.providers.acp.shell_output import claude_shell_end, read_tail
from ciao.providers.acp.spec import AgentSpec
from ciao.redact import redact_secret_line, redact_text
from ciao.turn_stall import QuietTurn

logger = logging.getLogger(__name__)

_LATE_QUIET = frozenset({"usage_update", "config_option_update", "current_mode_update", "shell_settle", "child_round"})
_SETUP_QUIET_METADATA = frozenset({
    "available_commands_update", "usage_update", "config_option_update", "current_mode_update",
})
_SETUP_METADATA = frozenset({
    "available_commands_update", "config_option_update", "current_mode_update", "session_info_update",
})
# Background shell commands held between a launch and its acknowledgement; a session has few.
_SHELL_COMMANDS_LIMIT = 64
# Longest a shell's output tail may take to read; a slow read gives up rather than hold the notice.
SHELL_TAIL_READ_S = 5.0
# A chat's model string is user-controlled, so a status line echoes at most this many characters.
_STATUS_MODEL_CHARS = 80
# OpenCode reports model-provider failures as a JSON-RPC error whose
# ``data.errorName`` names the kind. These two mean the account is out of
# usage or credits; the turn is retried on the quota ladder.
_OPENCODE_AUTH_FAILED = (
    "OpenCode could not sign in to the model provider. If its sign-in expired, "
    "run `opencode auth login` in a terminal, then retry."
)

class _IdleCheckpoint:
    """Private late-reader marker; never a provider or transcript event."""

    def __init__(self, generation: int) -> None:
        self.generation = generation


_CONTENT_BLOCK: TypeAdapter[Any] = TypeAdapter(
    TextContentBlock
    | ImageContentBlock
    | AudioContentBlock
    | ResourceContentBlock
    | EmbeddedResourceContentBlock
)


def journal_file(runtime_dir: Path, agent_id: str, session_id: str) -> Path:
    digest = hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:32]
    return runtime_dir / "acp-journal" / agent_id / f"{digest}.jsonl"


def _prepare_journal_file(path: Path) -> None:
    directory = path.parent
    directory.mkdir(parents=True, exist_ok=True)
    if os.name != "nt":
        os.chmod(directory, 0o700)
        if directory.parent.name == "acp-journal":
            os.chmod(directory.parent, 0o700)
    if not path.exists():
        fd = os.open(path, os.O_CREAT | os.O_WRONLY, 0o600)
        os.close(fd)
    if os.name != "nt":
        os.chmod(path, 0o600)


def journal_path(runtime_dir: Path, agent_id: str, session_id: str) -> Path:
    """``<runtime_dir>/acp-journal/<agent_id>/<sha256(session_id)[:32]>.jsonl`` (0600 file, 0700 dirs)."""
    path = journal_file(runtime_dir, agent_id, session_id)
    _prepare_journal_file(path)
    return path


class SessionJournal:
    """Append-only JSONL of one ACP session's user prompts and normalized events, for history."""

    def __init__(self, path: Path) -> None:
        self.path = path

    def user(self, text: str, *, turn_origin: str = "") -> None:
        self._append({"type": "user", "text": text, "turn_origin": turn_origin})

    def event(self, payload: Mapping[str, Any]) -> None:
        """Append one ``event_to_json``-shaped dict."""
        self._append(dict(payload))

    def _append(self, payload: Mapping[str, Any]) -> None:
        _prepare_journal_file(self.path)
        line = json.dumps(payload, ensure_ascii=False) + "\n"
        fd = os.open(self.path, os.O_CREAT | os.O_APPEND | os.O_WRONLY, 0o600)
        try:
            os.write(fd, line.encode("utf-8"))
        finally:
            os.close(fd)
        if os.name != "nt":
            os.chmod(self.path, 0o600)

    @staticmethod
    def read(path: Path) -> list[dict[str, Any]]:
        """Every complete JSON line. A file that does not end in a newline loses its torn tail."""
        try:
            data = path.read_bytes()
        except FileNotFoundError:
            return []
        if not data:
            return []
        if not data.endswith(b"\n"):
            if b"\n" not in data:
                return []
            data = data.rsplit(b"\n", 1)[0]
        rows: list[dict[str, Any]] = []
        for line in data.splitlines():
            if not line.strip():
                continue
            parsed = json.loads(line)
            if isinstance(parsed, dict):
                rows.append(parsed)
        return rows


def _config_options(response: Any) -> list[dict[str, Any]]:
    raw = getattr(response, "config_options", None) or []
    options: list[dict[str, Any]] = []
    for item in raw:
        if hasattr(item, "model_dump"):
            dumped = item.model_dump(by_alias=True, exclude_none=True)
            if isinstance(dumped, dict):
                options.append(dumped)
        elif isinstance(item, Mapping):
            options.append(dict(item))
    return options


class ModeNotApplied(Exception):
    """A mode other than bypass could not be set, so the turn must not run.

    The message is fixed and carries no adapter text: the caller reports a fixed sentence.
    """

    def __init__(self, mode: str) -> None:
        super().__init__(mode)
        self.mode = mode


class ModelNotConfirmed(Exception):
    """The adapter did not confirm the selected model before the prompt."""


class ManagedMcpError(Exception):
    """Fixed diagnostic for a failed managed MCP session attachment."""


class PromptDispatchRefused(Exception):
    """The write hook declined before any prompt bytes were written."""

    def __init__(self, event: StreamEvent) -> None:
        self.event = event


# OpenCode tags a failed model call with `data.errorName = "provider.<kind>"`
# and puts the provider's own user-facing sentence in the JSON-RPC message
# (e.g. "ChatGPT usage limit reached. Check ChatGPT Settings → Usage ...").
# These kinds mean the account's allowance is spent, not a transient 429.
_OPENCODE_QUOTA_ERRORS = frozenset({
    "provider.budget-limit",
    "provider.chatgpt-limit",
    "provider.chatgpt-workspace-limit",
    "provider.free-limit",
    "provider.go-limit",
    "provider.model-budget-limit",
    "provider.quota",
})
_PROVIDER_ERROR_MAX_CHARS = 500


def _model_provider(model: str) -> str:
    """The upstream provider id an OpenCode model is routed through (`ollama-cloud/kimi` -> `ollama-cloud`)."""
    head, sep, _ = model.partition("/")
    if not sep:
        return ""
    return "".join(ch for ch in head if ch.isascii() and (ch.isalnum() or ch in "._-"))[:64]


def _opencode_provider_error(
    exc: RequestError, data: Mapping[str, Any], *, model: str = "",
) -> str | None:
    """The provider's sentence from an OpenCode provider error, redacted and bounded.

    Prefixed with the upstream provider id when the model names one: a
    provider's own sentence often does not ("you have reached your session
    usage limit"), and an OpenCode chat can route through many providers.
    """
    name = data.get("errorName")
    if not isinstance(name, str) or not name.startswith("provider."):
        return None
    # Redact per line first (labelled values), then per word: a bare token
    # inside a sentence carries no label for the line rules to see.
    text = redact_text(str(exc.args[0] if exc.args else ""))
    text = " ".join(redact_secret_line(word) for word in text.split())
    text = text.removeprefix("Internal error:").strip()
    if len(text) > _PROVIDER_ERROR_MAX_CHARS:
        text = text[: _PROVIDER_ERROR_MAX_CHARS - 1].rstrip() + "…"
    provider = _model_provider(model)
    text = text or f"The model provider returned an error ({name})."
    return f"{provider}: {text}" if provider else text


# ACP's "Quota exceeded". codex-acp sends it with or without data; Claude's carries its own kind.
_QUOTA_EXCEEDED = -32003


def _iso_time(value: object) -> datetime | None:
    """An RFC 3339 time with an offset, in UTC; anything else is None."""
    if not isinstance(value, str) or len(value) > 64:
        return None
    try:
        parsed = datetime.fromisoformat(value)
        return parsed.astimezone(UTC) if parsed.tzinfo is not None else None
    except (ValueError, OverflowError):
        return None


def _missing_session(exc: RequestError, session_id: str) -> bool:
    """Only an explicitly identified missing session can trigger replacement.

    claude-agent-acp and codex-acp name it in ``data.sessionId``.
    """
    return (
        exc.code == -32002
        and isinstance(exc.data, Mapping)
        and exc.data.get("sessionId") == session_id
    )


def _marks_own_turn_end(update: Mapping[str, Any]) -> bool:
    """Whether a ``usage_update`` closes a turn the agent ran on its own: Claude stamps its origin there."""
    meta = update.get("_meta")
    return isinstance(meta, Mapping) and isinstance(meta.get("_claude/origin"), Mapping)


def _update_body(update: Mapping[str, Any]) -> dict[str, Any]:
    inner = update.get("update")
    if (
        "sessionUpdate" not in update
        and "session_update" not in update
        and isinstance(inner, Mapping)
    ):
        return dict(inner)
    return dict(update)


class AcpSession:
    def __init__(
        self,
        connection: AcpConnection,
        spec: AgentSpec,
        *,
        session_id: str,
        config_options: list[dict[str, Any]],
        journal: SessionJournal,
        broker: PermissionBroker,
        session_meta: Mapping[str, Any] | None = None,
        managed: bool = False,
    ) -> None:
        self._connection = connection
        self.spec = spec
        self.session_id = session_id
        self.config_options = config_options
        self._journal = journal
        self._broker = broker
        self._managed = managed
        self._in_setup_rpc = False
        self._setup_events: list[StreamEvent] = []
        meta = dict(session_meta or {})
        self.meta_key = json.dumps(meta, sort_keys=True)
        self._meta = meta
        self._normalizer = UpdateNormalizer(spec, session_id)
        self._seed_values()
        self._lock = asyncio.Lock()
        self._queue: asyncio.Queue[StreamEvent] = asyncio.Queue()
        self._late_queue: asyncio.Queue[StreamEvent | _IdleCheckpoint | None] = asyncio.Queue()
        self._idle_checkpoint_hook: Callable[[], None] | None = None
        self._idle_generation = 0
        self._idle_checkpoint_pending: int | None = None
        self._idle_checkpoint_enabled = True
        self._idle_checkpoint_closed = False
        self._late_followups_pending = False
        self._background_stopped = False
        self._prompt_active = False
        # When the running turn began (``time.monotonic``): an end observed before it is not one
        # this turn could have answered, even if its tail read lands after the turn started.
        self._prompt_started_at = 0.0
        # When a running turn last produced output of its own (``time.monotonic``). A deferred end
        # older than it arrived before that output, so the turn answered it and it is not announced.
        self._last_turn_output_at = 0.0
        # When the agent last sent anything for this session, and the calls it has not finished:
        # together they tell a turn that is quiet because it works from one that was lost.
        self._last_update_at = 0.0
        self._open_calls: set[str] = set()
        self._replaying = False
        # Kept only to rebuild a missing journal: a long session replays hundreds of MB.
        self._keep_replay = True
        self._replay: list[dict[str, Any]] = []
        self._text = TurnText()
        self._late_text = TurnText()
        self._late_open = False
        self._late_substantive = False
        # Set by the host: called with the shell ends this session has emitted and not yet offered,
        # when a late turn starts speaking. Returns the notice the reply answers, or None.
        self.continuation_hook: Callable[[list[ShellFinishedEvent]], str | None] | None = None
        # Set by the provider: arm and close the managed grant for a native late turn.
        self.late_turn_hook: Callable[[], None] | None = None
        self.late_turn_close_hook: Callable[[], None] | None = None
        # Set by the host: called with no arguments whenever the number of running background shells
        # changes, so the chat rows can show it. The count itself is read from ``running_shells``.
        self.shells_hook: Callable[[], None] | None = None
        self._shells_reported = 0
        self._agents_reported = 0
        self._cwd: Path | None = None
        self._workflows: dict[str, asyncio.Task[None]] = {}
        self._seen_workflows: dict[str, bool] = {}  # wrapper id -> terminal ACP update received
        self._workflow_children: dict[str, ToolUseEvent] = {}
        # The shell ends this session emitted and has not offered to a continuation, by call id.
        self._ended_shells: dict[str, ShellFinishedEvent] = {}
        self._late_speaking = False
        # The open late turn holds the agent's own work, not only a background
        # subagent's progress or a background end notice. Only such a turn
        # holds the next prompt.
        self._late_own = False
        self._quiet_task: asyncio.Task[None] | None = None
        # Background shells whose process ends silently (no terminal meta): settled by a liveness check.
        self._shells = ShellLiveness()
        # End notices waiting for the prompt to finish, and the tasks reading their output tails.
        self._deferred_ends: list[ShellFinishedEvent] = []
        self._end_tasks: set[asyncio.Task[None]] = set()
        # The command each background shell was launched with, by call id, until it settles.
        self._shell_commands: dict[str, str] = {}
        self._shell_task: asyncio.Task[None] | None = None
        # The not-offered model status is reported once per session.
        self._model_reported = False
        self._opened_values: dict[str, str] = {}
        self._outer_emit = broker.emit
        broker.emit = self._emit

    @classmethod
    async def open(
        cls,
        connection: AcpConnection,
        spec: AgentSpec,
        *,
        cwd: Path,
        resume: str | None,
        additional_dirs: Sequence[str],
        journal_dir: Path,
        broker: PermissionBroker,
        session_meta: Mapping[str, Any] | None = None,
        managed_mcp: ManagedMcpAttachment | None = None,
        phase_changed: Callable[[str], None] | None = None,
    ) -> tuple[AcpSession, bool]:
        """Returns ``(session, replaced)``. ``replaced`` when ``resume`` was given but a new session had to be created."""
        meta = dict(session_meta or {})
        provisional = resume or "_pending"
        session = cls(
            connection,
            spec,
            session_id=resume or "",
            config_options=[],
            journal=SessionJournal(journal_file(journal_dir, spec.id, provisional)),
            broker=broker,
            session_meta=meta,
            managed=managed_mcp is not None,
        )
        session._keep_replay = resume is None or not journal_file(journal_dir, spec.id, resume).exists()
        # The client forwards updates here while load replays, before ``open`` returns.
        # Cleared on every exit: after open, routing belongs to the provider's client slot,
        # and a closed session must never keep receiving updates through this fallback.
        setattr(connection, "_pending_session", session)
        try:
            if managed_mcp is not None:
                connection.register_secret(managed_mcp.bearer)
                capabilities = connection.agent_capabilities.get("mcpCapabilities")
                if not isinstance(capabilities, Mapping) or capabilities.get("http") is not True:
                    raise ManagedMcpError("Managed MCP HTTP attachment is not supported.")
            try:
                with session._setup_update_scope():
                    session_id, replaced, options, replay = await session._establish(
                        cwd, resume, additional_dirs, meta, managed_mcp, phase_changed
                    )
            except Exception:
                if managed_mcp is None:
                    raise
                raise ManagedMcpError("Managed MCP session attachment failed.") from None
        finally:
            setattr(connection, "_pending_session", None)
        session.session_id = session_id
        session._cwd = cwd
        session._normalizer.session_id = session_id
        session.config_options = options
        session._seed_values()
        path = journal_file(journal_dir, spec.id, session_id)
        session._journal = SessionJournal(path)
        if replay:
            session._rebuild(replay)
        return session, replaced

    async def _establish(
        self,
        cwd: Path,
        resume: str | None,
        additional_dirs: Sequence[str],
        meta: Mapping[str, Any],
        managed_mcp: ManagedMcpAttachment | None,
        phase_changed: Callable[[str], None] | None,
    ) -> tuple[str, bool, list[dict[str, Any]], list[dict[str, Any]]]:
        arguments: dict[str, Any] = dict(meta)
        if managed_mcp is not None:
            arguments["mcp_servers"] = [{
                "type": "http", "name": "ciaobot", "url": managed_mcp.url,
                "headers": [{"name": "Authorization", "value": f"Bearer {managed_mcp.bearer}"}],
            }]
        if self._cap_object("sessionCapabilities", "additionalDirectories"):
            arguments["additional_directories"] = [str(path) for path in additional_dirs]
        if resume and self._cap_flag("loadSession"):
            if phase_changed is not None:
                phase_changed("session_load")
            response, replay = await self._try_load(cwd, resume, arguments, managed_mcp is not None)
            if response is not None:
                return resume, False, _config_options(response), replay
        elif resume and self._cap_object("sessionCapabilities", "resume"):
            if phase_changed is not None:
                phase_changed("session_resume")
            try:
                response = await self._connection.conn.resume_session(
                    session_id=resume, cwd=str(cwd), **arguments
                )
            except RequestError as exc:
                if managed_mcp is not None and not _missing_session(exc, resume):
                    raise
                response = None
            if response is not None:
                return resume, False, _config_options(response), []
        if phase_changed is not None:
            phase_changed("session_new")
        if resume:
            created = await self._connection.conn.new_session(cwd=str(cwd), **arguments)
            return created.session_id, True, _config_options(created), []
        created = await self._connection.conn.new_session(cwd=str(cwd), **arguments)
        return created.session_id, False, _config_options(created), []

    async def _try_load(
        self,
        cwd: Path,
        resume: str,
        arguments: Mapping[str, Any],
        managed: bool,
    ) -> tuple[Any, list[dict[str, Any]]]:
        self._replaying = True
        try:
            response = await self._connection.conn.load_session(
                cwd=str(cwd), session_id=resume, **arguments
            )
        except RequestError as exc:
            if managed and not _missing_session(exc, resume):
                raise
            response = None
        finally:
            self._replaying = False
            replay = list(self._replay)
            self._replay.clear()
        if response is None:
            return None, []
        return response, replay

    def _cap_flag(self, key: str) -> bool:
        return self._connection.agent_capabilities.get(key) is True

    def _cap_object(self, *keys: str) -> bool:
        node: Any = self._connection.agent_capabilities
        for key in keys:
            if not isinstance(node, Mapping):
                return False
            value = node.get(key)
            if value is None:
                return False
            node = value
        return True

    def _seed_values(self) -> None:
        for option in self.config_options:
            option_id = option.get("id")
            current = option.get("currentValue")
            if isinstance(option_id, str) and current is not None:
                self._normalizer.current_values[option_id] = str(current)
        # What the agent chose itself when the session opened. A later turn
        # whose chat went back to the provider default restores it: the turn
        # reuses this live session rather than opening a fresh one.
        self._opened_values = dict(self._normalizer.current_values)

    def _offered(self, config_id: str) -> list[str]:
        for option in self.config_options:
            if option.get("id") != config_id:
                continue
            values: list[str] = []
            for item in option.get("options") or []:
                if not isinstance(item, Mapping):
                    continue
                if isinstance(item.get("value"), str):
                    values.append(item["value"])
                for sub in item.get("options") or []:
                    if isinstance(sub, Mapping) and isinstance(sub.get("value"), str):
                        values.append(sub["value"])
            return values
        return []

    def _emit(self, event: StreamEvent) -> None:
        self._last_update_at = time.monotonic()
        self._note_update([event], kind="permission_request")
        self._outer_emit(event)

    def on_update(self, update: Mapping[str, Any]) -> None:
        """Enqueue one update. Synchronous: no await before the queue put."""
        self._last_update_at = time.monotonic()
        session_id = update.get("sessionId")
        if isinstance(session_id, str) and self.session_id and session_id != self.session_id:
            if self._replaying and self.spec.subagent_sessions:
                # A load replays child sessions too; ``_rebuild`` keeps those this root announced.
                if self._keep_replay:
                    self._replay.append(dict(update))
                return
            # A subagents-RFD child session reports its own work.
            if self._normalizer.owns_child_session(session_id) and not self._replaying and not (
                self._background_stopped and not self._in_setup_rpc
            ):
                body = _update_body(update)
                kind = canonical(body).get("sessionUpdate")
                self._note_child_events(
                    self._normalizer.feed_child_session(session_id, body),
                    kind=kind if isinstance(kind, str) else "",
                )
            return
        if self._replaying:
            if self._keep_replay:
                self._replay.append(dict(update))
            return
        if self._background_stopped and not self._in_setup_rpc:
            return
        body = _update_body(update)
        canon = canonical(body)
        kind = canon.get("sessionUpdate")
        call_id = canon.get("toolCallId")
        if isinstance(call_id, str) and call_id in self._seen_workflows:
            # Even an empty _note_update can arm a native turn. Drop replays before normalization.
            if kind == "tool_call" or (kind == "tool_call_update" and self._seen_workflows[call_id]):
                return
            if kind == "tool_call_update" and canon.get("status") in ("completed", "failed"):
                self._seen_workflows[call_id] = True
                if canon.get("status") == "failed" and call_id in self._workflows:
                    self._workflows[call_id].cancel()
                    # Cancellation before a task's first tick never enters its finally block.
                    self._workflows.pop(call_id)
                    self._workflow_progress(self._interrupt_workflow(call_id))
        events = self._normalizer.feed(body)
        if self._managed:
            # Direct calls echo the same save. Only the grant reports live
            # cards; _rebuild still understands historical direct results.
            for event in events:
                if isinstance(event, ToolUseEvent):
                    event.artifact = None
        if self._normalizer.compacted:
            self._normalizer.compacted = False
            events.append(ContextCompactedEvent(type="context_compacted"))
        self._note_update(events, kind=kind if isinstance(kind, str) else "")
        if self.spec.id == "claude" and self._cwd is not None:
            for event in events:
                if (isinstance(event, ToolUseEvent) and event.tool_name == "Workflow"
                        and not event.parent_tool_use_id and event.tool_use_id
                        and event.tool_use_id not in self._workflows and event.tool_use_id not in self._seen_workflows
                        and len(self._workflows) < workflows.MAX_RUNS):
                    call = event.tool_use_id
                    self._seen_workflows[call] = False
                    if len(self._seen_workflows) > workflows.RECENT_CALLS:
                        oldest = next(key for key in self._seen_workflows if key not in self._workflows)
                        del self._seen_workflows[oldest]
                    self._workflows[call] = asyncio.create_task(self._watch_workflow(self._cwd, call))
        if (
            self.spec.marks_own_turn_end
            and kind == "usage_update"
            and not self._prompt_active
            and self._late_open
            and _marks_own_turn_end(canon)
        ):
            # The agent's own turn ended at a marker it sent itself: what it says next is a new
            # reply, not more of this one. While a prompt runs, that turn's own end closes it.
            self._close_late()

    async def _watch_workflow(self, cwd: Path, call: str) -> None:
        """Follow only this wrapper. The CLI itself delivers the single parent notification."""
        log = workflows.WorkflowLog(cwd, self.session_id)
        remaining = workflows.TERMINAL_POLLS
        try:
            for attempt in range(workflows.MAX_POLLS):
                changes = await asyncio.to_thread(log.poll, {call})
                self._workflow_progress(changes)
                run = log.runs.get(call)
                if run and run.ended:
                    # Claude can notify the parent before the child journal's final flush.
                    if not remaining:
                        return
                    remaining -= 1
                elif not run and attempt >= workflows.LAUNCH_POLLS:
                    return
                await asyncio.sleep(workflows.POLL_SECONDS)
        finally:
            if self._workflows.get(call) is asyncio.current_task():
                del self._workflows[call]
                self._workflow_progress(self._interrupt_workflow(call))
                if not self.workflow_open and not self._prompt_active:
                    # The last poll can be empty. Order settlement after any queued
                    # native reply and final child cards without opening a turn.
                    self._late_queue.put_nowait(WorkflowSettledEvent(type="workflow_settled"))

    def _workflow_progress(self, changes: list[ToolUseEvent]) -> None:
        """A disk observation is never a native turn: don't arm a grant or synthesize a reply."""
        if not changes:
            return
        if not self._prompt_active:
            changes[-1].workflow_batch_end = True
        for event in changes:
            child = event.tool_use_id or ""
            if event.type == "tool_use":
                self._workflow_children[child] = event
            else:
                self._workflow_children.pop(child, None)
            lifecycle = ChildRoundEvent("child_round", child, event.subagent_status or "started")
            self._journal_event(event)
            if self._prompt_active:
                self._queue.put_nowait(lifecycle)
                self._queue.put_nowait(event)
            else:
                self._late_queue.put_nowait(lifecycle)
                self._late_queue.put_nowait(event)
        self._report_shells()
        self._queue_idle_checkpoint()

    def _interrupt_workflow(self, call: str) -> list[ToolUseEvent]:
        results = []
        for child, event in list(self._workflow_children.items()):
            if event.workflow_tool_use_id == call:
                del self._workflow_children[child]
                results.append(workflows.child_event(call, child.rsplit(":", 1)[-1], status="interrupted"))
        return results

    def on_ext(
        self,
        method: str,
        payload: Any,
        hook: Callable[[UpdateNormalizer, str, Mapping[str, Any]], list[StreamEvent]],
    ) -> None:
        """Enqueue the events of one extension notification. Synchronous, like :meth:`on_update`.

        Only a notification that yields events counts as agent output. One that yields none (an
        auth status, a child of another session) must not touch the late turn: an empty late turn
        would otherwise open, close as substantive, and wake the chat for nothing.
        """
        if not isinstance(payload, Mapping):
            return
        if self._replaying:
            if method == SUBAGENT_SESSION_UPDATE and self._keep_replay:
                self._replay.append(dict(payload))  # the replayed children's announcements and ends
            return
        # The child tracker owns this fence: a cancelled child can report
        # its end after Stop, but resume_children admits the next round.
        if self._normalizer.children_stopped and not self._in_setup_rpc:
            return
        self._note_child_events(hook(self._normalizer, method, payload), kind="ext")

    def _note_child_events(self, events: list[StreamEvent], *, kind: str) -> None:
        """Enqueue ``events`` with the child rounds they started or ended."""
        lifecycle = self._normalizer.take_child_lifecycle()
        # A native round can finish without a transcript result, e.g. after
        # its provisional Agent row was reassigned to another child.
        for child in self._normalizer.take_finished_children():
            if child.reports_in_turn and self._prompt_active:
                # The agent tells the running turn itself: no notice and no wake for it.
                continue
            self._end_background_work(child.notice_id, child.description, "", child.started_at, None, subagent=True)
        if lifecycle or events:
            self._note_update([*lifecycle, *events], kind=kind if events else "child_round")
        else:
            # A child can start under an existing Agent row without a transcript event.
            self._report_shells()
            self._queue_idle_checkpoint()

    @contextlib.contextmanager
    def _setup_update_scope(self) -> Iterator[None]:
        """Collect managed metadata only while an open or config RPC is in flight."""
        self._in_setup_rpc = self._managed
        try:
            yield
        finally:
            self._in_setup_rpc = False

    def artifact_saved(self, key: str, title: str, action: str) -> None:
        """One result per committed save, even when one execute wraps several calls."""
        if not (self._prompt_active or self._late_open):
            return
        event = ToolUseEvent(
            type="tool_result", tool_name="ciaobot_artifact", tool_use_id=f"artifact:{uuid4().hex}",
            artifact={"id": key, "title": bounded_text(title, 200).strip(), "action": action},
        )
        self._note_update([event], kind="tool_call_update")

    def _note_update(self, events: list[StreamEvent], *, kind: str) -> None:
        for event in events:
            if isinstance(event, ToolUseEvent) and event.tool_use_id:
                if event.type == "tool_result":
                    self._open_calls.discard(event.tool_use_id)
                elif event.type == "tool_use":
                    self._open_calls.add(event.tool_use_id)
        self._finish_shells(events)
        self._track_shells(events)
        self._report_shells()
        if self._prompt_active:
            self._note_turn_output(events)
            for raw in events:
                for event in self._text.feed(raw):
                    self._queue.put_nowait(event)
                    self._journal_event(event)
            return
        if self._managed and not self._late_open and not events and kind in _SETUP_QUIET_METADATA:
            # The adapter can send command discovery, usage, or configuration
            # metadata after its RPC reply. Without a work event, it cannot
            # start a native turn.
            return
        if (
            self._in_setup_rpc and not self._late_open
            and kind in _SETUP_METADATA
            and all(isinstance(event, (ModelChangedEvent, SessionTitleEvent)) for event in events)
        ):
            # Forward setup metadata even if the write guard later refuses
            # the prompt. This metadata alone is not native work.
            self._setup_events.extend(events)
            return
        self._touch_late(events, substantive=kind not in _LATE_QUIET)

    def _note_turn_output(self, events: list[StreamEvent]) -> None:
        """Remember when the running turn last produced output of its own.

        Only the agent's own top-level reply and its calls on other tools count. The ending shell's
        own completion is exactly what the turn has not answered yet, and a subagent's text is not
        the turn's answer to it.
        """
        for event in events:
            if isinstance(event, AssistantTextDelta) and event.parent_tool_use_id is None:
                self._last_turn_output_at = time.monotonic()
            elif isinstance(event, ToolUseEvent) and event.parent_tool_use_id is None:
                if event.tool_use_id in self._ended_shells:
                    continue
                self._last_turn_output_at = time.monotonic()

    def _finish_shells(self, events: list[StreamEvent]) -> None:
        """End tracking of each background shell the provider has settled, with its exit code when sent.

        A Claude ``terminal_exit`` or a normalizer result is the provider's own settle. It is the
        one place a tracked shell ends from the events, so the poll that follows finds it gone.
        """
        for event in events:
            if (
                isinstance(event, ToolUseEvent) and event.type == "tool_result" and not event.background
                and event.tool_use_id
            ):
                shell = self._shells.release(event.tool_use_id)
                if shell is not None:
                    self._end_shell(event.tool_use_id, shell, event.exit_code)

    def _end_shell(
        self, call_id: str, shell: TrackedShell, exit_code: int | None, *, claiming: bool = False
    ) -> None:
        self._end_background_work(call_id, shell.command, shell.output_path, shell.launched_at, exit_code,
                                  claiming=claiming)

    def _end_background_work(
        self, call_id: str, command: str, output_path: str, started_at: float, exit_code: int | None,
        *, claiming: bool = False, subagent: bool = False,
    ) -> None:
        """Announce that tracked background work ended, once.

        An end observed while a continuation is still speaking is covered by it: the agent already
        reported on the shells that were known, so this one gets no card and no wake. ``claiming``
        ends are the ones the continuation itself settles, and they are offered to it.
        """
        if self._late_speaking and not claiming:
            logger.info("Background work %s ended while the provider's continuation was speaking; it is covered", call_id)
            return
        event = ShellFinishedEvent(
            type="shell_finished",
            tool_use_id=call_id,
            command=command,
            output_path=output_path,
            subagent=subagent,
            duration_s=round(time.monotonic() - started_at, 1),
            exit_code=exit_code,
            ended_at=time.monotonic(),
        )
        if claiming and event.exit_code is None and output_path:
            # A claiming end is offered to the continuation in this same step, before the tail read
            # below can run: take the trailer's verdict here, or the notice it builds has no status.
            self._read_tail_into(event, output_path)
        # Kept here, not only in the queue: a continuation may speak before the drain dequeues this end.
        self._ended_shells[call_id] = event
        while len(self._ended_shells) > _SHELL_COMMANDS_LIMIT:
            del self._ended_shells[next(iter(self._ended_shells))]
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            self._deliver_end(event)
            return
        # A task per shell: one slow read never holds up another shell's settle.
        task = loop.create_task(self._read_tail_then_deliver(event, output_path))
        self._end_tasks.add(task)
        generation = self._idle_generation
        task.add_done_callback(lambda done: self._end_task_done(done, generation))

    def _end_task_done(self, task: asyncio.Task[None], generation: int) -> None:
        self._end_tasks.discard(task)
        if generation == self._idle_generation:
            self._queue_idle_checkpoint()

    def _read_tail_into(self, event: ShellFinishedEvent, path: str) -> None:
        """Read *event*'s output tail and take Claude's trailer as the verdict; a no-op once read."""
        if event.output_tail is not None:
            return
        try:
            event.output_tail = read_tail(path)
        except OSError:
            event.output_tail = None
        ended = claude_shell_end(path, event.output_tail) if event.exit_code is None else None
        if ended is not None and event.output_tail is not None:
            # The trailer becomes the notice's verdict, so it is not repeated in the tail.
            event.killed, event.exit_code = ended
            event.output_tail = event.output_tail[:-1]

    async def _read_tail_then_deliver(self, event: ShellFinishedEvent, path: str) -> None:
        try:
            await asyncio.wait_for(asyncio.to_thread(self._read_tail_into, event, path), SHELL_TAIL_READ_S)
        except (TimeoutError, OSError):
            event.output_tail = None
        self._deliver_end(event)

    def _deliver_end(self, event: ShellFinishedEvent) -> None:
        """Queue an end notice on the late path, or hold it until the running prompt finishes.

        A late turn must not open while a prompt is running: the event waits here and
        ``_flush_deferred_ends`` delivers it when the prompt ends.
        """
        if self._prompt_active:
            self._deferred_ends.append(event)
            return
        self._touch_late([event], substantive=False)

    def _flush_deferred_ends(self) -> None:
        """Announce the ends the finished prompt did not answer; the ones it did are dropped.

        A turn that went on after a shell's end, with output of its own, was told about that end and
        answered it, so a notice now would report the same end twice. An end with no output after it
        is still announced: Ciaobot must not silently lose a completion the agent never reported.
        """
        pending, self._deferred_ends = self._deferred_ends, []
        for event in pending:
            if (
                not event.subagent
                and self._prompt_started_at <= event.ended_at < self._last_turn_output_at
            ):
                # A background subagent ends with no reply of its own and the turn is never told,
                # so only a shell's end can be covered by what followed it.
                logger.info("Background work %s ended and its turn answered it; it is covered", event.tool_use_id)
                self._ended_shells.pop(event.tool_use_id, None)
                continue
            self._touch_late([event], substantive=False)

    def _track_shells(self, events: list[StreamEvent]) -> None:
        """Track ACP shell launch acknowledgements; native child rounds have their own lifecycle."""
        for event in events:
            if (
                isinstance(event, ToolUseEvent) and event.type == "tool_use"
                and event.shell_background and event.tool_use_id
            ):
                # Kept until the launch acknowledgement arrives, so the end notice can name it.
                self._shell_commands[event.tool_use_id] = event.tool_input
                while len(self._shell_commands) > _SHELL_COMMANDS_LIMIT:
                    del self._shell_commands[next(iter(self._shell_commands))]
                continue
            if not (isinstance(event, ToolUseEvent) and event.type == "tool_result" and event.shell
                    and event.background and event.tool_use_id):
                continue
            command = self._shell_commands.pop(event.tool_use_id, "")
            if event.shell_pid is None:
                # No pid on the wire (Claude): it ends only by the provider's own settle.
                tracked = self._shells.track_unpolled(
                    event.tool_use_id, command=command, output_path=event.output_path,
                )
            else:
                # One ``ps`` snapshot, taken once per launch: the start time is what identifies the pid.
                tracked = self._shells.track(
                    event.tool_use_id, event.shell_pid, process_table(),
                    command=command, output_path=event.output_path,
                )
            if not tracked or event.shell_pid is None:
                continue  # a pid-less shell is never polled
            if self._shell_task is None or self._shell_task.done():
                self._shell_task = asyncio.create_task(self._watch_shells())

    async def _watch_shells(self) -> None:
        """Settle each tracked shell as its process ends; stops when none with a pid is left."""
        while self._shells.polling:
            await asyncio.sleep(CHECK_INTERVAL_S)
            table = await asyncio.to_thread(process_table)
            for call_id, shell in self._shells.settled(table):
                # The same path a tool_result takes: the journal (history) and the live queue.
                # The shell is already released, so this settle does not end it a second time.
                self._note_update(
                    [ToolUseEvent(type="tool_result", tool_use_id=call_id, is_error=False, polled_shell_settle=True)],
                    kind="shell_settle",
                )
                # The poll cannot tell how it ended: no exit code.
                self._end_shell(call_id, shell, None)

    def _touch_late(self, events: list[StreamEvent], *, substantive: bool) -> None:
        # Managed setup can admit native work before the next prompt starts.
        # Keep accepting the rest of that reply after the RPC returns.
        if self._in_setup_rpc and not self._idle_checkpoint_closed:
            self._background_stopped = False
        # Foreground Stop fences the old generation, but does not stop its
        # shells or the adapter. New late output must be able to settle via
        # the reader before the next prompt (which itself waits for idle).
        if not self._idle_checkpoint_closed and not self._background_stopped:
            self._idle_checkpoint_enabled = True
        self._late_followups_pending = True
        if not self._late_speaking and any(
            isinstance(event, AssistantTextDelta) and event.parent_tool_use_id is None for event in events
        ):
            # The provider's own continuation starts: a shell notice it answers is journaled first,
            # so a reload shows the card before the reply, as the live view does.
            self._late_speaking = True
            self._claim_continuation()
        if not self._late_open:
            self._late_open = True
            self._late_own = False
            self._late_text = TurnText()
            self._late_substantive = False
            hook = self.late_turn_hook
            if hook is not None:
                try:
                    hook()
                except Exception:
                    logger.exception("Late-turn managed grant could not be armed")
        if substantive:
            self._late_substantive = True
            if any(
                not isinstance(event, (ShellFinishedEvent, ChildRoundEvent))
                and getattr(event, "parent_tool_use_id", None) is None
                for event in events
            ):
                self._late_own = True
        for raw in events:
            for event in self._late_text.feed(raw):
                self._late_queue.put_nowait(event)
                self._journal_event(event)
        self._arm_quiet()
        if not self._late_own:
            # Background progress alone settles as soon as the host has read it.
            self._queue_idle_checkpoint()

    def _settle_dead_shells(self) -> None:
        """End each tracked shell whose process is already gone, before the poll has noticed.

        A continuation starts because a shell ended: that end must be in the claim, not found later.
        """
        if not self._shells.polling:
            return
        try:
            table = process_table()
        except Exception:  # noqa: BLE001 — a failed process listing settles nothing
            logger.exception("Could not read the process table to settle a finished shell")
            return
        for call_id, shell in self._shells.settled(table):
            self._end_shell(call_id, shell, None, claiming=True)
        self._report_shells()

    def _claim_continuation(self) -> None:
        """Offer this session's unclaimed shell ends to the host; journal and queue the notice it returns.

        Never raises: a failing hook or journal write is logged, and the reply that follows is kept.
        """
        self._settle_dead_shells()
        ended = list(self._ended_shells.values())
        self._ended_shells.clear()
        hook = self.continuation_hook
        if hook is None:
            return  # the host also holds ends the drain dequeued earlier: it is asked even when ended is empty
        try:
            notice = hook(ended)
        except Exception:
            logger.exception("Shell notice claim failed; the reply is kept without its notice")
            return
        if not notice:
            return
        try:
            self._journal.user(notice, turn_origin="background_run")
        except Exception:
            logger.exception("Could not journal a claimed shell notice; the reply is kept without it")
            return
        self._late_queue.put_nowait(WakeNoticeEvent(type="wake_notice", text=notice))

    def _arm_quiet(self) -> None:
        previous = self._quiet_task
        self._quiet_task = asyncio.create_task(self._quiet_wait())
        if previous is not None and previous is not asyncio.current_task():
            previous.cancel()

    async def _quiet_wait(self) -> None:
        try:
            await asyncio.sleep(self.spec.quiet_period_s)
        except asyncio.CancelledError:
            return
        self._close_late()

    def _close_late(self) -> None:
        event = self._end_late()
        if event is not None:
            self._late_queue.put_nowait(event)
        self._queue_idle_checkpoint()

    def _queue_idle_checkpoint(self) -> None:
        """Place a private checkpoint after all currently queued late events."""
        if (
            self._idle_checkpoint_hook is None
            or not self._idle_checkpoint_enabled
            or self._idle_checkpoint_pending is not None
            or self._prompt_active
            or self.own_late_turn_open
        ):
            return
        # Background shells and subagents still running do not hold the
        # checkpoint: a new prompt may start beside them.
        self._idle_checkpoint_pending = self._idle_generation
        self._late_queue.put_nowait(_IdleCheckpoint(self._idle_generation))

    def _invalidate_idle_checkpoints(self, *, closed: bool = False) -> None:
        """Fence queued markers and completion callbacks from the old lifetime."""
        self._idle_generation += 1
        self._idle_checkpoint_pending = None
        self._idle_checkpoint_enabled = False
        self._idle_checkpoint_closed = self._idle_checkpoint_closed or closed
        self._late_followups_pending = False

    def _set_idle_checkpoint_hook(self, hook: Callable[[], None] | None) -> None:
        """Observe this session's idle checkpoints via its existing late reader.

        A checkpoint is a point-in-time observation, not a reservation of the
        session. The caller must recheck ownership and work before reuse.
        """
        self._idle_checkpoint_hook = hook
        if hook is not None:
            self._queue_idle_checkpoint()

    def _end_late(self, *, stopped: bool = False, interrupted: bool = False) -> ResultEvent | None:
        """Close the open late turn and journal its result. Returns that result when it had text.

        The caller decides where the result goes: a drain queue for a turn that ended on its own,
        or the Stop that asked for it (``stopped``), which keeps the partial reply and wakes nobody.
        """
        if not self._late_open:
            return None
        self._late_open = False
        self._late_speaking = False
        self._late_own = False
        task = self._quiet_task
        self._quiet_task = None
        if task is not None and task is not asyncio.current_task():
            task.cancel()
        hook = self.late_turn_close_hook
        if hook is not None:
            try:
                hook()
            except Exception:
                logger.exception("Late-turn managed grant could not be closed")
        event: ResultEvent | None = None
        for delta in self._late_text.finish():
            self._late_queue.put_nowait(delta)
            self._journal_event(delta)
        if self._late_substantive:
            if interrupted:
                # The journal already contains the partial chunks. Do not promote
                # them to a final answer when the adapter dies mid-reply.
                event = ResultEvent(
                    type="result", is_error=True, origin="task-notification",
                    result="The agent disconnected before it finished replying.",
                    session_id=self.session_id, effective_model=self._current_model(),
                    usage=dict(self._normalizer.usage), final_text="",
                )
            else:
                event = result_event(
                    "end_turn",
                    text=self._late_text,
                    session_id=self.session_id,
                    model=self._current_model(),
                    usage=dict(self._normalizer.usage),
                    origin="task-notification",
                )
            event.wake_notice = LATE_WAKE_NOTICE
            event.stopped = stopped
            # Only a live child or an actual Monitor can turn the reply into
            # progress. Independent Bash sessions may outlive the final answer.
            event.background_progress = (
                not stopped and not interrupted
                and (self.running_agents > 0 or self._normalizer.monitor_open)
                and not asks_the_person(event.result)
            )
            self._journal_event(event)
        self._late_text = TurnText()
        self._late_substantive = False
        return event

    def _journal_event(self, event: StreamEvent) -> None:
        if isinstance(event, (ChildRoundEvent, PermissionResolvedEvent)) or (
            isinstance(event, PermissionRequestEvent) and event.shell_command
        ):
            return
        # Lazy: the providers package must not import ciao.web at module load.
        from ciao.web.chat_broker import event_to_json

        payload = event_to_json(event)
        if isinstance(payload, dict):
            self._journal.event(payload)

    def journal_result(self, event: ResultEvent) -> None:
        """Record a terminal result the provider synthesized after the prompt stream failed.

        The normal prompt path journals its own result. When ``_turn_result`` raises,
        the provider turns the failure into a kept answer with a warning; journaling
        that terminal keeps a reload's history identical to the live turn.
        """
        self._journal_event(event)

    @property
    def streamed_answer(self) -> str:
        """The top-level answer text that finished streaming in the current prompt turn.

        ``TurnText.final_text`` starts at the last top-level tool call or message
        boundary. Without either, the whole reply is the answer. An empty
        string means only commentary or tool progress arrived, never a final answer.
        """
        final = self._text.final_text
        if final is not None:
            return final
        return self._text.result

    def _rebuild(self, updates: Sequence[Mapping[str, Any]]) -> None:
        """Journal a load replay as the live path would have: each turn's prompt, then its events.

        The normalizer drops ``user_message_chunk`` (live, ``_prompt`` journals the prompt), so
        the replayed prompts are taken here. Consecutive chunks of one message are one row, written
        before the next update reaches the normalizer, so it sits before its turn's events. A
        subagent's prompt and a block nobody typed (``replayed_prompt``) are not journaled.
        """
        normalizer = UpdateNormalizer(self.spec, self.session_id)
        turn = TurnText()
        blocks: list[str] = []
        message: object = None

        def flush() -> None:
            prompt = replayed_prompt(blocks)
            blocks.clear()
            if prompt:
                self._journal.user(prompt)

        for update in updates:
            body = _update_body(update)
            fields = canonical(body)
            kind = fields.get("sessionUpdate")
            if kind in SUBAGENT_UPDATE_KINDS:
                events = normalizer.feed_subagent(update)
            elif update.get("sessionId") not in (None, self.session_id):
                events = normalizer.feed_child_session(str(update.get("sessionId")), body)
            else:
                events = None
            if events is not None:
                if events:
                    flush()
                    message = None
                for event in events:
                    self._journal_event(event)
                continue
            if kind == "user_message_chunk":
                if normalizer.parent_of(fields) is not None:
                    continue
                for delta in turn.finish():
                    self._journal_event(delta)
                turn = TurnText()
                # A message is the chunks that share a messageId (both real adapters stamp
                # one); chunks without one are one message only while nothing came between.
                message_id = fields.get("messageId")
                if message_id != message:
                    flush()
                message = message_id
                text = chunk_text(fields)
                if text is not None:
                    blocks.append(text)
                continue
            flush()
            message = None
            for raw in normalizer.feed(body):
                for event in turn.feed(raw):
                    self._journal_event(event)
        for delta in turn.finish():
            self._journal_event(delta)
        flush()
        # A replayed subagent with no end in the replay is not running in this process.
        for event in normalizer.stop_children():
            self._journal_event(event)

    async def apply(
        self, *, mode: BridgeMode, model: str, thinking: str,
        require_selected_model: bool = False,
    ) -> list[StreamEvent]:
        """Hold the agent at the chat's mode, model and thinking level before a turn.

        A mode other than ``bypass`` is fail-closed: when the agent offers no value for it,
        or the switch fails, ``ModeNotApplied`` is raised and the turn must not run. Bypass
        is the one mode whose failure is only reported, since it is the looser setting.
        """
        strict = mode != "bypass"
        events: list[StreamEvent] = []
        for choice in mode_choices(self.spec, mode):
            picked = pick_value(choice, self._offered(choice.config_id))
            if picked is None:
                if strict:
                    raise ModeNotApplied(mode)
                events.append(SystemStatusEvent(
                    type="system",
                    status=f"{self.spec.id} does not offer a mode for '{mode}'.",
                ))
                continue
            events.extend(await self._set_option(choice.config_id, picked, strict=strict))
        if model or require_selected_model:
            # The model is set exactly when the agent offers it. A bare tier name (opus) is the
            # one alias mapped: to the offered model that has that word. Anything else is not
            # guessed at and not sent, so the agent keeps its default; one status line per
            # session says so.
            offered = self._offered(self.spec.model_config_id)
            target = model if model in offered else resolve_tier(model, offered)
            if target is not None:
                events.extend(await self._set_option(
                    self.spec.model_config_id, target, confirm_model=require_selected_model,
                ))
            elif require_selected_model:
                raise ModelNotConfirmed()
            elif offered and not self._model_reported:
                self._model_reported = True
                events.append(SystemStatusEvent(
                    type="system",
                    status=f"{self.spec.id} does not offer the model '{model[:_STATUS_MODEL_CHARS]}'.",
                ))
        else:
            opened = self._opened_values.get(self.spec.model_config_id)
            if opened is not None and opened in self._offered(self.spec.model_config_id):
                events.extend(await self._set_option(self.spec.model_config_id, opened))
        if thinking and self.spec.thought_config_id:
            offered = self._offered(self.spec.thought_config_id)
            if not offered or thinking in offered:
                events.extend(await self._set_option(self.spec.thought_config_id, thinking))
        elif self.spec.thought_config_id:
            opened = self._opened_values.get(self.spec.thought_config_id)
            if opened is not None and opened in self._offered(self.spec.thought_config_id):
                events.extend(await self._set_option(self.spec.thought_config_id, opened))
        events.extend(self._setup_events)
        self._setup_events.clear()
        return events

    async def _set_option(
        self, config_id: str, value: str, *, strict: bool = False, confirm_model: bool = False,
    ) -> list[StreamEvent]:
        if not confirm_model and self._normalizer.current_values.get(config_id) == value:
            return []
        failed = False
        response = None
        try:
            with self._setup_update_scope():
                response = await self._connection.conn.set_config_option(config_id, self.session_id, value)
        except RequestError as exc:
            # The adapter's error text can carry paths and settings, so only its type is logged.
            logger.warning("%s could not set %s (%s).", self.spec.id, config_id, type(exc).__name__)
            failed = True
        if confirm_model:
            reported = [
                option.get("currentValue")
                for option in _config_options(response)
                if option.get("id") == config_id
            ]
            if reported != [value]:
                raise ModelNotConfirmed()
        # Raised outside the handler: no adapter exception is chained to the turn's error.
        if failed:
            if strict:
                raise ModeNotApplied(config_id)
            return [SystemStatusEvent(
                type="system",
                status=f"{self.spec.id} could not set {config_id}.",
            )]
        self._normalizer.current_values[config_id] = value
        return []

    def _current_model(self) -> str:
        value = self._normalizer.current_values.get(self.spec.model_config_id, "")
        return value if isinstance(value, str) else str(value)

    def prompt(
        self,
        blocks: list[dict[str, Any]],
        *,
        display: str,
        dispatch: PromptWrite | None = None,
    ) -> AsyncGenerator[StreamEvent, None]:
        return self._prompt(blocks, display=display, dispatch=dispatch)

    async def _prompt(
        self,
        blocks: list[dict[str, Any]],
        *,
        display: str,
        dispatch: PromptWrite | None,
    ) -> AsyncGenerator[StreamEvent, None]:
        if self._managed and dispatch is None:
            raise ManagedMcpError("A managed ACP prompt requires guarded dispatch.")
        async with self._lock:
            async def run() -> Any:
                if dispatch is None:
                    return await self._run_prompt(blocks)

                written = False

                def begin(write: Callable[[], None]) -> None:
                    def start() -> None:
                        nonlocal written
                        write()
                        written = True
                        self._begin_prompt(display)

                    dispatch(start)

                with self._connection.guard_prompt_write(self.session_id, begin):
                    response = await self._run_prompt(blocks)
                if not written:
                    raise ManagedMcpError("Managed MCP prompt did not reach guarded dispatch.")
                return response

            try:
                if dispatch is None:
                    self._begin_prompt(display)
                # Until the guarded write, updates still belong to the native
                # late reader and the new user prompt has no journal row.
                task = asyncio.create_task(run())
                incoming: asyncio.Task[StreamEvent] | None = None
                try:
                    while True:
                        while True:
                            try:
                                yield self._queue.get_nowait()
                            except asyncio.QueueEmpty:
                                break
                        if task.done():
                            await asyncio.sleep(0)
                            if self._queue.empty():
                                # The result yield suspends this generator. Clear
                                # the flag first, with no await after the empty
                                # check, so an update that arrives while the
                                # caller consumes the result opens a late turn
                                # instead of remaining unread on this queue.
                                self._prompt_active = False
                                self._flush_deferred_ends()
                                break
                            continue
                        incoming = asyncio.create_task(self._queue.get())
                        done, _pending = await asyncio.wait(
                            {incoming, task}, return_when=asyncio.FIRST_COMPLETED
                        )
                        if incoming in done:
                            yield incoming.result()
                        else:
                            await self._requeue(incoming)
                    exc = None if task.cancelled() else task.exception()
                    if isinstance(exc, PromptDispatchRefused):
                        yield exc.event
                        return
                    for delta in self._text.finish():
                        self._journal_event(delta)
                        yield delta
                    result = self._turn_result(task)
                    self._journal_event(result)
                    yield result
                finally:
                    # A consumer that stops mid-turn (cancelled, or the generator
                    # closed) leaves the queue reader pending; cancel it so it is
                    # not destroyed pending later, logged at ERROR by asyncio.
                    if incoming is not None and not incoming.done():
                        incoming.cancel()
                    if not task.done():
                        task.cancel()
                        with contextlib.suppress(asyncio.CancelledError):
                            await task
            finally:
                self._prompt_active = False
                self._flush_deferred_ends()
                self._queue_idle_checkpoint()

    def _begin_prompt(self, display: str) -> None:
        self._background_stopped = False
        if not self._idle_checkpoint_closed:
            self._idle_checkpoint_enabled = True
        self._normalizer.resume_children()
        self._prompt_active = True
        self._prompt_started_at = self._last_update_at = time.monotonic()
        self._open_calls.clear()
        if self._late_open:
            if not self._late_own:
                # Background progress alone (a subagent's nested events, an end
                # notice) is not a reply: it closes with no result row, so no
                # task-notification result lands inside the person's turn.
                self._late_substantive = False
            self._close_late()
        self._carry_permission_requests()
        self._journal.user(display)
        self._text = TurnText()

    def _carry_permission_requests(self) -> None:
        """Hand this turn the approvals queued while it started: nothing else reads the late queue until it ends."""
        kept: list[StreamEvent | _IdleCheckpoint | None] = []
        while not self._late_queue.empty():
            event = self._late_queue.get_nowait()
            if isinstance(event, PermissionRequestEvent) and self._broker.has(event.request_id):
                self._queue.put_nowait(event)
            else:
                kept.append(event)
        for event in kept:
            self._late_queue.put_nowait(event)

    async def _requeue(self, incoming: asyncio.Task[StreamEvent]) -> None:
        if not incoming.done():
            incoming.cancel()
        try:
            event = await incoming
        except asyncio.CancelledError:
            return
        self._queue.put_nowait(event)

    async def _run_prompt(self, blocks: list[dict[str, Any]]) -> Any:
        parsed = [_CONTENT_BLOCK.validate_python(block) for block in blocks]
        return await self._connection.conn.prompt(self.session_id, parsed)

    def _turn_result(self, task: asyncio.Task[Any]) -> StreamEvent:
        if task.cancelled():
            return self._unexpected_stop()
        exc = task.exception()
        if isinstance(exc, RequestError):
            data = getattr(exc, "data", None)
            reset_at: datetime | None = None
            quota_limited = self.spec.id == "codex" and exc.code == _QUOTA_EXCEEDED
            if quota_limited and isinstance(data, Mapping):
                reset_at = _iso_time(data.get("resetsAt"))
            if isinstance(data, Mapping):
                if self.spec.id == "claude" and data.get("errorKind") == "rate_limit":
                    quota_limited = True
                    rate_limit = data.get("rateLimit")
                    raw_reset = rate_limit.get("resetsAt") if isinstance(rate_limit, Mapping) and rate_limit.get("status") == "rejected" else None
                    if isinstance(raw_reset, int) and not isinstance(raw_reset, bool):
                        try:
                            reset_at = datetime.fromtimestamp(raw_reset, UTC)
                        except (OverflowError, OSError, ValueError):
                            pass
                elif self.spec.id == "opencode":
                    error_name = data.get("errorName")
                    if error_name == "provider.auth":
                        return ResultEvent(
                            type="result", result=_OPENCODE_AUTH_FAILED,
                            session_id=self.session_id, is_error=True,
                        )
                    if (message := _opencode_provider_error(
                        exc, data, model=self._current_model(),
                    )) is not None:
                        logger.warning("opencode prompt failed with provider error %s.", error_name)
                        return ResultEvent(
                            type="result", result=message,
                            session_id=self.session_id, is_error=True,
                            quota_limited=error_name in _OPENCODE_QUOTA_ERRORS,
                        )
            if quota_limited:
                return ResultEvent(
                    type="result", result="Provider quota limit reached.",
                    session_id=self.session_id, is_error=True,
                    quota_limited=True, quota_reset_at=reset_at,
                )
        if isinstance(exc, ConnectionError) or not self._connection.alive:
            return self._unexpected_stop()
        if exc is not None:
            raise exc
        response = task.result()
        stop = getattr(response, "stop_reason", None) or "end_turn"
        return result_event(
            str(stop),
            text=self._text,
            session_id=self.session_id,
            model=self._current_model(),
            usage=self._usage_for(response),
        )

    def _usage_for(self, response: Any) -> dict[str, str]:
        usage = getattr(response, "usage", None)
        if usage is None:
            return dict(self._normalizer.usage)
        dumped = usage.model_dump(by_alias=True, exclude_none=True) if hasattr(usage, "model_dump") else dict(usage)
        fresh = UpdateNormalizer(self.spec, self.session_id)
        fresh.record_prompt_usage(dumped if isinstance(dumped, Mapping) else {})
        # The turn's token counts join the session's context occupancy and cost, which arrive
        # in usage_update frames before the response.
        return {**self._normalizer.usage, **fresh.usage}

    def _unexpected_stop(self) -> ResultEvent:
        # Raw adapter stderr is logged for diagnosis and never placed in the event.
        logger.warning(
            "%s stopped unexpectedly; stderr tail:\n%s",
            self.spec.id,
            redact_text(self._connection.stderr_tail(5)),
        )
        return ResultEvent(
            type="result",
            is_error=True,
            result=f"{self.spec.id} stopped unexpectedly.",
            session_id=self.session_id,
        )

    async def cancel(self) -> ResultEvent | None:
        """Cancel the running prompt, or the late turn the agent is running on its own.

        A foreground Stop (a prompt running, no late turn open) only cancels the prompt: tracked
        shells and their end notices are left as they were. A late or background Stop also
        closes the late turn silently and stops watching the background shells, so nothing
        still open wakes the chat afterwards. Returns the partial result of the stopped late
        turn when it had text, for the transcript. With nothing running this is a no-op that
        sends no ``session/cancel``.
        """
        self._invalidate_idle_checkpoints()
        background = self._late_open or not self._prompt_active
        if not (self._prompt_active or self._late_open or self.background_shells_running):
            return None
        self._normalizer.cancel_monitors()
        partial: ResultEvent | None = None
        children: list[str] = []
        if background:
            # The host stops the late reader. Final adapter notifications from
            # this cancelled turn must not open another turn with no reader.
            self._background_stopped = True
            # Subagents still working are this Stop's too: each child session is cancelled
            # below, since cancelling the root session interrupts only its own turn.
            children = self._normalizer.working_child_sessions
            # Their cards settle in the journal before the stopped turn's partial result.
            self._stop_children(stopped=True)
            partial = self._end_late(stopped=True)
            self._drop_background_shells()
            self._discard_late_queue()
        # The permission response is written by the connection task after the
        # handler returns. ACP requires that cancelled outcome to be on the
        # wire before session/cancel, so wait until those writes have flushed.
        answered = self._broker.cancel_all()
        if answered:
            await self._connection.wait_until_responses_flushed(answered)
        await self._connection.conn.cancel(self.session_id)
        for child in children:
            try:
                await self._connection.conn.cancel(child)
            except Exception as exc:  # noqa: BLE001 — the adapter's error text is never logged
                logger.warning("%s could not cancel a subagent session (%s).", self.spec.id, type(exc).__name__)
        return partial

    def _discard_late_queue(self) -> None:
        """Drop the late events queued but not yet drained: a stopped turn's chunks and shell ends never replay."""
        while True:
            try:
                self._late_queue.get_nowait()
            except asyncio.QueueEmpty:
                self._idle_checkpoint_pending = None
                return

    def late_events(self) -> AsyncGenerator[StreamEvent, None]:
        return self._late_events()

    async def _late_events(self) -> AsyncGenerator[StreamEvent, None]:
        while True:
            event = await self._late_queue.get()
            if event is None:
                return
            if isinstance(event, _IdleCheckpoint):
                if event.generation != self._idle_generation or not self._idle_checkpoint_enabled:
                    continue
                self._idle_checkpoint_pending = None
                if not self._late_queue.empty():
                    self._queue_idle_checkpoint()
                elif not (self._prompt_active or self.own_late_turn_open):
                    self._late_followups_pending = False
                    hook = self._idle_checkpoint_hook
                    if hook is not None:
                        try:
                            hook()
                        except Exception:
                            logger.exception("ACP idle checkpoint hook failed")
                else:
                    self._queue_idle_checkpoint()
                continue
            if isinstance(event, ShellFinishedEvent):
                # Dequeued: the drain hands it to the host, which owns the notice from here on.
                self._ended_shells.pop(event.tool_use_id, None)
            yield event

    @property
    def turn_running(self) -> bool:
        return self._prompt_active

    @property
    def quiet_turn(self) -> QuietTurn | None:
        """How long the running prompt has been silent; None when no prompt runs."""
        if not self._prompt_active:
            return None
        return QuietTurn(
            seconds=time.monotonic() - self._last_update_at,
            step_open=bool(self._open_calls or self.running_agents),
        )

    @property
    def late_turn_open(self) -> bool:
        return self._late_open

    @property
    def monitor_open(self) -> bool:
        return self._normalizer.monitor_open

    @property
    def own_late_turn_open(self) -> bool:
        """A late turn with the agent's own work in it (not only background progress)."""
        return self._late_open and self._late_own

    @property
    def running_shells(self) -> int:
        """How many background shells this session tracks as running now (end notices in flight excluded)."""
        return self._shells.count

    @property
    def running_agents(self) -> int:
        return self._normalizer.running_agents + len(self._workflow_children)

    def owns_child_session(self, session_id: str) -> bool:
        """Whether ``session_id`` is a subagents-RFD child session of this session."""
        return self._normalizer.owns_child_session(session_id)

    def on_agent_exit(self) -> None:
        """The connection's exit watcher publishes zero; stop accepting child notifications."""
        self._invalidate_idle_checkpoints(closed=True)
        self._stop_children()
        self._agents_reported = 0

    def finish_late_reader(self) -> None:
        # End the reader *after* answers already on its queue. Its finally
        # releases the park if no newer result superseded it.
        event = self._end_late(interrupted=self.own_late_turn_open)
        if event is not None:
            self._late_queue.put_nowait(event)
        self._late_queue.put_nowait(None)

    def _stop_children(self, *, stopped: bool = False) -> None:
        """Stop tracking running children; journal the results that settle their cards."""
        for call, task in self._workflows.items():
            task.cancel()
            if stopped:
                # A stop between waves also fences children not yet visible on disk.
                self._journal.event({"type": "workflow_stopped", "tool_use_id": call})
            for result in self._interrupt_workflow(call):
                self._journal_event(result)
        self._workflows.clear()
        for event in self._normalizer.stop_children():
            self._journal_event(event)

    def _report_shells(self) -> None:
        """Tell the host when a running background-work count changes. Never raises."""
        count = self._shells.count
        agents = self.running_agents
        if count == self._shells_reported and agents == self._agents_reported:
            return
        self._shells_reported = count
        self._agents_reported = agents
        hook = self.shells_hook
        if hook is None:
            return
        try:
            hook()
        except Exception:
            logger.exception("Running-shell count notification failed")

    @property
    def workflow_open(self) -> bool:
        """Own the provider through discovery and between waves, without holding the next prompt."""
        return bool(self._workflows)

    @property
    def result_work_pending(self) -> bool:
        """Count children through delivery of their completion, including between workflow waves."""
        if self._idle_checkpoint_closed:
            return False
        return bool(
            self.running_agents or self.workflow_open or self.own_late_turn_open or self._normalizer.monitor_open
            or any(event.subagent for event in self._ended_shells.values())
            # Managed chats release queued native replies at their ordered idle checkpoint.
            or (self._idle_checkpoint_hook is not None and self._late_followups_pending)
        )

    @property
    def background_shells_running(self) -> bool:
        """True while background work runs, or its end notice is still on its way."""
        return bool(
            self.workflow_open or self.running_agents or self._normalizer.monitor_open or self._shells.tracking
            or self._deferred_ends or self._end_tasks
        )

    @property
    def late_followups_pending(self) -> bool:
        """A late turn, or late events not yet handed across the ordered idle checkpoint.

        Background shells and subagents still running are not counted: they
        never hold the next prompt.
        """
        return self.own_late_turn_open or self._late_followups_pending

    def _drop_background_shells(self) -> None:
        """Stop watching every background shell: no end notice follows, and launch commands still awaiting an ack go too."""
        if self._shell_task is not None:
            self._shell_task.cancel()
            self._shell_task = None
        for task in list(self._end_tasks):
            task.cancel()
        self._deferred_ends = []
        self._ended_shells.clear()
        self._shells.clear()
        self._shell_commands.clear()
        self._stop_children()
        self._report_shells()

    async def close(self) -> None:
        """``session/close`` when the agent advertises it, then nothing else."""
        self._invalidate_idle_checkpoints(closed=True)
        self._close_late()
        self._drop_background_shells()
        if self._cap_object("sessionCapabilities", "close") and self.session_id:
            await self._connection.conn.close_session(session_id=self.session_id)

    async def discard(self) -> None:
        """Remove a throwaway session the agent keeps (a probe or a one-shot), best effort.

        ``session/delete`` when the agent advertises it, so the session does not stay in the
        user's own CLI history; otherwise ``session/close``. A failure is logged with its
        exception type only, and never raised: the caller's result does not depend on it.
        """
        self._invalidate_idle_checkpoints(closed=True)
        self._close_late()
        self._ended_shells.clear()
        if not self.session_id:
            return
        try:
            if self._cap_object("sessionCapabilities", "delete"):
                await self._connection.conn.delete_session(session_id=self.session_id)
            else:
                await self.close()
        except Exception as exc:  # noqa: BLE001 — the adapter's error text is never logged
            logger.warning("%s could not remove a throwaway session (%s).", self.spec.id, type(exc).__name__)
