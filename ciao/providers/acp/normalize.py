"""Pure translation of ACP ``session/update`` frames into Ciaobot stream events (#3137).

No I/O and no SDK connection objects: inputs are the plain dicts the SDK gives
``model_dump(by_alias=True)``. The session owner feeds every update of a turn into
one :class:`UpdateNormalizer` and closes the turn with :func:`result_event`.
"""

from __future__ import annotations

import json
import logging
import re
import time
import unicodedata
import uuid
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, Protocol
from urllib.parse import quote

from ciao.models import (
    AssistantTextDelta,
    ChildRoundEvent,
    ModelChangedEvent,
    ResultEvent,
    SessionTitleEvent,
    StreamEvent,
    SystemStatusEvent,
    ThinkingEvent,
    ToolUseEvent,
    tool_call_facts,
    tool_work_dirs,
)
from ciao.tool_summary import summarize_claude_tool_input

logger = logging.getLogger(__name__)

_SNAKE_KEY = re.compile(r"^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$")
# Values under these keys are agent-defined payloads (tool arguments, vendor
# metadata): their keys are data, so they pass through untouched.
_OPAQUE_KEYS = frozenset({"rawInput", "rawOutput", "_meta"})
_COMMAND_SUMMARY_CHARS = 200
# A tool summary, a subagent description and a child title are shown on one line: bounded.
_SUMMARY_CHARS = 200
_SUBAGENT_TYPE_CHARS = 64
_FILE_KINDS = frozenset({"edit", "delete", "move"})
# A child session id names a node in the transcript: bounded, and free of control characters.
_CHILD_ID_CHARS = 128
_CHILD_LIMIT = 256
_CHILD_END = {"completed": False, "failed": True, "interrupted": True}
# Child usage, model, mode and compaction updates must never change the root chat's state.
_CHILD_UPDATES = frozenset({"agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"})
_LOG_KIND = re.compile(r"[a-z_]{1,40}")
# A subagents-RFD child's work states: these two mean it works now; ``idle`` and ``unknown`` end it.
_RFD_WORKING = frozenset({"running", "requires_action"})
# How an RFD child's ``idle`` stop reason ends its round. Any other reason is a failure, and an
# idle without one (the SDK did not say how the task ended) or ``unknown`` (no longer observable)
# is an interruption: never a success, and never left running.
_RFD_END = {"end_turn": "completed", "cancelled": "interrupted"}
# Claude's subagent tool (`Task` before it was renamed to `Agent`) and OpenCode's `subagent`.
_AGENT_TOOLS = frozenset({"Agent", "Task"})
# A shell call's output kept for the journal: the last lines, bounded, control characters stripped.
# Only this tail is kept; the full output is never stored, and the output file is never read.
_SHELL_TAIL_LINES = 40
_SHELL_TAIL_CHARS = 4096
_SHELL_SCAN_CHARS = 65536
_ANSI = re.compile(
    r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\^_]|\x1b\][^\n]*"
)
# A launch acknowledgement names the shell (OpenCode: "shell ID: sh_…", Claude: "with ID: …"),
# its pid and the file its output streams to. Each is matched strictly; nothing else is taken.
_SHELL_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
_SHELL_ID_TEXT = re.compile(r"(?:shell ID|with ID): ([A-Za-z0-9_-]{1,64})")
# The pid comes from structured provider metadata only, never from text the command printed
# (a command may echo "PID: 1234"). The output path comes from structured metadata, or from the
# launch acknowledgement when it names the file of the shell id the provider gave as structured
# data (Claude's ``backgroundTaskId``, OpenCode's ``shellID``); neither adapter sends the path any
# other way. No ``..`` or ``.`` segment may appear: the path must be the one the shell wrote to.
_SHELL_OUTPUT_PATH = re.compile(
    r"/(?:(?!\.{1,2}/)[^/\s]+/)*(?:shell/[0-9a-f]{1,64}/sh_[A-Za-z0-9_-]{1,64}\.out|tasks/[A-Za-z0-9_-]{1,64}\.output)"
)
_SHELL_PATH_CHARS = 512


def bounded_text(value: object, limit: int = _SUMMARY_CHARS) -> str:
    """``value`` when it is a string, without Unicode control characters, cut to ``limit``; else ``""``."""
    if not isinstance(value, str):
        return ""
    kept = "".join(ch for ch in value if not unicodedata.category(ch).startswith("C"))
    return kept[:limit]


def child_tool_id(child_id: object) -> str | None:
    """``child:<id>`` for a usable child session id, or None when the id is unusable.

    Unusable: not a string, empty, longer than ``_CHILD_ID_CHARS``, or holding a Unicode
    control character. The id is adapter-controlled, so it is checked before any use.
    """
    if not isinstance(child_id, str) or not child_id or len(child_id) > _CHILD_ID_CHARS:
        return None
    if any(unicodedata.category(ch).startswith("C") for ch in child_id):
        return None
    return f"child:{child_id}"


def loggable_kind(kind: object) -> str:
    """A session/update kind name safe to log: the snake_case name, else a fixed placeholder."""
    if isinstance(kind, str) and _LOG_KIND.fullmatch(kind):
        return kind
    return "<invalid>"

_OUTPUT_LIMIT_TEXT = "The model hit its output limit before finishing."
_TOO_MANY_STEPS_TEXT = "The agent stopped after too many steps in one turn."
_REFUSAL_TEXT = "The model declined to continue this request."


class _ModelSpec(Protocol):
    """The slice of ``AgentSpec`` the normalizer reads."""

    @property
    def model_config_id(self) -> str: ...


def _camel(key: str) -> str:
    head, *rest = key.split("_")
    return head + "".join(part[:1].upper() + part[1:] for part in rest)


def canonical(update: Mapping[str, Any]) -> dict[str, Any]:
    """camelCase keys win over snake_case duplicates, recursively; snake-only keys are camel-cased.

    Opaque payloads (``rawInput``, ``rawOutput``, ``_meta``) keep their keys.
    """
    return {k: v for k, v in _canonical_items(update)}


def _canonical_items(node: Mapping[str, Any]) -> list[tuple[str, Any]]:
    out: list[tuple[str, Any]] = []
    for key, value in node.items():
        name = _camel(key) if _SNAKE_KEY.match(key) else key
        if name != key and name in node:
            continue  # the camelCase twin wins
        out.append((name, value if name in _OPAQUE_KEYS else _canonical_value(value)))
    return out


def _canonical_value(value: Any) -> Any:
    if isinstance(value, Mapping):
        return canonical(value)
    if isinstance(value, list):
        return [_canonical_value(item) for item in value]
    return value


_SILENT = "[silent]"


@dataclass(slots=True)
class TurnText:
    """Top-level text of one turn.

    ``result`` is all of it; ``final_text`` the last segment delimited by
    a top-level tool call or a new message id. Subagent text is excluded.
    """

    _segments: list[str] = field(default_factory=lambda: [""])
    _split: bool = False
    _seen_tools: set[str] = field(default_factory=set)
    _message_id: str | None = None

    _prefix: str = ""
    silent: bool = False

    def _split_segment(self) -> list[AssistantTextDelta]:
        pending = self.finish()
        self.silent = False
        self._split = True
        self._segments.append("")
        self._message_id = None
        return pending

    def feed(self, event: StreamEvent) -> list[StreamEvent]:
        """Return only displayable events, holding a possible prefix until its boundary."""
        if isinstance(event, (AssistantTextDelta, ToolUseEvent)) and event.parent_tool_use_id is not None:
            return [event]
        pending: list[StreamEvent] = []
        if isinstance(event, AssistantTextDelta):
            chunk = event.text
            if event.message_id and chunk:
                if self._message_id and self._message_id != event.message_id:
                    pending.extend(self._split_segment())
                self._message_id = event.message_id
            if not self._segments[-1]:
                if self.silent:
                    chunk = chunk.lstrip()
                else:
                    chunk = self._prefix + chunk
                    candidate = chunk.lstrip()
                    if _SILENT.startswith(candidate):
                        self._prefix = chunk
                        return pending
                    self._prefix = ""
                    if candidate.startswith(_SILENT) and candidate[len(_SILENT)].isspace():
                        self.silent = True
                        chunk = candidate[len(_SILENT):].lstrip()
            if not chunk:
                return pending
            self._segments[-1] += chunk
            event.text = chunk
        elif isinstance(event, ToolUseEvent) and event.type == "tool_use":
            # A refresh re-announces a call already seen: it does not split the text.
            if event.tool_use_id is not None:
                if event.tool_use_id in self._seen_tools:
                    return [event]
                self._seen_tools.add(event.tool_use_id)
            pending.extend(self._split_segment())
        pending.append(event)
        return pending

    def finish(self) -> list[AssistantTextDelta]:
        """An exact marker at segment end is silent; shorter prefixes are literal."""
        prefix, self._prefix = self._prefix, ""
        if prefix.lstrip() == _SILENT:
            self.silent = True
        elif prefix:
            self._segments[-1] += prefix
            return [AssistantTextDelta(type="text", text=prefix)]
        return []

    @property
    def result(self) -> str:
        # A tool call between two text segments is a paragraph break: without one the
        # reply reads "...shells.hello". Back-to-back chunks (no call between) join unchanged.
        out = ""
        for segment in self._segments:
            if out and segment and not out.endswith("\n") and not segment.startswith("\n"):
                # Trim only at an inserted break: "Looking at the file. " + break reads as trailing spaces.
                head, tail = out.rstrip(" \t"), segment.lstrip(" \t")
                if head and tail:
                    out = head + "\n\n" + tail
                    continue
            out += segment
        return out

    @property
    def final_text(self) -> str | None:
        return self._segments[-1] if self._split else None


@dataclass(slots=True)
class FinishedChild:
    notice_id: str
    description: str
    started_at: float
    # A subagents-RFD child: the agent reports its end to the main agent itself, in the turn.
    reports_in_turn: bool = False


@dataclass(slots=True)
class _ChildCall:
    description: str
    parent: str | None


@dataclass(slots=True)
class _ChildRound:
    child_id: str
    owner: str
    parent_anchor: str | None
    node_id: str
    title: str
    started_at: float
    round_id: str = field(default_factory=lambda: uuid.uuid4().hex)
    calls: dict[str, _ChildCall] = field(default_factory=dict)
    orphan_node: bool = False
    status: str = ""
    role: str = ""  # a subagents-RFD child's agent type, for its card's summary
    # A subagents-RFD child idle at the end of its turn while its own background shells run: its
    # work goes on (the agent resumes it when they end), so the round stays open until they end.
    waiting_on_shells: bool = False

    @property
    def anchor(self) -> str:
        return next(iter(self.calls), self.node_id)


@dataclass(slots=True)
class _KnownChild:
    """A child session the subagents RFD announced: its parent session and its labels."""

    owner: str
    title: str
    role: str


@dataclass(slots=True)
class _Call:
    name: str  # the ToolCall ``name`` field, else its title, else its kind
    kind: str
    raw_input: Any
    locations: list[dict[str, Any]]
    parent: str | None
    claude_tool: str  # ``_meta.claudeCode.toolName``, "" when the adapter sends none
    named: bool  # ``name`` came from the ToolCall ``name`` field, so a title does not replace it
    owner: str
    observed_at: float = field(default_factory=time.monotonic)
    child: _ChildRound | None = None
    acknowledged_child: str | None = None
    rendered: tuple[str, str, bool] | None = None  # (tool_name, tool_input, shell_background) last announced
    # A shell call's facts from its frames before the result: Claude's `toolResponse` output and
    # background task id, and an exit code a `terminal_exit` meta carries.
    shell_output: str = ""
    shell_task: str = ""
    exit_code: int | None = None


def _claude_tool(update: Mapping[str, Any]) -> str:
    meta = update.get("_meta")
    claude = meta.get("claudeCode") if isinstance(meta, Mapping) else None
    tool = claude.get("toolName") if isinstance(claude, Mapping) else None
    return tool if isinstance(tool, str) else ""


def _display_name(call: _Call) -> str:
    """The canonical tool name a call is shown under: ``Agent`` and ``Skill`` for the subagent and skill tools."""
    if call.claude_tool == "Workflow":
        return "Workflow"
    if call.name == "subagent" or (call.kind == "think" and call.claude_tool in _AGENT_TOOLS):
        return "Agent"
    if call.name == "skill" or call.claude_tool == "Skill":
        return "Skill"
    return call.name


_CODEX_MCP_TITLE = re.compile(r"Tool: ([A-Za-z0-9_-]{1,64}/[A-Za-z0-9_-]{1,64})")


def _telemetry_name(call: _Call) -> str:
    """The tool's own name, never its title: a title can quote a command, a path or other arguments.

    An unnamed call falls back to its kind, unless its title is a bare
    ``server_tool`` identifier or Codex's ``Tool: server/tool``, which name an MCP call.
    """
    shown = _display_name(call)
    if shown != call.name:
        return shown
    if call.claude_tool:
        return call.claude_tool
    if call.named or (call.kind != "execute" and "_" in call.name and call.name.isidentifier()):
        return call.name
    codex = _CODEX_MCP_TITLE.fullmatch(call.name)
    return codex[1] if codex else call.kind or "tool"


def _agent_summary(raw: Any) -> str:
    """``[type] description`` as the live Agent summary formats it. The prompt is never kept."""
    if not isinstance(raw, Mapping):
        return ""
    description = bounded_text(raw.get("description"))
    subtype = bounded_text(raw.get("subagent_type") or raw.get("agent"), _SUBAGENT_TYPE_CHARS)
    return bounded_text(summarize_claude_tool_input("Agent", {"description": description, "subagent_type": subtype}))


class UpdateNormalizer:
    """Stateful per-session translator: one instance carries tool-call facts across updates."""

    def __init__(self, spec: _ModelSpec, session_id: str) -> None:
        self._model_config_id = spec.model_config_id
        self._tool_update = getattr(spec, "tool_update", None)
        self.session_id = session_id
        self.usage: dict[str, str] = {}
        self.current_values: dict[str, str] = {}
        self.compacted = False
        self._calls: dict[str, _Call] = {}
        self._unknown_logged: set[str] = set()
        # OpenCode activity lives here, per ACP session and independent of the transcript.
        # Tool calls are presentation aliases; never use them to start or settle a round.
        self._children: dict[str, _ChildRound] = {}
        self._closed_children: dict[str, _ChildRound] = {}
        self._pending_agents: dict[str, _Call] = {}
        self._acknowledged_agents: dict[str, None] = {}
        self._finished_children: list[FinishedChild] = []
        self._child_lifecycle: list[ChildRoundEvent] = []
        self._child_sequence = 0
        self._children_stopped = False
        self._children_limit_logged = False
        self._dropped_child_kinds: set[str] = set()
        # Background shells acknowledged but not yet ended, in launch order (see `_remember_acked_shell`).
        self._acked_shells: dict[str, None] = {}
        # Child sessions the subagents RFD announced under this root, by session id (bounded).
        self._known_children: dict[str, _KnownChild] = {}
        # The background shells each RFD child launched that have not ended, by child session id.
        self._child_shells: dict[str, dict[str, None]] = {}

    def parent_of(self, update: Mapping[str, Any]) -> str | None:
        meta = update.get("_meta")
        if not isinstance(meta, Mapping):
            return None
        claude = meta.get("claudeCode")
        if isinstance(claude, Mapping):
            parent = claude.get("parentToolUseId")
            if isinstance(parent, str) and parent:
                return parent
        child = meta.get("opencode/child-session")
        if isinstance(child, Mapping):
            # opencode tags a child's frames with the child session itself
            # (`{id, parentID, depth, title}`). Its anchor is the subagent call that started it.
            return self.session_anchor(child.get("id"))
        return None

    def session_anchor(self, session_id: object) -> str | None:
        """The tool id a child session's events nest under: its subagent call, else its own ``child:`` node."""
        if isinstance(session_id, str):
            child = self._children.get(session_id) or self._closed_child(session_id)
            if child is not None:
                return child.anchor
        return child_tool_id(session_id)

    @property
    def running_agents(self) -> int:
        return len(self._children)

    @property
    def monitor_open(self) -> bool:
        """A live Monitor call can report updates before its terminal result."""
        return any((call.claude_tool or call.name) == "Monitor" for call in self._calls.values())

    def cancel_monitors(self) -> None:
        """A cancelled Monitor may never send a terminal tool update."""
        for call_id, call in list(self._calls.items()):
            if (call.claude_tool or call.name) == "Monitor":
                del self._calls[call_id]

    def take_finished_children(self) -> list[FinishedChild]:
        finished, self._finished_children = self._finished_children, []
        return finished

    def take_child_lifecycle(self) -> list[ChildRoundEvent]:
        events, self._child_lifecycle = self._child_lifecycle, []
        return events

    def stop_children(self) -> list[StreamEvent]:
        """Stop tracking every running child: each is interrupted, with no end notice.

        Returns the results that settle the cards those children showed, for the journal, so a
        reloaded trace does not show them running.
        """
        self._children_stopped = True
        settled: list[StreamEvent] = []
        for child in self._children.values():
            child.status = "interrupted"
            self._remember_closed_child(child)
            settled.extend(self._child_result(child, call_id) for call_id in child.calls)
            if child.orphan_node:
                settled.append(self._child_result(child, child.node_id))
        self._children.clear()
        self._child_shells.clear()
        self._pending_agents.clear()
        for call_id, call in list(self._calls.items()):
            if call.name == "subagent":
                self._calls.pop(call_id)
        self._finished_children.clear()
        self._child_lifecycle.clear()
        self._children_limit_logged = False
        return settled

    def resume_children(self) -> None:
        self._children_stopped = False

    @property
    def children_stopped(self) -> bool:
        return self._children_stopped

    def _closed_child(self, child_id: str) -> _ChildRound | None:
        return next((child for child in reversed(self._closed_children.values()) if child.child_id == child_id), None)

    def feed_child(self, payload: Mapping[str, Any]) -> list[StreamEvent]:
        """Project an OpenCode child notification and update the native round independently."""
        root = payload.get("rootSessionId")
        child_id = payload.get("childSessionId")
        owner = payload.get("parentSessionId")
        node_id = child_tool_id(child_id)
        if (self._children_stopped or root != self.session_id
                or not isinstance(child_id, str) or node_id is None
                or not isinstance(owner, str) or child_tool_id(owner) is None
                or child_id == root or owner == child_id):
            return []

        kind = payload.get("type")
        status = payload.get("status") if kind == "status" else ""
        body = payload.get("update")
        if kind == "update" and isinstance(body, Mapping):
            body_kind = body.get("sessionUpdate", body.get("session_update"))
            if not isinstance(body_kind, str) or body_kind not in _CHILD_UPDATES:
                label = loggable_kind(body_kind)
                if label not in self._dropped_child_kinds:
                    self._dropped_child_kinds.add(label)
                    logger.debug("dropped child session update kind %s", label)
                return []
        elif kind != "status" or not isinstance(status, str) or status not in ("created", "running", *_CHILD_END):
            return []

        child = self._children.get(child_id)
        previous = self._closed_child(child_id) if child is None else None
        known = child or previous
        if known is not None and known.owner != owner:
            return []
        # A reused session emits `running`, not `created`: in OpenCode 2.3.2
        # translate.ts maps execution.started to running and retains the child at execution end.
        if previous is not None and status != "running":
            return []
        terminal = status in _CHILD_END
        events: list[StreamEvent] = []
        if child is None:
            if not terminal and len(self._children) >= _CHILD_LIMIT:
                if not self._children_limit_logged:
                    self._children_limit_logged = True
                    logger.debug("OpenCode child sessions over %d live at once are not shown", _CHILD_LIMIT)
                return []
            self._child_sequence += 1
            # A `running` without a `created` can reuse even an old session whose
            # terminal round aged out of the correlation cache.
            if status == "running":
                node_id = f"child-round:{self._child_sequence}:{child_id}"
            title = bounded_text(payload.get("title"))
            parent_anchor = self.session_anchor(owner) if owner != root else None
            child = _ChildRound(child_id, owner, parent_anchor, node_id, title, time.monotonic())
            self._attach_waiting_calls(child, match_title=previous is None)
            if not child.calls:
                child.orphan_node = True
                events.append(ToolUseEvent(
                    type="tool_use", tool_name="Subagent", tool_input=title, tool_use_id=node_id,
                    parent_tool_use_id=parent_anchor, background=not terminal,
                ))
            if not terminal:
                self._children[child_id] = child
                self._child_lifecycle.append(ChildRoundEvent("child_round", child.round_id, "started"))

        if terminal:
            assert isinstance(status, str)
            return events + self._finish_child(child, status)
        if kind == "update" and isinstance(body, Mapping):
            events.extend(self.feed(body, owner=child_id))
        return events

    def owns_child_session(self, session_id: object) -> bool:
        """Whether ``session_id`` is a child session the subagents RFD announced under this root."""
        return isinstance(session_id, str) and session_id in self._known_children

    @property
    def working_child_sessions(self) -> list[str]:
        """The subagents-RFD child sessions that work now, for a Stop to cancel."""
        return [child_id for child_id in self._children if child_id in self._known_children]

    def feed_subagent(self, payload: Mapping[str, Any]) -> list[StreamEvent]:
        """One subagents-RFD ``session/update`` the SDK does not type, with its whole params.

        ``subagent_update`` announces a child session and reports its work state on its parent:
        a working state starts a round, ``idle`` or ``unknown`` ends it. ``session_message`` from
        a parent names the call that delegated the child's current run, which becomes the id of
        the round's Agent card. Each round is one Agent card, settled by the round's end; a
        resumed child (SendMessage) runs a new round under a new card. Message text is never kept.
        """
        update = payload.get("update")
        parent = payload.get("sessionId")
        if self._children_stopped or not isinstance(update, Mapping) or not isinstance(parent, str):
            return []
        if parent != self.session_id and parent not in self._known_children:
            return []
        kind = update.get("sessionUpdate")
        if kind == "subagent_update":
            return self._subagent_update(parent, update)
        if kind == "session_message":
            return self._session_message(parent, update)
        return []

    def feed_child_session(self, session_id: str, update: Mapping[str, Any]) -> list[StreamEvent]:
        """A ``session/update`` of a subagents-RFD child session, nested under its round's card.

        Only message, thought and tool-call updates pass: a child's model, mode, usage or command
        updates must never change the root chat's state.
        """
        if self._children_stopped or session_id not in self._known_children:
            return []
        kind = update.get("sessionUpdate", update.get("session_update"))
        if not isinstance(kind, str) or kind not in _CHILD_UPDATES:
            label = loggable_kind(kind)
            if label not in self._dropped_child_kinds:
                self._dropped_child_kinds.add(label)
                logger.debug("dropped child session update kind %s", label)
            return []
        child = self._children.get(session_id)
        events = self._show_round(child) if child is not None else []
        return events + self.feed(update, owner=session_id)

    def _subagent_update(self, parent: str, update: Mapping[str, Any]) -> list[StreamEvent]:
        child_id = update.get("sessionId")
        if (not isinstance(child_id, str) or child_tool_id(child_id) is None
                or child_id in (self.session_id, parent)):
            return []
        known = self._known_children.get(child_id)
        if known is not None and known.owner != parent:
            return []
        title = bounded_text(update.get("title")) or (known.title if known else "")
        role = bounded_text(update.get("description"), _SUBAGENT_TYPE_CHARS) or (known.role if known else "")
        if known is None:
            self._known_children[child_id] = _KnownChild(parent, title, role)
            while len(self._known_children) > _CHILD_LIMIT:
                oldest = next(child for child in self._known_children if child not in self._children)
                del self._known_children[oldest]
        else:
            known.title, known.role = title, role
        state = update.get("state")
        work = state.get("state") if isinstance(state, Mapping) else None
        child = self._children.get(child_id)
        if work in _RFD_WORKING:
            if child is not None:
                child.waiting_on_shells = False
                return []
            if len(self._children) >= _CHILD_LIMIT:
                if not self._children_limit_logged:
                    self._children_limit_logged = True
                    logger.debug("subagent sessions over %d live at once are not shown", _CHILD_LIMIT)
                return []
            self._child_sequence += 1
            # A child's first round is its own node; a resumed child gets a node per round.
            node_id = (f"child-round:{self._child_sequence}:{child_id}"
                       if known is not None else f"child:{child_id}")
            parent_anchor = self.session_anchor(parent) if parent != self.session_id else None
            child = _ChildRound(child_id, parent, parent_anchor, node_id, title, time.monotonic(), role=role)
            self._children[child_id] = child
            self._child_lifecycle.append(ChildRoundEvent("child_round", child.round_id, "started"))
            return []
        if work in ("idle", "unknown") and child is not None:
            assert isinstance(state, Mapping)
            reason = state.get("stopReason") if work == "idle" else None
            status = _RFD_END.get(reason, "failed") if isinstance(reason, str) else "interrupted"
            if state.get("error") is not None:
                status = "failed"
            if status == "completed" and self._child_shells.get(child_id):
                # Its turn ended on a wait for its own background shells: the round ends with them.
                child.waiting_on_shells = True
                return self._show_round(child)
            return self._show_round(child) + self._finish_child(child, status)
        return []

    def _note_child_shell(self, call_id: str, owner: str) -> None:
        """Count a background shell an RFD child launched as that child's work until it ends."""
        if owner in self._known_children:
            self._child_shells.setdefault(owner, {})[call_id] = None

    def _end_child_shell(self, call_id: str) -> list[StreamEvent]:
        """A child's background shell ended: a round waiting on it ends with its last shell."""
        owner = next((child_id for child_id, shells in self._child_shells.items() if call_id in shells), None)
        if owner is None:
            return []
        shells = self._child_shells[owner]
        del shells[call_id]
        if shells:
            return []
        del self._child_shells[owner]
        child = self._children.get(owner)
        if child is None or not child.waiting_on_shells:
            return []
        return self._show_round(child) + self._finish_child(child, "completed")

    def _session_message(self, parent: str, update: Mapping[str, Any]) -> list[StreamEvent]:
        """The sender's copy of a delegation: its id is the call that started the child's run."""
        recipient = update.get("recipientSessionId")
        child = self._children.get(recipient) if isinstance(recipient, str) else None
        if update.get("senderSessionId") != parent or child is None or child.owner != parent:
            return []
        message = update.get("messageId")
        card = message if (
            child_tool_id(message) is not None and isinstance(message, str)
            and message not in self._closed_children and message not in self._calls
        ) else None
        return self._show_round(child, card)

    def _show_round(self, child: _ChildRound, card: str | None = None) -> list[StreamEvent]:
        """The Agent card of an RFD round, once: under ``card`` when its delegation is known."""
        if child.orphan_node or child.child_id not in self._known_children:
            return []
        if card is not None:
            child.node_id = card
        child.orphan_node = True
        return [ToolUseEvent(
            type="tool_use", tool_name="Agent",
            tool_input=_agent_summary({"description": child.title, "subagent_type": child.role}),
            tool_use_id=child.node_id, parent_tool_use_id=child.parent_anchor,
        )]

    def _finish_child(self, child: _ChildRound, status: str) -> list[StreamEvent]:
        child.status = status
        if self._children.pop(child.child_id, None) is not None:
            self._child_lifecycle.append(ChildRoundEvent("child_round", child.round_id, status))
            call = child.calls.get(child.anchor)
            description = call.description if call is not None else ""
            self._finished_children.append(FinishedChild(
                child.anchor, description or child.title, child.started_at,
                reports_in_turn=child.child_id in self._known_children,
            ))
        self._remember_closed_child(child)
        events: list[StreamEvent] = [self._child_result(child, call_id) for call_id in child.calls]
        if child.orphan_node:
            events.append(self._child_result(child, child.node_id))
        return events

    def _remember_closed_child(self, child: _ChildRound) -> None:
        self._closed_children[child.node_id] = child
        while len(self._closed_children) > _CHILD_LIMIT:
            del self._closed_children[next(iter(self._closed_children))]

    @staticmethod
    def _child_result(child: _ChildRound, call_id: str) -> ToolUseEvent:
        call = child.calls.get(call_id)
        return ToolUseEvent(
            type="tool_result", tool_use_id=call_id, subagent_status=child.status,
            is_error=_CHILD_END[child.status],
            parent_tool_use_id=call.parent if call is not None else child.parent_anchor,
        )

    def _attach_waiting_calls(self, child: _ChildRound, *, match_title: bool) -> None:
        title_matches: list[tuple[str, _Call]] = []
        for call_id, call in list(self._pending_agents.items()):
            if call.owner != child.owner:
                continue
            target = call.acknowledged_child or self._requested_child(call)
            if target == child.child_id:
                self._attach_call(child, call_id, call)
            elif not target and match_title and child.title and bounded_text(call.raw_input.get("description")) == child.title:
                title_matches.append((call_id, call))
        if not child.calls and len(title_matches) == 1:
            call_id, call = title_matches[0]
            self._attach_call(child, call_id, call)

    def _attach_call(self, child: _ChildRound, call_id: str, call: _Call) -> None:
        if call.child is not None and call.child is not child:
            call.child.calls.pop(call_id, None)
        call.child = child
        child.calls[call_id] = _ChildCall(_summary(call, call.raw_input, "Agent"), call.parent)
        self._pending_agents.pop(call_id, None)

    @staticmethod
    def _requested_child(call: _Call) -> str | None:
        value = call.raw_input.get("sessionID") if isinstance(call.raw_input, Mapping) else None
        return value if child_tool_id(value) is not None else None

    def _round_for_call(self, child_id: str, call: _Call) -> _ChildRound | None:
        if call.child is not None and call.child.child_id == child_id:
            return call.child
        # Input carrying sessionID can arrive after a fast round already ended.
        # Prefer the first round opened since this call began over a later active
        # round, and ignore earlier ended rounds when a follow-up has yet to start.
        for closed in self._closed_children.values():
            if closed.child_id == child_id and closed.owner == call.owner and closed.started_at >= call.observed_at:
                return closed
        child = self._children.get(child_id)
        return child if child is not None and child.owner == call.owner else None

    def _ack_child(self, child_id: str, call_id: str, call: _Call) -> list[StreamEvent]:
        self._acknowledged_agents[call_id] = None
        while len(self._acknowledged_agents) > _CHILD_LIMIT:
            del self._acknowledged_agents[next(iter(self._acknowledged_agents))]
        child = self._round_for_call(child_id, call)
        if child is None and self._requested_child(call) is None:
            # A fresh launch can acknowledge a terminal-first notification.
            child = self._closed_child(child_id)
        if child is not None and child.owner == call.owner:
            if child.status and call_id in child.calls:
                return []  # the terminal notification already settled this transcript call
            self._attach_call(child, call_id, call)
            if child.status:
                return [self._child_result(child, call_id)]
        else:
            call.acknowledged_child = child_id
            self._remember_subagent(call_id, call)
        return [ToolUseEvent(type="tool_result", tool_use_id=call_id, parent_tool_use_id=call.parent,
                             is_error=False, background=True)]

    def record_prompt_usage(self, usage: Mapping[str, Any] | None) -> None:
        """Keep the ``usage`` of a ``PromptResponse`` (token counts) as strings."""
        for key, value in (canonical(usage) if usage else {}).items():
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                self.usage[re.sub(r"(?<!^)(?=[A-Z])", "_", key).lower()] = str(value)

    def feed(self, update: Mapping[str, Any], *, owner: str | None = None) -> list[StreamEvent]:
        u = canonical(update)
        kind = u.get("sessionUpdate")
        parent = self.session_anchor(owner) if owner is not None else self.parent_of(u)
        if self._tool_update and kind in ("tool_call", "tool_call_update"):
            native_parent = self._tool_update(u)
            parent = parent or native_parent
        if kind == "agent_message_chunk":
            text = chunk_text(u)
            if text is None:
                return []
            message_id = u.get("messageId")
            return [AssistantTextDelta(
                type="text", text=text, parent_tool_use_id=parent,
                message_id=message_id if isinstance(message_id, str) else None,
            )]
        if kind == "agent_thought_chunk":
            text = chunk_text(u)
            if text is None:
                return []
            return [ThinkingEvent(type="thinking", text=text, parent_tool_use_id=parent)]
        if kind == "tool_call":
            return self._tool_call(u, owner=owner or self.session_id, parent=parent)
        if kind == "tool_call_update":
            return self._tool_call_update(u, parent=parent)
        if kind == "usage_update":
            self._usage_update(u)
            return []
        if kind == "config_option_update":
            return self._config_options(u)
        if kind == "current_mode_update":
            mode = u.get("currentModeId")
            if isinstance(mode, str):
                self.current_values["mode"] = mode
            return []
        if kind == "session_info_update":
            return self._session_info(u)
        if kind == "compaction_update":
            status = u.get("status")
            if status == "in_progress":
                return [SystemStatusEvent(type="system", status="Compacting context")]
            if status == "completed":
                self.compacted = True
                # The occupancy reported before the compaction no longer holds. Claude reports the
                # new one in the usage_update that follows; opencode reports none until its next turn.
                self.usage.pop("context_used", None)
                self.usage.pop("context_pct", None)
                return [SystemStatusEvent(type="system", status="Compacted context")]
            return []
        if kind in _SILENT_KINDS:
            return []
        label = loggable_kind(kind)
        if label not in self._unknown_logged:
            self._unknown_logged.add(label)
            logger.debug("ignoring unknown ACP update kind %s", label)
        return []

    def _tool_call(self, u: dict[str, Any], *, owner: str, parent: str | None) -> list[StreamEvent]:
        call_id = u.get("toolCallId")
        if not isinstance(call_id, str) or not call_id:
            return []
        if call_id in self._acknowledged_agents:
            return []
        kind = u.get("kind")
        named = _str_field(u, "name") is not None
        call = _Call(
            name=_wire_name(u),
            kind=kind if isinstance(kind, str) else "",
            raw_input=u.get("rawInput"),
            locations=_locations(u.get("locations")),
            parent=parent,
            claude_tool=_claude_tool(u),
            named=named,
            owner=owner,
        )
        self._calls[call_id] = call
        self._remember_subagent(call_id, call)
        return self._announce(call_id, call)

    def _tool_call_update(self, u: dict[str, Any], *, parent: str | None) -> list[StreamEvent]:
        call_id = u.get("toolCallId")
        if not isinstance(call_id, str) or not call_id:
            return []
        if call_id in self._acknowledged_agents:
            return []
        status = u.get("status")
        # A background shell's acknowledgement already ended its call. Its later `terminal_exit`
        # meta (Claude, with terminal output meta on) is the end of the process: a settle, with
        # the exit code when it has one and None when the adapter sends null.
        if call_id in self._acked_shells and call_id not in self._calls and _has_terminal_exit(u):
            self._acked_shells.pop(call_id, None)
            return [ToolUseEvent(
                type="tool_result",
                tool_use_id=call_id,
                parent_tool_use_id=parent,
                is_error=False,
                exit_code=_terminal_exit(u),
            ), *self._end_child_shell(call_id)]
        if status in ("completed", "failed"):
            known = self._calls.pop(call_id, None)
            if known is not None and known.kind == "execute":
                result = _shell_result(call_id, u, status, known, parent)
                if result.background:
                    self._note_child_shell(call_id, known.owner)
                    return [result, *self._remember_acked_shell(call_id)]
                return [result]
            self._pending_agents.pop(call_id, None)
            if status == "completed" and _is_launch_ack(u):
                child_id = _launched_session(u)
                if known is not None and known.name == "subagent" and child_id is not None:
                    if not self._children_stopped:
                        return self._ack_child(child_id, call_id, known)
            return [
                ToolUseEvent(
                    type="tool_result",
                    tool_use_id=call_id,
                    parent_tool_use_id=parent if parent is not None else (known.parent if known else None),
                    is_error=status == "failed",
                    schedule=saved_schedule(known, u) if status == "completed" and known is not None else None,
                    artifact=saved_artifact(known, u) if status == "completed" and known is not None else None,
                )
            ]
        call = self._calls.get(call_id)
        if call is None:
            return []
        name_field = _str_field(u, "name")
        title = _str_field(u, "title")
        if name_field is not None:
            call.name = name_field
            call.named = True
        elif title is not None and not call.named:
            call.name = title
        if u.get("rawInput") is not None:
            call.raw_input = u["rawInput"]
        if "locations" in u:
            call.locations = _locations(u["locations"])
        kind = u.get("kind")
        if isinstance(kind, str) and kind:
            call.kind = kind
        call.claude_tool = _claude_tool(u) or call.claude_tool
        if call.kind == "execute":
            _remember_shell_frame(call, u)
        self._remember_subagent(call_id, call)
        # The PWA reconciles a re-announced call by tool_use_id (projects.ts
        # `_pushToolLine`). A re-announce is sent only when the rendered name or input changed.
        return self._announce(call_id, call)

    def _remember_acked_shell(self, call_id: str) -> list[StreamEvent]:
        """Keep a background shell's call id until its process ends (bounded; the oldest goes first).

        A forgotten shell's end can no longer be read, so a child round waiting on it ends now.
        """
        self._acked_shells[call_id] = None
        events: list[StreamEvent] = []
        while len(self._acked_shells) > _ACKED_SHELL_LIMIT:
            oldest = next(iter(self._acked_shells))
            del self._acked_shells[oldest]
            events.extend(self._end_child_shell(oldest))
        return events

    def _remember_subagent(self, call_id: str, call: _Call) -> None:
        """Keep the launch facts until a child round claims the transcript call."""
        if self._children_stopped or call.name != "subagent" or not isinstance(call.raw_input, Mapping):
            return
        if call.child is not None:
            if call_id in call.child.calls:
                self._attach_call(call.child, call_id, call)
            return
        requested = call.acknowledged_child or self._requested_child(call)
        child = self._round_for_call(requested, call) if requested is not None else None
        if child is not None:
            if child.status:
                # Pin the round without adding an already-settled transcript
                # alias. The acknowledgement will emit that call's result.
                call.child = child
                self._pending_agents.pop(call_id, None)
            else:
                self._attach_call(child, call_id, call)
            return
        self._pending_agents[call_id] = call
        while len(self._pending_agents) > _CHILD_LIMIT:
            del self._pending_agents[next(iter(self._pending_agents))]

    def _announce(self, call_id: str, call: _Call) -> list[StreamEvent]:
        """One tool_use per rendered (name, input). Returns nothing when a re-announce renders the same."""
        event = self._tool_use(call_id, call)
        rendered = (event.tool_name, event.tool_input, event.shell_background)
        if rendered == call.rendered:
            return []
        call.rendered = rendered
        return [event]

    def _tool_use(self, call_id: str, call: _Call) -> ToolUseEvent:
        raw = call.raw_input
        name = _display_name(call)
        facts_name = call.claude_tool or ("Bash" if call.kind == "execute" else name)
        input_chars, control_surface = tool_call_facts(facts_name, raw)
        touches = (
            [{"file_path": loc["path"], "action": "edit"} for loc in call.locations]
            if call.kind in _FILE_KINDS and call.locations
            else None
        )
        return ToolUseEvent(
            type="tool_use",
            tool_name=name,
            telemetry_name=_telemetry_name(call),
            tool_input=_summary(call, raw, name),
            tool_use_id=call_id,
            parent_tool_use_id=call.parent,
            file_touches=touches,
            work_dirs=tool_work_dirs("Bash", raw) or None if call.kind == "execute" else None,
            input_chars=input_chars,
            control_surface=control_surface,
            shell=call.kind == "execute",
            shell_background=call.kind == "execute" and _shell_background(raw),
        )

    def _session_info(self, u: Mapping[str, Any]) -> list[StreamEvent]:
        # A null or blank title means the agent has none yet: nothing to apply.
        title = u.get("title")
        if not isinstance(title, str) or not title.strip():
            return []
        return [SessionTitleEvent(type="session_title", title=title.strip())]

    def _usage_update(self, u: Mapping[str, Any]) -> None:
        used, size = u.get("used"), u.get("size")
        if used is not None:
            self.usage["context_used"] = str(used)
        if size is not None:
            self.usage["context_size"] = str(size)
        pct = context_pct(self.usage.get("context_used"), self.usage.get("context_size"))
        if pct:
            self.usage["context_pct"] = pct
        else:
            self.usage.pop("context_pct", None)
        # ACP's ``cost.amount`` is the session's cumulative cost, not this turn's: ``cost_usd`` rides
        # each turn's usage as the running total so far (nothing sums it per turn).
        cost = u.get("cost")
        if isinstance(cost, Mapping) and cost.get("amount") is not None:
            self.usage["cost_usd"] = str(cost["amount"])

    def _config_options(self, u: Mapping[str, Any]) -> list[StreamEvent]:
        events: list[StreamEvent] = []
        options = u.get("configOptions")
        for option in options if isinstance(options, list) else []:
            if not isinstance(option, Mapping):
                continue
            option_id, value = option.get("id"), option.get("currentValue")
            if not isinstance(option_id, str) or value is None:
                continue
            value = str(value)
            previous = self.current_values.get(option_id)
            self.current_values[option_id] = value
            if option_id == self._model_config_id and value != previous:
                events.append(ModelChangedEvent(type="model_changed", model=value))
        return events


def context_pct(used: str | None, size: str | None) -> str:
    """The share of the context window in use, as the PWA reads it ("13.2%"), or "" when unknown.

    Both adapters report ``used`` and ``size`` of a ``usage_update`` in tokens (verified against
    claude-agent-acp 0.108.1 and opencode 2.4.2). A window of 0 or a non-number yields "".
    """
    try:
        used_tokens, window = float(used or ""), float(size or "")
    except ValueError:
        return ""
    if not (window > 0 and used_tokens >= 0):
        return ""
    return f"{used_tokens / window * 100:.1f}%"


_SILENT_KINDS = frozenset(
    {
        "plan",
        "available_commands_update",
        "notice",
        "user_message_chunk",
        "compaction_summary_chunk",
    }
)


def chunk_text(u: Mapping[str, Any]) -> str | None:
    """The text of a canonical message chunk, or None when its content is not a text block."""
    content = u.get("content")
    if isinstance(content, Mapping) and content.get("type") == "text":
        text = content.get("text")
        if isinstance(text, str):
            return text
    return None


def _locations(raw: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for item in raw if isinstance(raw, list) else []:
        if isinstance(item, Mapping) and isinstance(item.get("path"), str) and item["path"]:
            out.append(dict(item))
    return out


def _summary(call: _Call, raw: Any, name: str) -> str:
    """The one-line input shown for a call: its subagent or skill facts, else command, path or raw input.

    The tool name is never the fallback: a call with no input shows an empty summary.
    """
    if _artifact_tool(call):
        # A generic first-string summary could copy inline HTML or data into Activity.
        action = _managed_action(call, {})
        return action if action in ("list", "get", "create", "publish") else ""
    if name == "Agent":
        return _agent_summary(raw)
    if name == "Workflow":
        # The raw input is an executable script, not a user-facing description.
        return ""
    if name == "Skill":
        if isinstance(raw, Mapping):
            for key in ("name", "skill", "id", "skill_name"):
                skill = bounded_text(raw.get(key)).strip()
                if skill:
                    return skill
        return ""
    if call.kind == "execute":
        # A shell call is its command, one line of plain text; its working directory is not its summary.
        command = raw.get("command") if isinstance(raw, Mapping) else None
        return bounded_text(command, _COMMAND_SUMMARY_CHARS) if isinstance(command, str) else ""
    if isinstance(raw, Mapping):
        command = raw.get("command")
        if isinstance(command, str) and command:
            return command[:_COMMAND_SUMMARY_CHARS]
    if call.locations:
        return str(call.locations[0]["path"])
    if isinstance(raw, Mapping) and raw:
        return bounded_text(summarize_claude_tool_input(name, dict(raw)))
    return ""


def _str_field(u: Mapping[str, Any], key: str) -> str | None:
    value = u.get(key)
    return value if isinstance(value, str) and value else None


def _wire_name(u: Mapping[str, Any]) -> str:
    """The ToolCall ``name`` field when the schema sends one, else the title, else the kind, else ``tool``."""
    return _str_field(u, "name") or _str_field(u, "title") or _str_field(u, "kind") or "tool"


def _launch_metadata(u: Mapping[str, Any]) -> Mapping[str, Any] | None:
    raw = u.get("rawOutput")
    meta = raw.get("metadata") if isinstance(raw, Mapping) else None
    return meta if isinstance(meta, Mapping) else None


def _is_launch_ack(u: Mapping[str, Any]) -> bool:
    """opencode's result for a subagent sent in the background: ``metadata.status == "running"``."""
    meta = _launch_metadata(u)
    return meta is not None and meta.get("status") == "running"


def _launched_session(u: Mapping[str, Any]) -> str | None:
    """The child session id a launch acknowledgement names, when it is a usable id."""
    meta = _launch_metadata(u)
    session = meta.get("sessionID") if meta is not None else None
    return session if child_tool_id(session) is not None else None


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _shell_background(raw: Any) -> bool:
    """A shell call started in the background: OpenCode's ``background`` or Claude's ``run_in_background``."""
    return isinstance(raw, Mapping) and (raw.get("background") is True or raw.get("run_in_background") is True)


def _content_text(u: Mapping[str, Any]) -> str:
    """The text of a tool call's ``content`` blocks, one block per line."""
    content = u.get("content")
    parts: list[str] = []
    for block in content if isinstance(content, list) else []:
        inner = block.get("content") if isinstance(block, Mapping) else None
        if isinstance(inner, Mapping) and inner.get("type") == "text" and isinstance(inner.get("text"), str):
            parts.append(inner["text"])
    return "\n".join(parts)


# The managed ``schedule`` tool as each agent names it: Claude ``mcp__ciaobot__schedule``,
# OpenCode ``ciaobot_schedule``, Codex ``Tool: ciaobot/schedule``.
_SCHEDULE_TOOL = re.compile(r"(?:^|[\s:])(?:mcp__ciaobot__|ciaobot[_./])schedule$")
_SCHEDULE_TITLE_CHARS = 120
_ARTIFACT_TOOL = re.compile(r"(?:^|[\s:])(?:mcp__ciaobot__|ciaobot[_./])artifact$")


def _artifact_tool(call: _Call) -> bool:
    return any(_ARTIFACT_TOOL.search(name) for name in (call.claude_tool, call.name) if name)


def _managed_action(call: _Call, u: Mapping[str, Any]) -> str:
    raw = call.raw_input if isinstance(call.raw_input, Mapping) and call.raw_input else u.get("rawInput")
    if isinstance(raw, Mapping) and isinstance(raw.get("arguments"), Mapping):
        raw = raw["arguments"]  # Codex wraps arguments with its server and tool.
    action = raw.get("action") if isinstance(raw, Mapping) else None
    return action if isinstance(action, str) else ""


def saved_artifact(call: _Call, u: Mapping[str, Any]) -> dict[str, str] | None:
    if not _artifact_tool(call):
        return None
    action = _managed_action(call, u)
    if action not in ("create", "publish"):
        return None
    for text in _result_texts(u):
        try:
            result = json.loads(text)
        except (ValueError, RecursionError):
            continue
        data = result.get("data") if isinstance(result, dict) and result.get("ok") is True else None
        if not isinstance(data, dict):
            continue
        key = data.get("id")
        if not isinstance(key, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", key):
            continue
        if data.get("folder") != f"Artifacts/active/{key}" or not isinstance(data.get("title"), str):
            continue
        return {"id": key, "title": bounded_text(data["title"], 200).strip(),
                "action": "created" if action == "create" else "edited"}
    return None


def _result_texts(u: Mapping[str, Any]) -> list[str]:
    """Every text a completed call's frame carries: its ``content`` blocks and its ``rawOutput``."""
    texts = [_content_text(u)]
    raw = u.get("rawOutput")
    # Claude sends the MCP result's blocks; OpenCode an object with the text as ``output``.
    values = [raw.get("output"), raw.get("content")] if isinstance(raw, Mapping) else [raw]
    for value in values:
        if isinstance(value, str):
            texts.append(value)
        for block in value if isinstance(value, list) else []:
            if isinstance(block, Mapping) and block.get("type") == "text" and isinstance(block.get("text"), str):
                texts.append(block["text"])
    return [text for text in texts if text.strip()]


def saved_schedule(call: _Call, u: Mapping[str, Any]) -> dict[str, str] | None:
    """``{"id", "action", "title"}`` when a completed managed ``schedule`` call saved a schedule.

    Only a ``create`` or ``update`` whose result is ``{"ok": true, "data": {...}}`` naming the
    saved schedule and its ``/schedules/<id>`` link counts. A preview (no link), a draft (another
    tool), a refusal (``ok: false``) or an error text is None.
    """
    if not any(_SCHEDULE_TOOL.search(name) for name in (call.claude_tool, call.name) if name):
        return None
    # The completed frame may be the first to carry the full input.
    action = _managed_action(call, u)
    if action not in ("create", "update"):
        return None
    for text in _result_texts(u):
        try:
            result = json.loads(text)
        except ValueError:
            continue
        data = result.get("data") if isinstance(result, dict) and result.get("ok") is True else None
        schedule_id = data.get("schedule_id") if isinstance(data, dict) else None
        if not isinstance(schedule_id, str) or not schedule_id or not isinstance(data, dict):
            continue
        if data.get("href") != f"/schedules/{quote(schedule_id, safe='')}":
            continue
        return {
            "id": schedule_id,
            "action": action,
            "title": bounded_text(data.get("title"), _SCHEDULE_TITLE_CHARS).strip(),
        }
    return None


def _has_terminal_exit(u: Mapping[str, Any]) -> bool:
    """True when the frame carries a ``terminal_exit`` meta, whatever its exit code."""
    meta = u.get("_meta")
    return isinstance(meta, Mapping) and isinstance(meta.get("terminal_exit"), Mapping)


def _terminal_exit(u: Mapping[str, Any]) -> int | None:
    """The exit code a ``terminal_exit`` meta carries (Claude), None when it sends none or a null."""
    meta = u.get("_meta")
    ended = meta.get("terminal_exit") if isinstance(meta, Mapping) else None
    code = ended.get("exit_code") if isinstance(ended, Mapping) else None
    return code if _is_int(code) else None


# Background shells remembered for their terminal_exit: a session rarely has more than a few.
_ACKED_SHELL_LIMIT = 64


def _remember_shell_frame(call: _Call, u: Mapping[str, Any]) -> None:
    """Keep a shell call's Claude ``toolResponse`` output and task id, and any exit code, for its result."""
    meta = u.get("_meta")
    claude = meta.get("claudeCode") if isinstance(meta, Mapping) else None
    response = claude.get("toolResponse") if isinstance(claude, Mapping) else None
    if isinstance(response, Mapping):
        task = response.get("backgroundTaskId")
        if isinstance(task, str) and _SHELL_ID.fullmatch(task):
            call.shell_task = task
        output = "\n".join(
            text for text in (response.get("stdout"), response.get("stderr")) if isinstance(text, str) and text
        )
        if output:
            call.shell_output = output
    # With terminal output meta, the same text streams as `terminal_output_delta`; it is the
    # output only when no `toolResponse` gave any (a background acknowledgement is that text).
    delta = meta.get("terminal_output_delta") if isinstance(meta, Mapping) else None
    data = delta.get("data") if isinstance(delta, Mapping) else None
    if isinstance(data, str) and data and not call.shell_output:
        call.shell_output = data
    code = _terminal_exit(u)
    if code is not None:
        call.exit_code = code


def sanitize_output(text: str) -> str:
    """``text`` with ANSI and OSC sequences and every non-printing character removed.

    Kept: newlines and tabs. Removed: every Unicode category C character (C0 and C1 controls,
    bidi overrides, zero-width and format characters, tag characters), the line and paragraph
    separators, and an unterminated OSC sequence to the end of its line.
    """
    plain = _ANSI.sub("", text).replace("\r\n", "\n").replace("\r", "\n")
    return "".join(
        ch for ch in plain
        if ch in "\n\t" or (not unicodedata.category(ch).startswith("C") and ch not in _LINE_SEPARATORS)
    )


_LINE_SEPARATORS = frozenset("\u2028\u2029")


def shell_output_tail(text: str) -> str:
    """The last ``_SHELL_TAIL_LINES`` lines and ``_SHELL_TAIL_CHARS`` characters of a shell's output.

    ANSI sequences and control characters (tabs and newlines aside) are removed. Only the final
    ``_SHELL_SCAN_CHARS`` of ``text`` are read, so a huge output costs a bounded scan.
    """
    plain = sanitize_output(text[-_SHELL_SCAN_CHARS:])
    tail = "\n".join(plain.split("\n")[-_SHELL_TAIL_LINES:])
    return tail[-_SHELL_TAIL_CHARS:].strip("\n")


def _shell_id(meta: Mapping[str, Any], task: str, text: str) -> str:
    """The shell id a launch acknowledgement names: OpenCode metadata, Claude's task id, else the text."""
    for candidate in (meta.get("shellID"), task):
        if isinstance(candidate, str) and _SHELL_ID.fullmatch(candidate):
            return candidate
    match = _SHELL_ID_TEXT.search(text)
    return match.group(1) if match else ""


def _shell_pid(meta: Mapping[str, Any]) -> int | None:
    """The shell's pid from structured launch metadata (OpenCode ``metadata.pid``); never from text."""
    pid = meta.get("pid")
    if isinstance(pid, int) and not isinstance(pid, bool) and 0 < pid < 2**31:
        return pid
    return None


def _shell_output_path(meta: Mapping[str, Any]) -> str:
    """The output file from structured launch metadata, only when it lies where a shell writes its output.

    No provider metadata carries it today: :func:`_named_output_path` reads it from the launch
    acknowledgement instead, and holds that path to these same checks.
    """
    path = meta.get("outputPath")
    if not isinstance(path, str) or len(path) > _SHELL_PATH_CHARS or ".." in path.split("/"):
        return ""
    return path if _SHELL_OUTPUT_PATH.fullmatch(path) else ""


def _named_output_path(text: str, shell_id: str) -> str:
    """The output file the launch acknowledgement *text* names for the structured *shell_id*, else "".

    Claude says "Output is being written to: <dir>/tasks/<id>.output." and OpenCode "Output is
    streaming to: <dir>/shell/<hex>/<id>.out". A path counts only after ``": "``, ending in the
    file name of *shell_id* (an id the text itself supplied is not enough), and only when the
    text names exactly one such path. It is then held to the same checks as a structured path.
    """
    if not shell_id or not _SHELL_ID.fullmatch(shell_id):
        return ""
    name = re.escape(shell_id)
    pattern = re.compile(
        rf": (/[^\s]*?/(?:tasks/{name}\.output|shell/[0-9a-f]{{1,64}}/{name}\.out))(?=\.?(?:\s|$))"
    )
    found = {match.group(1) for match in pattern.finditer(text)}
    if len(found) != 1:
        return ""
    return _shell_output_path({"outputPath": found.pop()})


def _shell_result(
    call_id: str,
    u: Mapping[str, Any],
    status: str,
    known: _Call,
    parent: str | None,
) -> ToolUseEvent:
    """The ``tool_result`` for a shell call.

    A background shell's first result is its launch acknowledgement: ``background`` is set, the
    shell id, pid and output path are read from it, and no output or exit code is taken (the
    shell is still running). Any other result carries the foreground exit code (None when the
    agent sends none) and the output tail.
    """
    meta = _launch_metadata(u) or {}
    text = _content_text(u)
    raw = u.get("rawOutput")
    ack_text = "\n".join(part for part in (text, raw if isinstance(raw, str) else "", known.shell_output) if part)
    is_ack = status == "completed" and _shell_background(known.raw_input) and (
        meta.get("status") == "running" or bool(known.shell_task) or _SHELL_ID_TEXT.search(ack_text) is not None
    )
    parent_id = parent if parent is not None else known.parent
    if is_ack:
        structured_id = meta.get("shellID")
        if not isinstance(structured_id, str) or not _SHELL_ID.fullmatch(structured_id):
            structured_id = known.shell_task
        return ToolUseEvent(
            type="tool_result",
            tool_use_id=call_id,
            parent_tool_use_id=parent_id,
            is_error=False,
            background=True,
            shell=True,
            shell_id=_shell_id(meta, known.shell_task, ack_text),
            shell_pid=_shell_pid(meta),
            output_path=_shell_output_path(meta) or _named_output_path(ack_text, structured_id),
        )
    code = meta.get("exit")
    if not _is_int(code):
        code = _terminal_exit(u)
    if code is None:
        code = known.exit_code
    output = text or known.shell_output
    return ToolUseEvent(
        type="tool_result",
        tool_use_id=call_id,
        parent_tool_use_id=parent_id,
        is_error=status == "failed",
        exit_code=code,
        output_tail=shell_output_tail(output) if output else "",
    )


def result_event(
    stop_reason: str,
    *,
    text: TurnText,
    session_id: str,
    model: str,
    usage: Mapping[str, str],
    origin: str = "",
) -> ResultEvent:
    """The terminal event for one ``session/prompt`` response."""
    text.finish()
    is_error, stopped = True, False
    if stop_reason == "end_turn":
        is_error, body = False, text.result
    elif stop_reason == "cancelled":
        is_error, stopped, body = False, True, text.result
    elif stop_reason == "max_tokens":
        body = text.result or _OUTPUT_LIMIT_TEXT
    elif stop_reason == "max_turn_requests":
        body = _TOO_MANY_STEPS_TEXT
    elif stop_reason == "refusal":
        body = _REFUSAL_TEXT
    else:
        # The value is adapter-controlled and unbounded: neither quoted to the PWA nor
        # logged (CodeQL flags it as clear-text logging); only its length is recorded.
        logger.warning("ACP agent ended a turn with an unrecognised stop reason (%d chars)", len(str(stop_reason)))
        body = "The agent ended the turn for an unrecognised reason."
    return ResultEvent(
        type="result",
        result=body,
        session_id=session_id,
        is_error=is_error,
        effective_model=model,
        usage=dict(usage),
        stopped=stopped,
        origin=origin,
        final_text=text.final_text,
        silent=text.silent and stop_reason == "end_turn",
    )
