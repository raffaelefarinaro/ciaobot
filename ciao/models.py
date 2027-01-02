"""Shared request, response, and stream event models."""

from __future__ import annotations

import json
import os
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

from ciao import provider_registry

if TYPE_CHECKING:
    from ciao.mcp_server import AgentSessionRegistry

BridgeMode = Literal["normal", "plan", "auto", "bypass"]
MessagePhase = Literal["commentary", "final_answer"]

# Title a chat carries until auto-title (or the user) names it.
DEFAULT_CHAT_TITLE = "New Chat"


@dataclass(slots=True)
class ProviderSessionData:
    """Minimal saved session state."""

    session_id: str = ""
    message_count: int = 0


@dataclass(frozen=True, slots=True)
class ChatContext:
    """Identifies a unique conversation context (DM, forum topic, or web chat)."""

    chat_id: int
    thread_id: int | None = None
    key_override: str | None = None

    @property
    def key(self) -> str:
        if self.key_override is not None:
            return self.key_override
        if self.thread_id is not None:
            return f"{self.chat_id}:{self.thread_id}"
        return str(self.chat_id)

    @classmethod
    def for_web(cls, chat_id: str) -> ChatContext:
        """Create a context for a PWA web chat."""
        return cls(chat_id=0, key_override=chat_id)


ContextMode = str


@dataclass(slots=True)
class ContextState:
    """Per-context conversation state."""

    active_model: str = "opus"
    last_effective_model: str = ""
    mode: BridgeMode = "auto"
    session: ProviderSessionData = field(default_factory=ProviderSessionData)
    context_mode: ContextMode = "auto"


@dataclass(slots=True)
class BotState:
    """Persisted bot-wide global state."""

    workspace_root: str = "."
    media_root: str = ".runtime/telegram_media"
    usage: dict[str, str] = field(default_factory=dict)
    quota: dict[str, str] = field(default_factory=dict)
    quota_buckets: dict[str, dict[str, str]] = field(default_factory=dict)
    cost: float = 0.0


@dataclass(slots=True)
class ImageAttachment:
    """Saved image metadata forwarded to a provider."""

    path: Path
    mime_type: str
    original_filename: str
    caption: str | None = None
    # The upload as received when ``path`` is a converted copy (a HEIC photo
    # sent as JPEG); the prompt names both.
    original_path: Path | None = None


# Native thinking/reasoning levels per provider, surfaced as-is in the PWA
# model picker. Empty string = provider default: no flag/option is sent.
# Claude's is sent to the claude-agent-acp adapter as its effort config option.
#
# Sourced from ``ciao.provider_registry`` so the level ladders live beside the
# rest of each provider's static facts. Kept as a module-level dict because
# this is a hot import and callers subscript it directly.
THINKING_LEVELS: dict[str, tuple[str, ...]] = provider_registry.thinking_levels()

# The slash command a Claude session compacts on. The SDK compacts only when
# the prompt is exactly this text, so nothing may precede it.
COMPACT_COMMAND = "/compact"


PromptParts = tuple[tuple[str, str], ...]


def verified_prompt_parts(parts: object, prompt: str) -> PromptParts:
    """Read engine-recorded (origin, text) parts only if they reconstruct the input."""
    if not isinstance(parts, (list, tuple)):
        return ()
    result: list[tuple[str, str]] = []
    for part in parts:
        if (
            not isinstance(part, (list, tuple)) or len(part) != 2
            or not isinstance(part[0], str) or not isinstance(part[1], str) or not part[1]
        ):
            return ()
        result.append((part[0], part[1]))
    return tuple(result) if "\n\n".join(text for _, text in result) == prompt else ()


@dataclass(frozen=True, slots=True)
class ManagedMcpAttachment:
    """Engine-issued MCP endpoint and credential; generation changes on rotation."""

    url: str
    generation: str
    bearer: str = field(repr=False)
    registry: AgentSessionRegistry | None = field(default=None, repr=False, compare=False)
    on_turn_end: Callable[[bool], None] | None = field(default=None, repr=False, compare=False)
    # Engine-side workspace registration at issuance; never sent to providers.
    workspace_lifetime: str = ""


@dataclass(slots=True)
class AgentRequest:
    """Provider request payload."""

    prompt: str
    model: str
    mode: BridgeMode
    # Optional human-visible form when provider-neutral preprocessing changes
    # the model-facing prompt.
    display_prompt: str = ""
    # Routing key for ProviderService. Public builds currently accept Claude
    # and opencode. Which models are reachable is the provider's own business.
    provider: str = "claude"
    resume_session: str | None = None
    images: list[ImageAttachment] = field(default_factory=list)
    extra_env: dict[str, str] = field(default_factory=dict)
    managed_mcp: ManagedMcpAttachment | None = None
    # Last host-side ownership check before a managed provider enters a queued prompt.
    prompt_entry_check: Callable[[], PromptNotStartedEvent | None] | None = None
    # Synchronous host commit after a successful guarded write, before ACP
    # can make tool calls on behalf of the new run.
    on_prompt_written: Callable[[], None] | None = field(default=None, init=False, repr=False, compare=False)
    # ACP's explicit replacement of a missing resume, scoped to this one request.
    replacement_session_id: str | None = field(default=None, init=False, repr=False, compare=False)
    # Tools the spawned CLI must refuse to call. Forwarded to the Claude adapter as
    # ``_meta.claudeCode.options.disallowedTools``. Lets per-workspace policy
    # (the trim catalog denies plus workspace extras, e.g. ``Bash``) reach the subprocess
    # without leaking through ``extra_env``.
    disallowed_tools: list[str] = field(default_factory=list)
    # Claude CLI inline settings layer (skillOverrides + disable* keys) from the workspace's claude_trim; None = catalog defaults. Claude only.
    claude_settings: dict[str, Any] | None = None
    # Provider-native thinking/reasoning level (see THINKING_LEVELS).
    # Empty = provider default, nothing is forwarded.
    thinking_level: str = ""
    # Stable routing context is committed to the chat registry only after the
    # provider reports a native session. Keeping these values on the request
    # lets a pre-session failure retry with the full capsule.
    context_digest: str = ""
    context_session_id: str = ""
    # True when the chat's persisted context marker says the resumed native
    # session already holds Ciaobot's stable context (and, for OpenCode, the
    # chat core sent with it). Lets a freshly built provider skip re-sending.
    context_primed: bool = False
    # Full stable context held aside for providers that have to replace a
    # missing/invalid resumed session after the request was built.
    stable_context_prefix: str = ""
    # The exact context capsule this request builder prepended to ``prompt``,
    # or "" when there is none (compact turns, requests built elsewhere). It is
    # engine-owned provenance, recorded where the capsule is built, never
    # inferred from ``[CIAO_CONTEXT_BEGIN]`` delimiters in user text: a provider
    # may strip or re-route this prefix, and nothing else.
    injected_context_prefix: str = ""
    # Private archive provenance for coalesced parked sends; never a provider field.
    archive_prompt_parts: PromptParts = ()
    # A manual context compaction (the chat's Compact button). The turn carries
    # no user prompt, context capsule, file references or images: Claude sends
    # the bare ``/compact`` command, and opencode calls its compact endpoint.
    compact: bool = False
    # Automation-driven turn: the ACP layer rejects permission requests instead of raising a card.
    unattended: bool = False
    # Resolved linked checkout ("" = none), part of the ACP connection key.
    # The engine expands explicitly requested repo skills before dispatch.
    linked_repo: str = ""
    # An intentionally empty display prompt must not fall back to provider
    # text when the engine supplied a private context attachment.
    exact_display_prompt: bool = False
    # The unchanged engine-authored starter stays visible but is not evidence.
    exclude_queue_evidence: bool = False
    # An explicit delegation model must be confirmed before sending the prompt.
    require_selected_model: bool = False

    @property
    def visible_prompt(self) -> str:
        return self.display_prompt if self.exact_display_prompt else self.display_prompt or self.prompt



def linked_repo_of(request: object) -> str:
    """The request's linked repository path, or "" (see AgentRequest.linked_repo)."""
    return str(getattr(request, "linked_repo", "") or "")


@dataclass(slots=True)
class StreamEvent:
    """Base normalized stream event."""

    type: str


@dataclass(slots=True)
class ChildRoundEvent(StreamEvent):
    """Live provider lifecycle, independent of the child card and its tool aliases."""

    round_id: str
    status: str


@dataclass(slots=True)
class AssistantTextDelta(StreamEvent):
    """Assistant text delta.

    ``parent_tool_use_id`` is set when the SDK emits this delta from inside
    a Task subagent (the parent's ``tool_use_id`` for the Task dispatch).
    Lets the UI attribute streamed text to the right agent instead of
    blending subagent prose into the parent's reply.
    """

    text: str = ""
    parent_tool_use_id: str | None = None
    # Provider-declared assistant-message phase. Providers may use this to
    # distinguish mid-turn progress commentary from the terminal answer.
    # ``None`` preserves the legacy inference path for providers/models that
    # do not expose a phase.
    phase: MessagePhase | None = None
    # Streaming chunks from the same ACP assistant message share this id.
    message_id: str | None = None


@dataclass(slots=True)
class ToolUseEvent(StreamEvent):
    """Tool use event.

    ``tool_use_id`` is the SDK's stable id for the call (used to map a
    later stream event back to its dispatch). ``parent_tool_use_id`` is
    set when this tool fires inside a Task subagent — its value matches
    the parent-level Task dispatch's ``tool_use_id``, so the client can
    look up the subagent's description and label the activity line.

    ``file_touches`` is optional precomputed ``[{file_path, action}, …]``
    from the raw tool input (before summarisation). Needed for Bash, where
    the live ``tool_input`` summary is often a short description rather
    than the command text that actually names the written paths.
    """

    tool_name: str = ""
    # The name telemetry records, when ``tool_name`` may be a title quoting the
    # call's arguments. Empty means ``tool_name`` is safe to record.
    telemetry_name: str = ""
    tool_input: str = ""  # summarized input (e.g. file path, command)
    tool_use_id: str | None = None
    parent_tool_use_id: str | None = None
    # Set for provider-native structured questions that must be answered
    # inside the active turn (provider-native request_user_input).
    request_id: str = ""
    session_id: str = ""
    file_touches: list | None = None
    # absolute-or-~ directories a shell call ran in (`cd`, `git -C`, `workdir`),
    # from the raw input; see `tool_work_dirs`
    work_dirs: list[str] | None = None
    # Size of the call's raw JSON input and the control surface it went
    # through ("cli" or "mcp", see ``tool_call_facts``). Both come from the
    # raw input, which ``tool_input`` (a summary) does not carry.
    input_chars: int | None = None
    control_surface: str = ""
    # On a ``tool_result`` event: whether the call failed. ``None`` = unknown.
    is_error: bool | None = None
    # A live subagent launch: an ACP child node without a matching call, or a
    # ``tool_result`` that only acknowledges an Agent call. Completion comes later.
    background: bool = False
    # On a ``tool_result`` that closes an OpenCode subagent: its terminal child status
    # (``completed``, ``failed`` or ``interrupted``). Empty otherwise.
    subagent_status: str = ""
    # On a ``tool_use`` for a shell call (ACP ``execute`` kind): the call is a shell, and
    # ``shell_background`` says it was started in the background. ``tool_input`` is its command.
    shell: bool = False
    shell_background: bool = False
    # On a ``tool_result`` for a shell call: the shell's id and pid from its launch
    # acknowledgement, the validated output path it writes to (never read by Ciaobot), the
    # foreground exit code (None when the agent sends none), and a bounded output tail.
    shell_id: str = ""
    shell_pid: int | None = None
    output_path: str = ""
    exit_code: int | None = None
    output_tail: str = ""
    # An engine-observed shell exit updates the trace but is not a provider turn.
    polled_shell_settle: bool = False
    # On a ``tool_result`` for a managed ``schedule`` create or update that saved a schedule:
    # ``{"id", "action", "title"}`` read from the result. None for every other call.
    schedule: dict[str, str] | None = None
    # Successful managed artifact write; never the HTML, data or revision history.
    artifact: dict[str, str] | None = None
    # A Workflow child is background activity internally, but has its own card on the wire.
    workflow_tool_use_id: str | None = None
    # Private drain boundary: a journal-only batch has no native turn result.
    workflow_batch_end: bool = False


_SHELL_TOOL_NAMES = frozenset({"Bash", "bash", "shell"})
# A shell command that runs the ``ciao`` CLI: optional ``cd <dir> &&`` hops and
# ``NAME=value`` assignments before it. Paths containing spaces are not matched.
_CLI_COMMAND_RE = re.compile(
    r"^\s*(?:cd\s+\S+\s*&&\s*)*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*ciao "
)


def tool_call_facts(tool_name: str, raw_input: object) -> tuple[int, str]:
    """``(input_chars, control_surface)`` for one tool call's raw input.

    ``input_chars`` is the length of the input's JSON. ``control_surface`` is
    ``"mcp"`` for a ``mcp__ciaobot__*`` tool, ``"cli"`` for a shell tool whose
    command starts with ``ciao `` (after whitespace, ``cd <dir> &&`` hops or
    env assignments), and ``""`` otherwise. Only these two derived values are
    returned: the arguments themselves are never kept.
    """
    try:
        input_chars = len(json.dumps(raw_input, ensure_ascii=False)) if raw_input else 0
    except (TypeError, ValueError):
        input_chars = 0
    if tool_name.startswith("mcp__ciaobot__"):
        return input_chars, "mcp"
    if tool_name in _SHELL_TOOL_NAMES and isinstance(raw_input, Mapping):
        command = raw_input.get("command")
        if isinstance(command, str) and _CLI_COMMAND_RE.match(command):
            return input_chars, "cli"
    return input_chars, ""


_CD_RE = re.compile(r"(?:^|[;&|(]\s*|&&\s*|\s)cd\s+(\"[^\"]+\"|'[^']+'|[^\s;&|)]+)")
_GIT_C_RE = re.compile(r"\bgit\s+-C\s+(\"[^\"]+\"|'[^']+'|[^\s;&|)]+)")


def tool_work_dirs(tool_name: str, raw_input: object) -> list[str]:
    """Directories a shell call ran in, absolute only, in order, deduped."""
    if tool_name not in _SHELL_TOOL_NAMES or not isinstance(raw_input, Mapping):
        return []
    candidates: list[str] = []
    for key in ("workdir", "cwd"):
        value = raw_input.get(key)
        if isinstance(value, str):
            candidates.append(value)
    command = raw_input.get("command")
    if isinstance(command, str):
        candidates.extend(m.group(1) for m in _CD_RE.finditer(command))
        candidates.extend(m.group(1) for m in _GIT_C_RE.finditer(command))
    out: list[str] = []
    for raw in candidates:
        value = raw.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        value = os.path.expanduser(value)
        if value and Path(value).is_absolute() and value not in out:
            out.append(value)
    return out


@dataclass(slots=True)
class ThinkingEvent(StreamEvent):
    """Reasoning event."""

    text: str = ""
    parent_tool_use_id: str | None = None


@dataclass(slots=True)
class SystemStatusEvent(StreamEvent):
    """System status event.

    ``denied_tool`` is set only on the broker's denial of an unattended approval
    request, naming the tool, so a scheduled run can fail on it.
    """

    status: str | None = None
    denied_tool: str = ""


@dataclass(slots=True)
class SessionTitleEvent(StreamEvent):
    """The agent's own session title (ACP ``session_info_update``).

    Provisional: an agent may send several, and the host applies one only while the chat
    still has a default or adapter-written title. A user rename is never replaced.
    """

    title: str = ""


@dataclass(slots=True)
class ModelChangedEvent(StreamEvent):
    """Emitted when the chat's model is switched during a capability fallback.

    The PWA uses this to update the model pill and chat metadata in real time
    so the user sees the switch without needing a page reload.
    """

    model: str = ""


@dataclass(slots=True)
class TokenUsageEvent(StreamEvent):
    """Running token usage for the in-flight turn.

    Emitted from partial stream events (``message_start`` / ``message_delta``)
    so the UI can show a live token count while the model works. Counts are
    cumulative across the whole turn (all assistant messages in a tool loop),
    so they only ever grow. The authoritative per-turn totals still arrive on
    the terminal :class:`ResultEvent`.
    """

    input_tokens: int = 0
    output_tokens: int = 0


@dataclass(slots=True)
class PromptCancelledEvent(StreamEvent):
    """Stop cancelled the turn's prompt before the provider ran it.

    Host bookkeeping: the drive loop puts the turn's prompt back in the
    chat's waiting queue so the user can resend it.
    """


@dataclass(slots=True)
class PromptNotStartedEvent(PromptCancelledEvent):
    """The host or provider can prove it did not enter the prompt."""

    reason: Literal["native_work_resumed", "scope_changed", "missing_image"]


@dataclass(slots=True)
class ContextCompactedEvent(StreamEvent):
    """The agent compacted its session; the next prompt must carry the stable context again."""


# The wake notice a provider's own continuation carries when nothing else names the turn.
LATE_WAKE_NOTICE = "The agent continued after background work finished."


@dataclass(slots=True)
class WorkflowSettledEvent(StreamEvent):
    """Drain-only checkpoint after the last workflow reader releases the provider."""


@dataclass(slots=True)
class WakeNoticeEvent(StreamEvent):
    """A claimed shell notice, sent ahead of the continuation's reply. Host bookkeeping: never sent as is.

    The session has already journaled the notice; the drain publishes the same card to the live stream.
    """

    text: str = ""


@dataclass(slots=True)
class ShellFinishedEvent(StreamEvent):
    """A background shell's process ended. Host bookkeeping: it wakes the chat, it is never shown.

    ``exit_code`` is the real code when the provider sent one (Claude's ``terminal_exit``), and None
    when it did not (a poll of the process table cannot tell how the shell ended).
    ``output_tail`` holds the last lines of the shell's output file, already checked and cleaned.
    """

    tool_use_id: str = ""
    command: str = ""
    output_path: str = ""
    duration_s: float = 0.0
    exit_code: int | None = None
    # When the end was observed (``time.monotonic``): a continuation that started after it is its answer.
    ended_at: float = 0.0
    # None when the output file could not be read safely; an empty list when it had no output.
    output_tail: list[str] | None = None
    # A background subagent ended, not a shell: ``command`` is then its description.
    subagent: bool = False
    # The provider reported that the shell was killed (Claude's ``[killed]`` output trailer).
    killed: bool = False


@dataclass(slots=True)
class ResultEvent(StreamEvent):
    """Terminal stream event."""

    result: str = ""
    session_id: str | None = None
    is_error: bool = False
    effective_model: str = ""
    usage: dict[str, str] = field(default_factory=dict)
    quota: dict[str, str] = field(default_factory=dict)
    # Internal prompt failure metadata. These fields are deliberately omitted
    # from chat stream and journal serialization.
    quota_limited: bool = False
    quota_reset_at: datetime | None = None
    # The turn failed before its prompt reached the agent (no session, or the
    # session could not be opened or configured): nothing ran, so a retry
    # re-sends the original request rather than "continue".
    prompt_not_sent: bool = False
    # Of those, a failure caused by the network: the provider's endpoint was
    # unreachable. The engine arms the network retry for it.
    network_unavailable: bool = False
    # ACP auth_required can also mean a timeout during OpenCode startup.
    retryable_setup_auth: bool = False
    cost_usd: float | None = None
    # True when the turn ended because the user pressed Stop and the provider's
    # terminal frame carried no answer. It is a cancellation, not a failure:
    # the partial text the user already saw is attached as the result and the
    # frame is published as a non-error so no client paints an error bubble.
    stopped: bool = False
    # True when the provider completed without a separate final-answer item
    # and the last substantive commentary was promoted as a visible fallback.
    fallback_final: bool = False
    # True when this turn's degraded recovery (a stream drop after the prompt was
    # accepted) re-emitted a permission or question request that is still
    # unanswered. The result is then published over a live card, so a watcher
    # reading it must not treat the attempt as finished work (#1111).
    recovered_with_pending: bool = False
    # Kind of input that started this turn, as the provider reports it: "" for
    # Ciaobot's own prompt, "task-notification" for a follow-up turn the CLI ran
    # on its own after background work finished (#1394).
    origin: str = ""
    # The provider's last assistant text segment — the block the chat renders
    # as the turn's answer — when that differs from ``result``, which stays the
    # whole turn for the durable transcript, the handover and the schedule
    # classifier. ``None`` means the provider does not distinguish a final
    # segment; an empty string is an explicit "no answer block" (#2139).
    # Internal normalized metadata: ``event_to_json`` does not publish it.
    final_text: str | None = None
    # Internal only: the final top-level segment requested no notification.
    silent: bool = False
    # OpenCode only: the "background runs finished" notice for the shells that
    # woke this execution. Recorded with the wake turn; never serialised.
    wake_notice: str = ""
    # A fixed notice attached to a successful result when something failed
    # after the answer had already finished streaming. Published to the PWA
    # and kept in the durable transcript; never raw adapter text.
    warning: str = ""
    # A turn the agent ran on its own (``origin`` "task-notification") while
    # background work it started was still running, and whose reply asks the
    # person nothing: progress, not a result. The PWA draws its text in the
    # activity trace instead of as a message (published and journaled).
    background_progress: bool = False


@dataclass(slots=True)
class PermissionRequestEvent(StreamEvent):
    """Emitted when the provider subprocess needs permission approval.

    ``request_id`` correlates this prompt to the client's eventual
    ``permission_response`` reply. It is host-generated per prompt so a
    provider reusing a tool-call id cannot make an old card answer a new one.
    """

    message: str = ""
    tool_name: str = ""
    tool_input: str = ""
    request_id: str = ""
    session_id: str = ""
    shell_command: bool = False
    shell_cwd: str = ""


@dataclass(slots=True)
class PermissionResolvedEvent(StreamEvent):
    """An in-memory pending permission was replaced or otherwise retracted."""

    request_id: str = ""
    session_id: str = ""


@dataclass(slots=True)
class ModelCapabilityQuestionEvent(StreamEvent):
    """Emitted before dispatch when the selected model cannot see images.

    The pre-flight check runs when the user attached images to a turn and
    the model either is known to lack vision or the fast-path table cannot
    classify it (ambiguous id), so the engine asks the user to pick a
    vision-capable model instead of silently dropping the images.

    ``candidates`` are ``[{id, label}, ...]`` model choices on the same
    backend, best-first; the current model is always the first (disabled)
    entry so the UI can render it as the active-but-unsuitable choice.
    ``request_id`` correlates the question to the client's eventual
    ``capability_response`` reply, which carries ``action`` of ``switch``,
    ``picker``, or ``cancel``.
    """

    request_id: str = ""
    missing: str = ""
    current_model: str = ""
    candidates: list = field(default_factory=list)
    timeout_s: int = 30
