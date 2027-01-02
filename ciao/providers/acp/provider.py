"""``AcpProvider``: the ``BaseProvider`` for any agent that speaks the Agent Client Protocol (#3137).

A subclass sets ``spec`` and nothing else. The provider owns one agent process
(``AcpConnection``) and at most one live session (``AcpSession``). Hosts reach
it only through the ``BaseProvider`` contract.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import logging
import math
import os
import re
import secrets
import stat
import time
from collections.abc import AsyncGenerator, Awaitable, Callable, Mapping
from contextlib import aclosing
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
from typing import Any, ClassVar

import acp
from acp.exceptions import RequestError
from acp.schema import AllowedOutcome, DeniedOutcome, RequestPermissionResponse

from ciao.models import (
    COMPACT_COMMAND,
    AgentRequest,
    ManagedMcpAttachment,
    PermissionRequestEvent,
    PromptNotStartedEvent,
    ResultEvent,
    StreamEvent,
    SystemStatusEvent,
    linked_repo_of,
)
from ciao import adapter_install, claude_sessions
from ciao.adapter_install import AdapterNotReady
from ciao.providers import reachability
from ciao.providers.connect_errors import classify_connection_error
from ciao.cli_envelopes import CONTEXT_URI
from ciao.providers.acp.connection import (
    SUBAGENT_SESSION_UPDATE,
    AcpConnection,
    AgentStartError,
    AgentVersionError,
)
from ciao.providers.acp.normalize import UpdateNormalizer
from ciao.providers.acp.permissions import PermissionBroker
from ciao.providers.acp.session import (
    AcpSession, ManagedMcpError, ModeNotApplied, ModelNotConfirmed, PromptDispatchRefused,
    SessionJournal, journal_file,
)
from ciao.providers.acp.spec import AgentSpec
from ciao.redact import redact_text
from ciao.tool_path import resolve_tool
from ciao.turn_stall import QuietTurn
from ciao.providers.base import (
    ActiveHandle,
    BaseProvider,
    ProviderCapabilities,
    QuestionResponseResult,
    build_prompt,
    native_slash_prompt,
    prepend_stable_context,
)

logger = logging.getLogger(__name__)

_CATALOG_TTL_S = 3600.0
_CATALOG_REFRESH_MIN_AGE_S = 300.0
_CATALOG_REFRESH_CONCURRENCY = 4
_CATALOG_PROBE_TIMEOUT_S = 25.0
_CATALOG_DISCARD_TIMEOUT_S = 3.0
_CATALOG_LOGOUT_WAIT_S = 32.0
_CATALOG_REQUEST_TIMEOUT_S = 45.0
_MANAGED_MCP_SESSION_TIMEOUT_S = 30.0
_MANAGED_MCP_DISCOVERY_TIMEOUT_S = 10.0
_MANAGED_MCP_DISCOVERY_POLL_S = 0.05
_MANAGED_MCP_DISCOVERY_ERROR = "Managed MCP discovery failed."
# Successful probes only: a failed refresh keeps the last good rows and is retried.
_catalog_cache: dict[tuple[str, str], tuple[float, list[dict[str, Any]]]] = {}
# When an agent was refused for its version. Asking again starts the same outdated
# binary, so only a new binary, a forced refresh or an invalidation retries sooner.
_CATALOG_REFUSED_TTL_S = 600.0
_catalog_refused: dict[tuple[str, str], tuple[float, object]] = {}
_catalog_probes: dict[
    tuple[str, str], tuple[int, asyncio.Task[list[dict[str, Any]] | None]]
] = {}
_catalog_epochs: dict[str, int] = {}
_pending_catalog_logouts: dict[str, set[asyncio.Task[Any]]] = {}


def _binary_stamp(name: str) -> object:
    """What identifies the installed agent binary, so an update is noticed; None when it is missing."""
    path = resolve_tool(name)
    if path is None:
        return None
    try:
        info = os.stat(path)
    except OSError:
        return None
    return os.path.realpath(path), info.st_ino, info.st_size, info.st_mtime_ns


def acp_catalog_epoch(agent_id: str) -> int:
    return _catalog_epochs.get(agent_id, 0)


def register_catalog_logout(agent_id: str, task: asyncio.Task[Any]) -> None:
    _pending_catalog_logouts.setdefault(agent_id, set()).add(task)


def unregister_catalog_logout(agent_id: str, task: asyncio.Task[Any]) -> None:
    workers = _pending_catalog_logouts.get(agent_id)
    if workers is None:
        return
    workers.discard(task)
    if not workers:
        _pending_catalog_logouts.pop(agent_id, None)


async def wait_for_catalog_logouts(agent_id: str) -> bool:
    """Wait for same-provider logout workers; a timeout must never expose cached rows."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + _CATALOG_LOGOUT_WAIT_S
    while workers := tuple(_pending_catalog_logouts.get(agent_id, ())):
        remaining = deadline - loop.time()
        if remaining <= 0:
            return False
        _done, pending = await asyncio.wait(workers, timeout=remaining)
        if pending:
            return False
    return True


def invalidate_acp_catalog(agent_id: str) -> None:
    """Drop the cached model catalog of one ACP agent, in every workspace."""
    _catalog_epochs[agent_id] = acp_catalog_epoch(agent_id) + 1
    for key in [key for key in _catalog_cache if key[0] == agent_id]:
        _catalog_cache.pop(key, None)
    for key in [key for key in _catalog_refused if key[0] == agent_id]:
        _catalog_refused.pop(key, None)


async def refresh_cached_catalogs(config: object) -> None:
    """Refresh every stale cached ACP model catalog in the background.

    Catalogs are cached per provider and workspace. Only pairs already read by
    callers are probed; an entry refreshed in the last five minutes is left
    alone, and a workspace whose directory is gone is dropped instead of being
    probed hourly.
    """
    cached_keys = list(_catalog_cache)
    if not cached_keys:
        return

    from ciao import provider_registry

    adapters: dict[str, type[BaseProvider]] = {}
    for descriptor in provider_registry.descriptors():
        if not descriptor.acp_spec_path or not provider_registry.is_enabled(config, descriptor.id):
            continue
        adapters[descriptor.id] = descriptor.factory()

    now = time.monotonic()
    semaphore = asyncio.Semaphore(_CATALOG_REFRESH_CONCURRENCY)

    async def refresh(adapter: type[BaseProvider], workspace_root: Path) -> list[dict[str, Any]]:
        async with semaphore:
            return await adapter.model_catalog(workspace_root, force=True)

    refreshes = []
    for key in cached_keys:
        agent_id, workspace_root = key
        adapter = adapters.get(agent_id)
        cached = _catalog_cache.get(key)
        if adapter is None or cached is None:
            continue
        if now - cached[0] < _CATALOG_REFRESH_MIN_AGE_S:
            continue
        root = Path(workspace_root)
        if not root.is_dir():
            _catalog_cache.pop(key, None)
            continue
        refreshes.append(refresh(adapter, root))

    if not refreshes:
        return
    results = await asyncio.gather(*refreshes, return_exceptions=True)
    for result in results:
        if isinstance(result, Exception):
            logger.warning("model catalog background refresh failed (%s).", type(result).__name__)


async def shutdown_catalog_probes() -> None:
    """Cancel and drain probe sessions before the app closes."""
    probes = [task for _, task in _catalog_probes.values()]
    for task in probes:
        task.cancel()
    if probes:
        await asyncio.gather(*probes, return_exceptions=True)
    _catalog_probes.clear()


async def run_catalog_refresh_loop(
    config: object,
    *,
    interval_s: float | None = None,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> None:
    """Keep cached model catalogs warm, refreshing each stale entry periodically."""
    interval = _CATALOG_TTL_S if interval_s is None else interval_s
    while True:
        await sleep(interval)
        try:
            await refresh_cached_catalogs(config)
        except Exception as exc:  # noqa: BLE001 — a background refresh must not stop future hours
            logger.warning("model catalog background refresh failed (%s).", type(exc).__name__)


_DESCRIPTION_MAX = 80


_ERROR_KIND_KEYS = ("errorName", "errorKind", "codexErrorInfo")


# OpenCode uses ACP's `auth_required` code for both authentication timeouts
# and expired sign-ins (#4034), with no detail distinguishing them.
_ACP_AUTH_REQUIRED = -32000


def _error_kind(exc: BaseException) -> str:
    """Name a failure for the log without its message, which can carry private text."""
    kind = type(exc).__name__
    data = getattr(exc, "data", None) if isinstance(exc, RequestError) else None
    if isinstance(data, Mapping):
        for key in _ERROR_KIND_KEYS:
            value = data.get(key)
            if isinstance(value, str):
                name = "".join(ch for ch in value if ch.isascii() and (ch.isalnum() or ch in "._-"))[:64]
                if name:
                    return f"{kind}:{name}"
    if isinstance(exc, RequestError) and exc.code == _ACP_AUTH_REQUIRED:
        return f"{kind}:auth_required"
    return kind


# What a failed turn's adapter error kind (`data.errorKind`, Claude's adapter)
# tells the person, as a fixed sentence: the error message itself can carry
# private text and never reaches the chat. A kind not listed adds nothing.
_FAILURE_REASONS = {
    "server_error": "The provider reported a server error.",
    "overloaded": "The provider is overloaded.",
    "invalid_request": "The provider rejected the request.",
    "model_not_found": "The provider could not find the requested model.",
    "billing_error": "The provider reported a billing error.",
    "max_output_tokens": "The response was truncated at the maximum output length.",
    "transport_lost": "The agent process stopped during the turn.",
    "worker_shutdown": "The agent process was shut down during the turn.",
    "no_result": "The agent ended the turn without a reply.",
    "incomplete_tool_call": "The agent stopped in the middle of a tool call.",
}

_AUTH_REQUIRED_REASON = (
    "Provider authentication failed. Try again. If the error persists, reconnect the provider."
)

# Safe result/terminal markers from the Claude native session tail, used only
# when an adapter error carries no recognized kind. They are protocol tokens,
# never message text.
_RESULT_SUBTYPES = frozenset({
    "success",
    "error_during_execution",
    "error_max_turns",
    "error_max_budget_usd",
    "error_max_structured_output_retries",
})
_TERMINAL_REASONS = frozenset({
    "blocking_limit",
    "rapid_refill_breaker",
    "prompt_too_long",
    "image_error",
    "model_error",
    "api_error",
    "malformed_tool_use_exhausted",
    "aborted_streaming",
    "aborted_tools",
    "stop_hook_prevented",
    "hook_stopped",
    "tool_deferred",
    "max_turns",
    "background_requested",
    "completed",
    "budget_exhausted",
    "structured_output_retry_exhausted",
    "tool_deferred_unavailable",
    "turn_setup_failed",
})
_LOG_TOKEN_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")


def _safe_log_token(value: object) -> str:
    if not isinstance(value, str):
        return ""
    token = value.strip()
    return token if _LOG_TOKEN_RE.fullmatch(token) else ""


def _has_error_kind(exc: BaseException) -> bool:
    """True when the adapter classified the error with a known kind or auth code."""
    data = getattr(exc, "data", None) if isinstance(exc, RequestError) else None
    if isinstance(data, Mapping):
        for key in _ERROR_KIND_KEYS:
            if _safe_log_token(data.get(key)):
                return True
    return isinstance(exc, RequestError) and exc.code == _ACP_AUTH_REQUIRED


def _error_marker_fields(exc: BaseException) -> tuple[str, str, str]:
    """Safe result subtype / terminal reason / stop reason carried by an error, if any."""
    subtype = terminal = stop = ""
    data = getattr(exc, "data", None) if isinstance(exc, RequestError) else None
    if isinstance(data, Mapping):
        fields = (
            ("subtype", "subtype"),
            ("resultSubtype", "subtype"),
            ("result_subtype", "subtype"),
            ("terminalReason", "terminal"),
            ("terminal_reason", "terminal"),
            ("stopReason", "stop"),
            ("stop_reason", "stop"),
        )
        for key, slot in fields:
            token = _safe_log_token(data.get(key))
            if not token:
                continue
            if slot == "subtype" and not subtype:
                subtype = token
            elif slot == "terminal" and not terminal:
                terminal = token
            elif slot == "stop" and not stop:
                stop = token
    if isinstance(exc, RequestError) and exc.args and isinstance(exc.args[0], str):
        # A failed result with no errors is sent as its subtype token alone.
        first = exc.args[0].strip().splitlines()[0].strip() if exc.args[0].strip() else ""
        if first in _RESULT_SUBTYPES and not subtype:
            subtype = first
        elif first in _TERMINAL_REASONS and not terminal:
            terminal = first
    return subtype, terminal, stop


def _adapter_cli_exit(exc: BaseException) -> tuple[bool, int | None]:
    """Whether a known adapter message says its CLI exited, and its code if named."""
    if isinstance(exc, RequestError) and exc.args and isinstance(exc.args[0], str):
        message = exc.args[0][:256]
        match = re.match(r"Claude Code process exited with code (-?[0-9]{1,3})\b", message)
        if match:
            return True, int(match.group(1))
        if "process exited unexpectedly" in message or "The Claude Code process exited" in message:
            return True, None
    return False, None


async def _unclassified_failure_details(
    exc: BaseException,
    *,
    connection: AcpConnection | None,
    session_id: str,
    workspace_root: Path,
    phase: str,
    stream_ended: bool = False,
    connection_alive: bool,
) -> str:
    """Private-text-free diagnostics for a managed failure with no adapter kind."""
    data_subtype, data_terminal, data_stop = _error_marker_fields(exc)
    tail = claude_sessions.SessionTurnTail()
    if session_id:
        tail = await asyncio.to_thread(
            claude_sessions.session_turn_tail, session_id, str(workspace_root)
        )
    subtype = tail.result_subtype or data_subtype
    terminal = tail.terminal_reason or data_terminal
    stop = tail.stop_reason or data_stop
    exit_code = connection.exit_code if connection is not None else None
    adapter_exit, adapter_code = _adapter_cli_exit(exc)
    cli_exited = (
        connection is None
        or not connection_alive
        or exit_code is not None
        or adapter_exit
    )
    if exit_code is None:
        exit_code = adapter_code
    stderr = "-"
    if connection is not None:
        tail_text = redact_text(connection.stderr_tail(5))
        tail_text = tail_text.replace("\r", "").replace("\n", " | ").strip()[:2000]
        stderr = tail_text or "-"
    parts: list[str] = []
    if subtype:
        parts.append(f"result_subtype={subtype}")
    if terminal:
        parts.append(f"terminal_reason={terminal}")
    if stop:
        parts.append(f"stop_reason={stop}")
    stream_state = (
        "not_started"
        if phase != "prompt"
        else "ended"
        if stream_ended
        else "interrupted"
    )
    parts.append(f"stream={stream_state}")
    parts.append(f"cli={'exited' if cli_exited else 'running'}")
    if exit_code is not None:
        parts.append(f"cli_exit_code={exit_code}")
    if tail.hook_prevented:
        parts.append("hooks=prevented")
    if tail.hook_failed:
        parts.append("hooks=failed")
    parts.append(f"stderr={stderr}")
    return " ".join(parts)


def _after_answer_warning(spec_id: str, reason: str | None) -> str:
    notice = (
        f"Warning: {spec_id} reported an error after the answer had finished "
        "streaming. The answer is kept."
    )
    return f"{notice} {reason}" if reason else notice


def _rpc_code(exc: BaseException) -> int | None:
    if isinstance(exc, RequestError) and type(exc.code) is int and -(2**31) <= exc.code < 2**31:
        return exc.code
    return None


_OPENCODE_LOG_TAIL_BYTES = 64 * 1024
_OPENCODE_DISPATCH_LOCK_WINDOW_S = 5
# Session draining can fail several seconds before ACP finishes closing the turn.
_OPENCODE_DRAIN_LOCK_WINDOW_S = 15


def _opencode_session_locked(session_id: str, started: float, failed: float) -> bool:
    """OpenCode 2.6.6 strips the SQLite cause from ACP. Match only this prompt's server error."""
    if not re.fullmatch(r"ses_[A-Za-z0-9_-]{1,128}", session_id) or not started:
        return False
    base = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    path = base / "opencode/log/opencode.log"
    try:
        if not path.is_absolute() or os.path.realpath(path) != str(path) or not path.is_file():
            return False
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
                return False
            cap = _OPENCODE_LOG_TAIL_BYTES
            raw = os.pread(fd, cap, max(0, info.st_size - cap))
        finally:
            os.close(fd)
    except OSError:
        return False
    # The log is shared by unrelated chats. Never return or log any of its text.
    session = session_id.encode()
    for line in reversed(raw.splitlines()):
        if b"SQLiteError: database is locked" not in line:
            continue
        match = re.match(
            rb'timestamp=(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) level=ERROR run=[\da-f]+ '
            rb'message="(Failed to drain Session|request failed)" cause="effect/sql/SqlError:', line,
        )
        if not match:
            continue
        if match[2] == b"request failed":
            if not line.endswith(b' route="POST /api/session/' + session + b'/prompt"'):
                continue
        elif not line.endswith(b'" role=server sessionID=' + session):
            continue
        try:
            stamp = datetime.fromisoformat(match[1].decode()).timestamp()
        except ValueError:
            continue
        window = (_OPENCODE_DISPATCH_LOCK_WINDOW_S if match[2] == b"request failed"
                  else _OPENCODE_DRAIN_LOCK_WINDOW_S)
        if max(started - 0.001, failed - window) <= stamp <= failed:
            return True
    return False


def _prompt_error_reason(exc: RequestError) -> str | None:
    """Some adapters send only a message. Recognize prefixes, never echo free text."""
    if exc.code == -32603 and exc.args and isinstance(exc.args[0], str):
        message = exc.args[0][:256]
        if match := re.match(r"API Error: (429|5[0-9]{2})\b", message):
            status = match[1]
            if status == "429":
                return "The provider rate-limited the request (HTTP 429)."
            if status == "529":
                return "The provider is overloaded (HTTP 529)."
            return f"The provider reported a server error (HTTP {status})."
        if message.startswith("API Error: Request timed out."):
            return "The provider request timed out."
        if match := re.match(r"Claude Code process exited with code (-?[0-9]{1,3})\b", message):
            return f"Claude Code exited with code {match[1]}."
    return None


def _unclassified_prompt_error(exc: RequestError) -> str:
    code = _rpc_code(exc)
    suffix = f" (ACP {code})" if code is not None else ""
    return f"The adapter reported an unclassified error{suffix}."


def _failure_reason(exc: BaseException, *, provider: str = "") -> str | None:
    """A fixed sentence naming why a turn failed, when the adapter said, else None."""
    if isinstance(exc, TimeoutError):
        return "The turn timed out."
    data = getattr(exc, "data", None) if isinstance(exc, RequestError) else None
    if isinstance(data, Mapping):
        kind = data.get("errorKind")
        if isinstance(kind, str) and kind in _FAILURE_REASONS:
            return _FAILURE_REASONS[kind]
    if isinstance(exc, RequestError) and exc.code == _ACP_AUTH_REQUIRED:
        from ciao import provider_registry

        descriptor = provider_registry.get(provider)
        if descriptor and descriptor.login_hint:
            return f"Provider authentication failed. Run `{descriptor.login_hint}` to sign in."
        return _AUTH_REQUIRED_REASON
    return None


# Phases from which the prompt may have reached the agent. A failure in any
# earlier phase (start, session open, discovery, config, prompt preparation)
# means nothing ran.
_PROMPT_PHASES = frozenset({"begin_execution", "prompt"})

# Error text of a failed request that names a network cause, beyond the shared
# connection-error markers (`connect_errors`). Node's and the SDKs' own words.
_NETWORK_MARKERS = (
    "fetch failed",
    "eai_again",
    "enetunreach",
    "ehostunreach",
    "econnreset",
    "network is unreachable",
    "no route to host",
    "socket hang up",
)
# A request that failed for one of these is the account's, never the network's.
_NOT_NETWORK_MARKERS = ("rate limit", "rate_limit", "usage limit", "quota", "overloaded", "credit balance")
_ERROR_TEXT_MAX = 4000


def pre_agent_failure_cause(exc: BaseException, *, connection_alive: bool) -> str:
    """Why a turn failed before its prompt reached the agent: "network", "other" or "unknown".

    Narrow on purpose: only a failure that names a network cause is "network".
    An adapter that died (``connection_alive`` False) or a local error is
    "other", as is any JSON-RPC error other than an internal error (auth
    required, invalid params, not found). An internal error or a session-setup
    timeout that names no cause is "unknown": claude-agent-acp reports a Claude
    Code that could not start as a bare internal error whose ``data.details``
    is the SDK's message, and a session that never opens as a timeout, so the
    caller decides those by probing the provider's endpoint.
    """
    if not connection_alive:
        return "other"
    if isinstance(exc, TimeoutError):
        return "unknown"
    if not isinstance(exc, RequestError):
        return "other"
    if exc.code != -32603:
        return "other"
    try:
        detail = json.dumps(exc.data, default=str) if exc.data is not None else ""
    except (TypeError, ValueError):
        detail = ""
    text = f"{exc.args[0] if exc.args else ''} {detail}"[:_ERROR_TEXT_MAX].lower()
    if any(marker in text for marker in _NOT_NETWORK_MARKERS):
        return "other"
    category = classify_connection_error(text)
    if category in {"auth", "reauth"}:
        return "other"
    if category in {"dns", "refused", "connect"} or any(marker in text for marker in _NETWORK_MARKERS):
        return "network"
    # "timed out" alone does not say whether the network or the CLI stalled.
    return "unknown"


def _short_description(description: object) -> str:
    """The adapter's note on one entry, untrusted: the part before " · ", capped.

    Claude Code's adapter writes a model's name there, sometimes followed by a
    price ("Sonnet 4.5 · $3/$15 per Mtok"); the PWA reads only the name.
    """
    if not isinstance(description, str):
        return ""
    return description.split(" · ", 1)[0].strip()[:_DESCRIPTION_MAX].strip()


def _option_items(options: list[dict[str, Any]], config_id: str) -> list[tuple[str, str, str]]:
    """``(value, label, description)`` for every value of one config option, grouped or flat, first wins."""
    items: list[tuple[str, str, str]] = []
    seen: set[str] = set()
    for option in options:
        if option.get("id") != config_id:
            continue
        for item in option.get("options") or []:
            if not isinstance(item, Mapping):
                continue
            entries = item["options"] if isinstance(item.get("options"), list) else [item]
            for entry in entries:
                if not isinstance(entry, Mapping):
                    continue
                value = entry.get("value")
                if not isinstance(value, str) or not value or value in seen:
                    continue
                seen.add(value)
                name = entry.get("name")
                description = entry.get("description")
                items.append((
                    value,
                    name if isinstance(name, str) and name else value,
                    _short_description(description),
                ))
        break
    return items


def _catalog_rows(spec: AgentSpec, options: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """One row per model: ``{"model", "label", "variants"}``; variants are the thinking levels.

    A row also carries the agent's ``description`` when it gives one. Claude
    Code's ``default`` entry describes the concrete model it runs ("Opus 4.5"),
    which is how the PWA names it instead of showing the word "Default".
    """
    variants = (
        [value for value, _label, _description in _option_items(options, spec.thought_config_id)]
        if spec.thought_config_id else []
    )
    rows: list[dict[str, Any]] = []
    for value, label, description in _option_items(options, spec.model_config_id):
        row: dict[str, Any] = {"model": value, "label": label, "variants": list(variants)}
        if description:
            row["description"] = description
        rows.append(row)
    return rows


@dataclass(slots=True)
class AcpHandle(ActiveHandle):
    session: AcpSession | None
    attachment: ManagedMcpAttachment | None = None
    stopped: bool = False

    async def stop(self) -> None:
        self.stopped = True
        attachment = self.attachment
        if attachment is not None and attachment.registry is not None:
            attachment.registry.stop_execution(attachment.bearer)
        if self.session is not None:
            await self.session.cancel()


# acp.Client is a Protocol whose optional methods have no body; the SDK runs without them.
class AgentClient(acp.Client):
    """The SDK client: routes agent calls to the live session and broker."""

    def __init__(self, ext_hook: ExtHook | None = None) -> None:
        self.connection: AcpConnection | None = None
        self.session: AcpSession | None = None
        self.broker: PermissionBroker | None = None
        self.ext_hook = ext_hook

    def _target_session(self) -> AcpSession | None:
        session = self.session
        if session is None and self.connection is not None:
            # ``session/load`` replays updates before ``AcpSession.open`` returns.
            pending = getattr(self.connection, "_pending_session", None)
            if isinstance(pending, AcpSession):
                session = pending
        return session

    async def request_permission(
        self, session_id: str, tool_call: Any, options: Any, **kwargs: Any
    ) -> RequestPermissionResponse:
        broker = self.broker
        if broker is None:
            return RequestPermissionResponse(outcome=DeniedOutcome())
        call = tool_call.model_dump(by_alias=True, exclude_none=True)
        stored = [option.model_dump(by_alias=True, exclude_none=True) for option in options]
        session = self._target_session()
        if session is not None and session.owns_child_session(session_id):
            # A subagent's request is the chat's: the PWA answers it under the chat's session.
            session_id = session.session_id
        outcome = await broker.request(session_id, call, stored)
        if outcome.get("outcome") == "selected":
            # The broker selects only options with a usable optionId, so this is never None.
            return RequestPermissionResponse(outcome=AllowedOutcome(option_id=outcome["optionId"]))
        return RequestPermissionResponse(outcome=DeniedOutcome())

    async def session_update(self, session_id: str, update: Any, **kwargs: Any) -> None:
        # Synchronous up to ``on_update``: no await before the enqueue.
        payload = update.model_dump(by_alias=True, exclude_none=True)
        payload["sessionId"] = session_id
        session = self._target_session()
        if session is not None:
            session.on_update(payload)

    async def ext_notification(self, method: str, params: dict[str, Any]) -> None:
        # Synchronous up to ``on_ext``: no await before the enqueue, as in session_update.
        hook = self.ext_hook
        session = self._target_session()
        if hook is not None and session is not None:
            session.on_ext(method, params, hook)

    async def read_text_file(
        self, session_id: str, path: str, line: int | None = None,
        limit: int | None = None, **kwargs: Any,
    ) -> Any:
        raise RequestError.method_not_found("fs/read_text_file")

    async def write_text_file(
        self, session_id: str, path: str, content: str, **kwargs: Any
    ) -> Any:
        raise RequestError.method_not_found("fs/write_text_file")


def _runtime_dir(config: object | None) -> Path:
    state_path = getattr(config, "state_path", None)
    if state_path is None:
        raise RuntimeError("AcpProvider needs config.state_path to place its session journals.")
    return Path(state_path).parent


ExtHook = Callable[[UpdateNormalizer, str, Mapping[str, Any]], list[StreamEvent]]



def _capsule_block(capsule: str, *, embedded: bool) -> dict[str, Any]:
    """The context capsule as an embedded resource when the agent takes them, else plain text."""
    if embedded:
        return {
            "type": "resource",
            "resource": {"uri": CONTEXT_URI, "mimeType": "text/plain", "text": capsule},
        }
    return {"type": "text", "text": capsule}


class AcpProvider(BaseProvider):
    spec: ClassVar[AgentSpec]  # set by each subclass
    auth_required_may_timeout: ClassVar[bool] = False
    capabilities = ProviderCapabilities(
        resume=True,
        images=True,
        stop=True,
        permissions=True,
        dynamic_models=True,
        thinking_levels=True,
        usage=True,
        background_subagents=True,
        session_history=True,
        schedule_unattended=True,
    )

    def __init__(self, workspace_root: Path, *, config: object | None = None) -> None:
        super().__init__(workspace_root, config=config)
        self._client = AgentClient(ext_hook=self.ext_update)  # type: ignore[abstract]
        self._connection: AcpConnection | None = None
        self._session: AcpSession | None = None
        self._broker: PermissionBroker | None = None
        self._key: tuple[bool, str, str, tuple[str, ...]] | None = None
        self._managed_attachment: ManagedMcpAttachment | None = None
        self._late_managed_attachment: ManagedMcpAttachment | None = None
        self._managed_unattended = True
        # The managed MCP credential this process was started with, and the
        # registry it is linked in. Each turn links its own grant to it, so a
        # turn reuses the process instead of respawning it.
        self._mcp_link: tuple[Any, str] | None = None
        self._last_activity: float | None = None
        # Watches the agent process: when it exits, the running-shell count (now 0) is reported.
        self._exit_watch: asyncio.Task[None] | None = None

    # -- extension hooks (neutral, empty by default) ---------------------------

    def session_meta(self, request: AgentRequest) -> dict[str, Any]:
        """``_meta`` handed to ``session/new``, ``session/load`` and ``session/resume``."""
        return {}

    @classmethod
    def oneshot_meta(cls) -> dict[str, Any]:
        """``_meta`` for a one-shot call of this agent."""
        return {}

    def ext_update(
        self, normalizer: UpdateNormalizer, method: str, payload: Mapping[str, Any]
    ) -> list[StreamEvent]:
        """Events for one extension notification the agent sends (``_<method>`` on the wire).

        ``normalizer`` is the live session's, so tool facts carry over from ``session/update``.
        A subagents-RFD update the SDK does not type arrives as ``SUBAGENT_SESSION_UPDATE`` (only
        for a spec with ``subagent_sessions``). The default ignores every other notification.
        """
        if method == SUBAGENT_SESSION_UPDATE:
            return normalizer.feed_subagent(payload)
        return []

    @classmethod
    def spawn_env(cls) -> dict[str, str]:
        """Env added to the agent process at spawn, under the request's own env."""
        return {}

    @classmethod
    def process_env(cls, request: AgentRequest) -> dict[str, str]:
        """The env the agent process is spawned with for this request's connection."""
        return {**cls.spawn_env(), **request.extra_env}

    # -- turn ------------------------------------------------------------------

    async def run_streaming(
        self,
        request: AgentRequest,
        register_handle: Callable[[ActiveHandle | None], None],
    ) -> AsyncGenerator[StreamEvent, None]:
        attachment = request.managed_mcp
        # The managed grant is not part of the key: a new turn's grant is linked
        # to the live process's credential, so the process (and the background
        # shells and subagents it owns) outlives the turn that started them.
        extra_args = self.spec.bypass_args if request.mode == "bypass" else ()
        key = (attachment is not None, linked_repo_of(request), str(self.workspace_root), extra_args)
        registry = attachment.registry if attachment is not None else None
        managed_started = False
        managed_completed = False
        notified = False
        phase = "grant"
        discovery_outcome: str | None = None
        stream_ended = False
        preserve_on_discovery_timeout = False
        started_at = time.monotonic()
        turn_session: AcpSession | None = None
        prompt_started_wall = 0.0

        def set_phase(value: str) -> None:
            nonlocal phase
            phase = value

        handle = AcpHandle(None, attachment)
        if attachment is not None:
            register_handle(handle)
        try:
            if attachment is not None:
                if (refusal := self._managed_entry_refusal(request)) is not None:
                    yield refusal
                    return
                if registry is None or not registry.clear_discovery(attachment.bearer):
                    raise ManagedMcpError("Managed MCP grant is unavailable.")
            link = self._mcp_link
            if (
                attachment is not None and self._connection is not None and link is not None
                and link[0].link_rejected(link[1])
                and not (self.background_work_outstanding or self.native_followups_unsettled)
            ):
                # Nothing is running or unread, so a fresh process can
                # re-attach the server after the earlier refusal.
                await self.disconnect()
            if self._connection is not None and (self._key != key or not self._connection.alive):
                await self.disconnect()
            if attachment is not None:
                self._managed_attachment = attachment
            if self._connection is None:
                phase = "connection_start"
                if self.spec.binary in adapter_install.ADAPTERS and await asyncio.to_thread(
                    adapter_install.install_in_progress, self.spec.binary
                ):
                    # The start below waits for the install; the chat says why it is quiet.
                    yield SystemStatusEvent(
                        type="system", status=f"Setting up {self.spec.id.capitalize()}, one moment."
                    )
                try:
                    await self._start(request, key)
                except AgentVersionError as exc:
                    # The gate's refusal is a fixed, user-facing sentence by design.
                    yield ResultEvent(type="result", is_error=True, result=str(exc), prompt_not_sent=True)
                    return
                except AgentStartError as exc:
                    # The adapter's error text and stderr stay in the log (stderr keyword-redacted);
                    # the PWA gets a fixed sentence built from the agent id only, plus the adapter
                    # installer's own sentence (written to be shown) when the adapter is not ready.
                    if attachment is not None:
                        logger.warning(
                            "%s managed MCP agent did not start phase=connection_start elapsed_ms=%d connection_alive=false.",
                            self.spec.id, int((time.monotonic() - started_at) * 1000),
                        )
                    else:
                        logger.warning(
                            "%s agent did not start: %s\n%s",
                            self.spec.id, redact_text(str(exc)), redact_text(exc.stderr_tail),
                        )
                    result = f"{self.spec.id} agent did not start."
                    if isinstance(exc.__cause__, AdapterNotReady):
                        result = f"{self.spec.id} agent did not start: {exc.__cause__}"
                    yield ResultEvent(type="result", is_error=True, result=result, prompt_not_sent=True)
                    return
            reconnected = False
            while True:
                connection = self._connection
                assert connection is not None
                previous_session = self._session
                phase = "session_open"
                if attachment is None:
                    session, replaced = await self._session_for(connection, request)
                else:
                    assert registry is not None and self._mcp_link is not None
                    credential = self._mcp_link[1]
                    registry.link(credential, attachment.bearer)
                    # Enter setup on this task so the checked session cannot change.
                    timeout = self.spec.managed_session_timeout_s or _MANAGED_MCP_SESSION_TIMEOUT_S
                    async with asyncio.timeout(timeout):
                        session, replaced = await self._session_for(connection, request, phase_changed=set_phase)
                turn_session = handle.session = session
                if handle.stopped:
                    await session.cancel()
                request.replacement_session_id = session.session_id if replaced else None
                if session is not previous_session:
                    # Only a successful prompt write establishes attendance.
                    self._managed_unattended = True
                if attachment is None:
                    break
                phase = "discovery"
                assert registry is not None
                if session is previous_session:
                    # The agent listed this session's tools on an earlier turn.
                    registry.adopt_discovery(credential, attachment.bearer)
                deadline = asyncio.get_running_loop().time() + _MANAGED_MCP_DISCOVERY_TIMEOUT_S
                while not registry.is_discovered(attachment.bearer):
                    if not connection.alive:
                        discovery_outcome = "disconnected"
                        break
                    if asyncio.get_running_loop().time() >= deadline:
                        discovery_outcome = "timeout"
                        preserve_on_discovery_timeout = (
                            session is previous_session is self._session
                            and connection is self._connection
                            and self._managed_attachment is attachment
                            and registry.link_rejected(credential)
                            and (self.background_work_outstanding or self.native_followups_unsettled)
                        )
                        break
                    await asyncio.sleep(_MANAGED_MCP_DISCOVERY_POLL_S)
                if discovery_outcome is None:
                    break
                # Claude can leave a live adapter without a tool list. Replace
                # only an idle process, once, before config or prompt dispatch.
                # Keep the original single-use grant and Stop handle throughout.
                if (
                    self.spec.id != "claude" or reconnected or handle.stopped
                    or self._connection is not connection or self._session is not session
                    or self._managed_attachment is not attachment or self._late_managed_attachment is not None
                    or self.background_work_outstanding or session.late_followups_pending or self.result_work_pending
                    or registry.link_rejected(credential) or registry.resolve(credential) != attachment.bearer
                    or not registry.clear_discovery(attachment.bearer)
                ):
                    raise ManagedMcpError(_MANAGED_MCP_DISCOVERY_ERROR)
                logger.warning("Claude managed MCP discovery outcome=%s; reconnecting before dispatch.", discovery_outcome)
                reconnected = True
                discovery_outcome = None
                turn_session = handle.session = None
                request.replacement_session_id = None
                phase = "connection_start"
                await self._close_transport()
                if (
                    handle.stopped or self._managed_attachment is not attachment
                    or not registry.clear_discovery(attachment.bearer)
                ):
                    raise ManagedMcpError("Managed MCP grant is unavailable.")
                if (refusal := self._managed_entry_refusal(request)) is not None:
                    yield refusal
                    return
                await self._start(request, key)
            if replaced:
                prepend_stable_context(request)
            try:
                phase = "config"
                applied = await session.apply(
                    mode=request.mode, model=request.model, thinking=request.thinking_level,
                    require_selected_model=request.require_selected_model,
                )
            except ModelNotConfirmed:
                # Same outcome as ModeNotApplied below: the prompt never reached the agent.
                # prompt_not_sent makes the chat's Retry re-send the original request (here
                # the delegated task prompt) rather than "continue" a turn the agent never
                # saw, and the session id keeps that retry in this session.
                logger.warning("%s did not start the turn: the selected model was not confirmed.", self.spec.id)
                yield ResultEvent(
                    type="result",
                    is_error=True,
                    result=f"{self.spec.id} could not confirm the selected model; the turn did not run.",
                    session_id=session.session_id,
                    prompt_not_sent=True,
                )
                return
            except ModeNotApplied:
                # The chat asked for a mode the agent would not hold, so nothing runs. The session
                # id still goes out: the retry resumes this session rather than opening another.
                logger.warning("%s did not start the turn: the requested mode was not applied.", self.spec.id)
                yield ResultEvent(
                    type="result",
                    is_error=True,
                    result=f"{self.spec.id} could not set the requested mode; the turn did not run.",
                    session_id=session.session_id,
                    prompt_not_sent=True,
                )
                return
            for event in applied:
                yield self._seen(event)

            def defer_prompt(refused: StreamEvent | None = None) -> None:
                # Keep the session for the native drain. Close the grant before
                # yielding: background calls can arrive during the refusal.
                if attachment is not None:
                    assert registry is not None
                    if (
                        isinstance(refused, PromptNotStartedEvent) and refused.reason == "native_work_resumed"
                        and session.own_late_turn_open and self.late_turn_hook is not None
                        and registry.release_for_late_reply(credential, attachment.bearer)
                    ):
                        self._arm_late_managed_turn()
                    else:
                        registry.complete_linked_turn(credential, attachment.bearer, completed=False)
                    if (
                        isinstance(refused, PromptNotStartedEvent) and refused.reason == "scope_changed"
                        and session is not previous_session
                    ):
                        # Let finally disconnect the unclaimed session. Its
                        # native events must never drain into the new owner.
                        return
                self._managed_attachment = None

            phase = "prepare_prompt"
            if attachment is not None:
                if (refusal := self._managed_entry_refusal(request)) is not None:
                    defer_prompt(refusal)
                    yield refusal
                    return
            try:
                blocks = self._blocks(connection, request)
            except FileNotFoundError:
                if request.prompt_entry_check is None or not request.images:
                    raise
                defer_prompt()
                yield PromptNotStartedEvent(type="prompt_not_started", reason="missing_image")
                return

            def dispatch_prompt(write: Callable[[], None]) -> None:
                nonlocal phase, managed_started
                phase = "begin_execution"
                assert attachment is not None and registry is not None
                if (refusal := self._managed_entry_refusal(request)) is not None:
                    defer_prompt(refusal)
                    raise PromptDispatchRefused(refusal)
                if not registry.begin_execution(
                    attachment.bearer, unattended=request.unattended
                ):
                    raise ManagedMcpError("Managed MCP execution could not start.")
                managed_started = True
                try:
                    phase = "prompt"
                    write()
                    registry.watch_artifacts(attachment.bearer, session.artifact_saved)
                    self._managed_unattended = bool(request.unattended)
                except BaseException:
                    # A write error need not prove the peer received no bytes.
                    # Close the grant immediately and keep the normal error path.
                    registry.end_execution(attachment.bearer)
                    registry.revoke(attachment.bearer)
                    managed_started = False
                    raise
                if request.on_prompt_written is not None:
                    request.on_prompt_written()

            if attachment is None:
                register_handle(handle)
            try:
                phase = "prompt"
                prompt_started_wall = time.time()
                async with aclosing(session.prompt(
                    blocks,
                    display=request.visible_prompt,
                    dispatch=dispatch_prompt if attachment is not None else None,
                )) as stream:
                    async for event in stream:
                        if isinstance(event, ResultEvent):
                            stream_ended = True
                        if isinstance(event, ResultEvent) and attachment is not None and registry is not None:
                            completed = not event.is_error and not event.stopped
                            if attachment.on_turn_end is not None:
                                attachment.on_turn_end(completed)
                                notified = True
                            if connection.alive:
                                registry.complete_linked_turn(credential, attachment.bearer, completed=completed)
                            else:
                                # A crashed process has no session to reuse.
                                registry.revoke(attachment.bearer)
                            managed_started = False
                            managed_completed = True
                        yield self._seen(event)
                    stream_ended = True
            finally:
                handle.session = None
        except Exception as exc:
            # Any failure the adapter did not classify (open, config, image read, prompt)
            # gets a safe diagnosis, never raw adapter text on managed turns.
            connection = self._connection
            connection_alive = connection is not None and connection.alive
            # The chat error may be the only evidence left after log rotation.
            # Report only facts observed before dispatch, never adapter output.
            reason: str | None
            if discovery_outcome == "disconnected":
                reason = "The adapter disconnected during managed MCP discovery. The prompt was not sent."
            elif preserve_on_discovery_timeout:
                reason = (
                    "Managed MCP discovery timed out after a refused request. "
                    "The session was kept open for background work. The prompt was not sent."
                )
            elif discovery_outcome == "timeout":
                reason = "Managed MCP discovery timed out while the adapter was connected. The prompt was not sent."
            else:
                reason = _failure_reason(exc, provider=self.spec.id)
            if attachment is not None:
                if not reason and phase == "prompt" and isinstance(exc, RequestError):
                    reason = _prompt_error_reason(exc)
                    if (
                        not reason and self.spec.id == "opencode" and exc.code == -32603 and turn_session is not None
                        and await asyncio.to_thread(
                            _opencode_session_locked, turn_session.session_id, prompt_started_wall, time.time()
                        )
                    ):
                        reason = (
                            "OpenCode’s session database was locked. Check what finished, then "
                            "retry any remaining work once other OpenCode sessions are idle."
                        )
                    reason = reason or _unclassified_prompt_error(exc)
                diagnostics = ""
                if not _has_error_kind(exc):
                    diagnostics = " " + await _unclassified_failure_details(
                        exc,
                        connection=connection,
                        session_id=turn_session.session_id if turn_session is not None else "",
                        workspace_root=self.workspace_root,
                        phase=phase,
                        stream_ended=stream_ended,
                        connection_alive=connection_alive,
                    )
                logger.warning(
                    "%s managed MCP turn failed phase=%s outcome=%s error=%s elapsed_ms=%d connection_alive=%s "
                    "utc=%s rpc_code=%s reason=%s%s",
                    self.spec.id, phase,
                    discovery_outcome or ("timeout" if isinstance(exc, TimeoutError) else "error"),
                    _error_kind(exc),
                    int((time.monotonic() - started_at) * 1000),
                    str(connection_alive).lower(),
                    time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    _rpc_code(exc),
                    reason or "-",
                    diagnostics,
                )
                if preserve_on_discovery_timeout:
                    # The live session can still finish or drain its earlier work.
                    assert registry is not None
                    registry.revoke(attachment.bearer)
                    self._managed_attachment = None
                else:
                    await self.disconnect()
            elif isinstance(exc, RequestError) and exc.code == _ACP_AUTH_REQUIRED:
                logger.warning("%s turn failed: authentication required", self.spec.id)
            else:
                logger.exception("%s turn failed", self.spec.id)
            unsent = phase not in _PROMPT_PHASES
            # A failure after the final answer had streamed is a warning, not a
            # discarded turn. Only a complete native answer (Claude's end_turn
            # or a successful result marker written for this prompt) qualifies;
            # a partial stream stays the ordinary error path.
            streamed_answer = (
                turn_session.streamed_answer
                if phase == "prompt" and turn_session is not None and not unsent
                else ""
            )
            if streamed_answer.strip():
                tail = await asyncio.to_thread(
                    claude_sessions.session_turn_tail,
                    turn_session.session_id if turn_session is not None else "",
                    str(self.workspace_root),
                )
                complete = True
                if tail.found and not (
                    tail.result_subtype or tail.terminal_reason or tail.stop_reason
                ):
                    complete = False
                if prompt_started_wall and tail.assistant_timestamp:
                    started_iso = time.strftime(
                        "%Y-%m-%dT%H:%M:%S", time.gmtime(prompt_started_wall)
                    )
                    if tail.assistant_timestamp[:19] < started_iso:
                        complete = False
                if tail.result_subtype and tail.result_subtype != "success":
                    complete = False
                if tail.terminal_reason and tail.terminal_reason != "completed":
                    complete = False
                if tail.stop_reason and tail.stop_reason != "end_turn":
                    complete = False
                if tail.hook_prevented:
                    complete = False
                if complete and turn_session is not None:
                    warning = _after_answer_warning(
                        self.spec.id,
                        reason or (
                            _prompt_error_reason(exc) or _unclassified_prompt_error(exc)
                            if phase == "prompt" and isinstance(exc, RequestError)
                            else None
                        ),
                    )
                    kept = ResultEvent(
                        type="result",
                        result=streamed_answer,
                        session_id=turn_session.session_id,
                        final_text=streamed_answer,
                        warning=warning,
                    )
                    turn_session.journal_result(kept)
                    yield kept
                    return
            network = unsent and await self._network_unavailable(exc, request, connection_alive=connection_alive)
            if network:
                logger.warning(
                    "%s turn did not start: the provider endpoint is unreachable (phase=%s).", self.spec.id, phase,
                )
            yield ResultEvent(
                type="result",
                is_error=True,
                result=(
                    f"{self.spec.id} could not reach its provider: the network is unavailable. The turn did not run."
                    if network else " ".join(filter(None, (
                        f"{self.spec.id} could not complete the turn.",
                        reason,
                    )))
                ),
                prompt_not_sent=unsent,
                network_unavailable=network,
                retryable_setup_auth=(
                    self.auth_required_may_timeout and unsent and discovery_outcome is None
                    and isinstance(exc, RequestError)
                    and exc.code == _ACP_AUTH_REQUIRED
                ),
            )
        finally:
            handle.session = None  # Also detach on early exits from setup.
            register_handle(None)
            if attachment is not None and registry is not None:
                if not notified and attachment.on_turn_end is not None:
                    attachment.on_turn_end(False)
                if managed_started:
                    registry.end_execution(attachment.bearer)
                registry.revoke(attachment.bearer)
                if self._managed_attachment is attachment:
                    if managed_completed:
                        self._managed_attachment = None
                    else:
                        await self.disconnect()

    async def _network_unavailable(
        self, exc: BaseException, request: AgentRequest, *, connection_alive: bool,
    ) -> bool:
        """Whether a failure before the prompt was sent came from the network.

        Only a failure that names a network cause, or names none, is a
        candidate; the provider's endpoint is then probed (`reachability`).
        An endpoint that answers means the failure was local (a refused MCP
        server or proxy, a stalled CLI), so it is not retried as a network
        one. With no known endpoint, a named cause decides alone and an
        unnamed one is never a network failure.
        """
        cause = pre_agent_failure_cause(exc, connection_alive=connection_alive)
        if cause == "other":
            return False
        try:
            # The agent's own environment: a request or spawn env can point it
            # at a gateway, which the public host says nothing about.
            env = {**os.environ, **self.spec.env, **self.process_env(request)}
            reachable = await reachability.provider_reachable(self.spec.id, request.model, env=env)
        except Exception:  # noqa: BLE001 — the probe is advisory; the turn already failed
            logger.exception("%s reachability probe failed", self.spec.id)
            reachable = None
        if reachable is None:
            return cause == "network"
        return reachable is False

    def _managed_entry_refusal(self, request: AgentRequest) -> StreamEvent | None:
        if request.prompt_entry_check is not None:
            if (refusal := request.prompt_entry_check()) is not None:
                return refusal
        # Background shells and subagents do not hold a turn: the agent takes a
        # new prompt while they run. Only its own late turn, or late events the
        # host has not consumed yet, must settle before the prompt is written.
        session = self._session
        if not ((session is not None and session.own_late_turn_open) or (
            self.idle_checkpoint_hook is not None and self.native_followups_unsettled
        )):
            return None
        if request.prompt_entry_check is not None:
            return PromptNotStartedEvent(type="prompt_not_started", reason="native_work_resumed")
        return ResultEvent(
            type="result", is_error=True,
            result="Managed MCP cannot start another turn while the agent's own reply is still running.",
        )

    def _seen(self, event: StreamEvent) -> StreamEvent:
        self._last_activity = time.monotonic()
        return event

    async def _start(self, request: AgentRequest, key: tuple[bool, str, str, tuple[str, ...]]) -> None:
        self._client.connection = None
        extra_args = key[-1]
        self._connection = await AcpConnection.open(
            replace(self.spec, args=self.spec.args + extra_args) if extra_args else self.spec,
            cwd=self.workspace_root,
            env=type(self).process_env(request),
            client=self._client,
            **({"guarded_prompts": True} if request.managed_mcp is not None else {}),
        )
        self._client.connection = self._connection
        self._key = key
        attachment = request.managed_mcp
        if attachment is not None and attachment.registry is not None:
            self._mcp_link = (attachment.registry, secrets.token_urlsafe(36))
        self._exit_watch = asyncio.create_task(self._report_exit(self._connection))

    async def _report_exit(self, connection: AcpConnection) -> None:
        """Clear native round tracking and publish zero counts when the connection exits."""
        await connection.wait_exited()
        if self._connection is connection:
            if self._session is not None:
                self._session.on_agent_exit()
                self._session.finish_late_reader()
            self._shells_changed()

    async def _session_for(
        self, connection: AcpConnection, request: AgentRequest,
        phase_changed: Callable[[str], None] | None = None,
    ) -> tuple[AcpSession, bool]:
        resume = request.resume_session
        meta = self.session_meta(request)
        session = self._session
        if session is not None and resume and session.session_id == resume:
            # A changed ``_meta`` takes effect by reloading the same session, but
            # never under an open late turn or a workflow reader: wait for a later prompt.
            if session.meta_key == json.dumps(meta, sort_keys=True):
                return session, False
            if session.late_turn_open or session.workflow_open:
                return session, False
            if request.managed_mcp is not None:
                logger.info("Reloading %s managed MCP session: options changed", self.spec.id)
            else:
                logger.info("Reloading %s session %s: options changed", self.spec.id, resume)
        await self._close_session()
        broker = PermissionBroker(lambda _event: None, adapter=self.spec.permission_adapter)
        self._client.broker = broker
        linked = linked_repo_of(request)
        try:
            opened, replaced = await AcpSession.open(
                connection,
                self.spec,
                cwd=self.workspace_root,
                resume=resume,
                additional_dirs=[linked] if linked else [],
                journal_dir=_runtime_dir(self.config),
                broker=broker,
                session_meta=meta,
                managed_mcp=self._process_attachment(request),
                phase_changed=phase_changed,
            )
        except BaseException:
            # The old session is already closed; unwire the broker so the client does
            # not route updates or permission requests to a session that never opened.
            broker.cancel_all()
            self._client.broker = None
            raise
        opened.continuation_hook = self._continuation_notice
        opened.late_turn_hook = self._arm_late_managed_turn
        opened.late_turn_close_hook = self._close_late_managed_turn
        opened.shells_hook = self._shells_changed
        self._session = opened
        self._broker = broker
        self._client.session = opened
        if request.managed_mcp is not None and self.idle_checkpoint_hook is not None:
            def settled() -> None:
                hook = self.idle_checkpoint_hook
                if self._session is opened and connection.alive and hook is not None:
                    hook()

            opened._set_idle_checkpoint_hook(settled)
        return opened, replaced

    def _process_attachment(self, request: AgentRequest) -> ManagedMcpAttachment | None:
        """The turn's attachment as the agent process sees it: with the process's fixed credential."""
        attachment = request.managed_mcp
        if attachment is None or self._mcp_link is None:
            return attachment
        return replace(attachment, bearer=self._mcp_link[1])

    def agent_accepts_images(self) -> bool | None:
        # The agent-level promptCapabilities from its initialize response: it covers the whole
        # session, not a model. Nothing connected, or no boolean stated, is None.
        connection = self._connection
        if connection is None:
            return None
        prompt_caps = connection.agent_capabilities.get("promptCapabilities")
        if not isinstance(prompt_caps, Mapping):
            return None
        value = prompt_caps.get("image")
        return value if isinstance(value, bool) else None

    def _blocks(self, connection: AcpConnection, request: AgentRequest) -> list[dict[str, Any]]:
        prompt_caps = connection.agent_capabilities.get("promptCapabilities")
        slash = native_slash_prompt(request) if self.spec.slash_capsule_as_block and not request.compact else None
        if slash is not None:
            command, capsule = slash
            blocks: list[dict[str, Any]] = [
                {"type": "text", "text": build_prompt(replace(request, prompt=command))},
                _capsule_block(capsule, embedded=isinstance(prompt_caps, dict) and prompt_caps.get("embeddedContext") is True),
            ]
        else:
            text = COMPACT_COMMAND if request.compact else build_prompt(request)
            blocks = [{"type": "text", "text": text}]
        accepts_images = isinstance(prompt_caps, dict) and prompt_caps.get("image") is True
        if request.images and accepts_images and not request.compact:
            for image in request.images:
                blocks.append({
                    "type": "image",
                    "mimeType": image.mime_type,
                    "data": base64.b64encode(image.path.read_bytes()).decode("ascii"),
                })
        return blocks

    # -- host seams --------------------------------------------------------------

    @property
    def current_session_id(self) -> str | None:
        session = self._session
        return session.session_id if session is not None else None

    @property
    def response_session_id(self) -> str:
        return self.current_session_id or ""

    @property
    def is_connected(self) -> bool:
        connection = self._connection
        return connection is not None and connection.alive

    @property
    def cli_connected(self) -> bool:
        connection = self._connection
        return connection is None or connection.alive

    @property
    def can_drain(self) -> bool:
        return self._session is not None and self.is_connected

    # The host's hook for a continuation's notice (set through ProviderService); see AcpSession.
    continuation_hook: Callable[[list[Any]], str | None] | None = None

    def _continuation_notice(self, ended: list[Any]) -> str | None:
        hook = self.continuation_hook
        return hook(ended) if hook is not None else None

    def _shells_changed(self) -> None:
        hook = self.shells_hook
        if hook is not None:
            hook()

    def _arm_late_managed_turn(self) -> None:
        if self._late_managed_attachment is not None:
            self._close_late_managed_turn()
        hook = self.late_turn_hook
        link = self._mcp_link
        if hook is None or link is None:
            return
        registry, credential = link
        # Issuing a fresh grant supersedes the current one. Wait for the
        # guarded refusal to relinquish a pending foreground grant first.
        if self._managed_attachment is not None and registry.resolve(credential) == self._managed_attachment.bearer:
            return
        attachment = hook()
        if attachment is None:
            return
        attachment_registry = attachment.registry
        if attachment_registry is None or attachment_registry is not registry:
            if attachment_registry is not None:
                attachment_registry.revoke(attachment.bearer)
            return
        if not attachment_registry.begin_late_execution(
            credential, attachment.bearer, unattended=self._managed_unattended,
        ):
            attachment_registry.revoke(attachment.bearer)
            return
        self._late_managed_attachment = attachment
        if self._session is not None:
            registry.watch_artifacts(attachment.bearer, self._session.artifact_saved)

    def _close_late_managed_turn(self) -> None:
        attachment, self._late_managed_attachment = self._late_managed_attachment, None
        link = self._mcp_link
        if attachment is None or link is None:
            if attachment is not None and attachment.registry is not None:
                attachment.registry.revoke(attachment.bearer)
            return
        link_registry, credential = link
        attachment_registry = attachment.registry
        if attachment_registry is not None and attachment_registry is link_registry:
            attachment_registry.finish_late_execution(credential, attachment.bearer)
        elif attachment_registry is not None:
            attachment_registry.revoke(attachment.bearer)

    @property
    def late_managed_attachment(self) -> ManagedMcpAttachment | None:
        return self._late_managed_attachment

    @property
    def late_turn_open(self) -> bool:
        session = self._session
        # Between Monitor updates the foreground handle is gone. Stop must
        # still reach the session through the background cancellation path.
        return session is not None and (session.late_turn_open or session.monitor_open)

    @property
    def running_shells(self) -> int:
        # A dead agent process runs no shells we can still see end: count none rather than a stale set.
        session = self._session
        if session is None or not self.is_connected:
            return 0
        return session.running_shells

    @property
    def running_agents(self) -> int:
        session = self._session
        if session is None or not self.is_connected:
            return 0
        return session.running_agents

    async def abort_session(self, session_id: str) -> ResultEvent | None:
        """Cancel the live session's turn, late turns included (Stop on a background chat)."""
        session = self._session
        if session is None or session.session_id != session_id:
            return None
        return await session.cancel()

    @property
    def background_work_outstanding(self) -> bool:
        session = self._session
        return session is not None and (session.late_turn_open or session.background_shells_running)

    @property
    def result_work_pending(self) -> bool:
        session = self._session
        return session is not None and session.result_work_pending

    @property
    def native_followups_unsettled(self) -> bool:
        session = self._session
        return session is not None and self.is_connected and session.late_followups_pending

    @property
    def quiet_turn(self) -> QuietTurn | None:
        session = self._session
        return session.quiet_turn if session is not None else None

    @property
    def seconds_since_activity(self) -> float:
        if self._last_activity is None:
            return math.inf
        return time.monotonic() - self._last_activity

    async def drain_events(self) -> AsyncGenerator[StreamEvent, None]:
        session = self._session
        if session is None:
            return
        async with aclosing(session.late_events()) as events:
            async for event in events:
                yield self._seen(event)

    def has_permission_request(self, request_id: str, session_id: str = "") -> bool:
        broker = self._broker
        return broker is not None and broker.has(request_id, session_id)

    def pending_permission_requests(self) -> list[PermissionRequestEvent]:
        broker = self._broker
        return broker.pending_events() if broker is not None else []

    def permission_request_session(self, request_id: str) -> str:
        broker = self._broker
        return broker.session_of(request_id) if broker is not None else ""

    async def respond_permission(
        self, request_id: str, approved: bool, reason: str = "", *,
        session_id: str = "",
    ) -> QuestionResponseResult:
        broker = self._broker
        if broker is None:
            return QuestionResponseResult(ok=True, already_resolved=True)
        return broker.respond(request_id, approved, session_id=session_id)

    async def _close_session(self) -> None:
        # Slots are cleared before any await: a concurrent caller sees no session.
        session, self._session = self._session, None
        broker, self._broker = self._broker, None
        self._client.session = None
        self._client.broker = None
        if broker is not None:
            broker.cancel_all()
        if session is not None:
            with contextlib.suppress(Exception):
                await session.close()

    async def disconnect(self) -> None:
        attachment, self._managed_attachment = self._managed_attachment, None
        if attachment is not None and attachment.registry is not None:
            attachment.registry.end_execution(attachment.bearer)
            attachment.registry.revoke(attachment.bearer)
        late, self._late_managed_attachment = self._late_managed_attachment, None
        if late is not None and late.registry is not None:
            late.registry.revoke(late.bearer)
        await self._close_transport()

    async def _close_transport(self) -> None:
        """Retire the process credential before awaiting any session cleanup."""
        link, self._mcp_link = self._mcp_link, None
        if link is not None:
            link[0].unlink(link[1])
        watch, self._exit_watch = self._exit_watch, None
        if watch is not None:
            watch.cancel()
        connection, self._connection = self._connection, None
        self._key = None
        self._client.connection = None
        try:
            await self._close_session()
        finally:
            if connection is not None:
                await connection.close()

    # -- persisted sessions ----------------------------------------------------

    @classmethod
    async def delete_session(
        cls, workspace_root: Path, session_id: str, *, runtime_root: Path
    ) -> bool | None:
        """Remove the session journal only; the agent is not spawned here.

        An adapter whose agent keeps its own copy of the session overrides this to ask the
        agent too (OpenCode does, and spawns the agent only when a journal exists to remove).
        """
        path = journal_file(runtime_root, cls.spec.id, session_id)
        try:
            path.unlink()
        except FileNotFoundError:
            return None
        return True

    @classmethod
    async def read_thread(
        cls, workspace_root: Path, session_id: str, *, runtime_root: Path
    ) -> dict[str, Any]:
        # Returned as {"acp_journal": rows}; the transcript renders it through
        # ``transcript_service._render_acp_journal``.
        path = journal_file(runtime_root, cls.spec.id, session_id)
        if not path.exists():
            return {}
        return {"acp_journal": SessionJournal.read(path)}

    # -- model catalog ---------------------------------------------------------------

    @classmethod
    def invalidate_model_catalog(cls) -> None:
        invalidate_acp_catalog(cls.spec.id)

    @classmethod
    def model_catalog_epoch(cls) -> int:
        return acp_catalog_epoch(cls.spec.id)

    @classmethod
    def register_model_catalog_mutation(cls, task: asyncio.Task[Any]) -> None:
        register_catalog_logout(cls.spec.id, task)

    @classmethod
    def unregister_model_catalog_mutation(cls, task: asyncio.Task[Any]) -> None:
        unregister_catalog_logout(cls.spec.id, task)

    @classmethod
    async def wait_for_model_catalog_mutations(cls) -> bool:
        return await wait_for_catalog_logouts(cls.spec.id)

    @classmethod
    async def model_catalog(
        cls, workspace_root: Path, *, force: bool = False
    ) -> list[dict[str, Any]]:
        """Models the agent offers in ``workspace_root``; ``[]`` when no probe ever succeeded.

        Runs on the catalog route only, never on status polls. Successful results are
        cached per (agent, workspace) for ``_CATALOG_TTL_S``; ``force`` bypasses the
        cache. Concurrent reads for the same agent and workspace share an active probe.
        A failed refresh serves the last good cached rows instead of emptying the picker.
        """
        key = (cls.spec.id, str(workspace_root))
        try:
            async with asyncio.timeout(_CATALOG_REQUEST_TIMEOUT_S):
                while await wait_for_catalog_logouts(cls.spec.id):
                    epoch = acp_catalog_epoch(cls.spec.id)
                    active = _catalog_probes.get(key)
                    if active is None:
                        cached = _catalog_cache.get(key)
                        if not force and cached is not None and time.monotonic() - cached[0] < _CATALOG_TTL_S:
                            return [dict(row) for row in cached[1]]
                        refused = _catalog_refused.get(key)
                        if (
                            not force and refused is not None
                            and time.monotonic() - refused[0] < _CATALOG_REFUSED_TTL_S
                            and refused[1] == _binary_stamp(cls.spec.binary)
                        ):
                            return [dict(row) for row in cached[1]] if cached is not None else []
                        task = asyncio.create_task(cls._refresh_catalog(key, epoch))
                        _catalog_probes[key] = (epoch, task)
                        probe_epoch = epoch
                    else:
                        probe_epoch, task = active
                    rows = await asyncio.shield(task)
                    if epoch == probe_epoch:
                        if epoch != acp_catalog_epoch(cls.spec.id):
                            return []
                        if rows is not None:
                            return [dict(row) for row in rows]
                        cached = _catalog_cache.get(key)
                        return [dict(row) for row in cached[1]] if cached is not None else []
                    # A request from a newer epoch waits for the old probe's cleanup, then
                    # checks the logout gate again before opening another provider session.
                logger.warning("%s model catalog skipped while logout is still running.", cls.spec.id)
        except TimeoutError:
            logger.warning("%s model catalog request timed out.", cls.spec.id)
        return []

    @classmethod
    async def _refresh_catalog(
        cls, key: tuple[str, str], epoch: int
    ) -> list[dict[str, Any]] | None:
        # Read before the probe, so an update during it is not mistaken for the refused binary.
        stamp = _binary_stamp(cls.spec.binary)
        try:
            try:
                rows = await cls._probe_catalog(Path(key[1]))
            except TimeoutError:
                # One adapter that answers initialize and then stalls must not hold /api/models.
                logger.warning(
                    "%s model catalog probe timed out after %gs.", cls.spec.id, _CATALOG_PROBE_TIMEOUT_S
                )
                return None
            except Exception as exc:  # noqa: BLE001 — a failed probe serves the last good rows
                # The adapter's error text stays out of the log, as in the turn path.
                logger.warning("%s model catalog probe failed (%s).", cls.spec.id, type(exc).__name__)
                if isinstance(exc, AgentVersionError) and epoch == acp_catalog_epoch(cls.spec.id):
                    _catalog_refused[key] = (time.monotonic(), stamp)
                return None
            if epoch != acp_catalog_epoch(cls.spec.id):
                return None
            _catalog_refused.pop(key, None)
            _catalog_cache[key] = (time.monotonic(), rows)
            return rows
        finally:
            _catalog_probes.pop(key, None)

    @classmethod
    async def _probe_catalog(cls, workspace_root: Path) -> list[dict[str, Any]]:
        connection: AcpConnection | None = None
        try:
            async with asyncio.timeout(_CATALOG_PROBE_TIMEOUT_S):
                connection = await AcpConnection.open(
                    cls.spec, cwd=workspace_root, env=cls.spawn_env(), client=AgentClient()  # type: ignore[abstract]
                )
                # No prompt is sent, so the session's journal file is never written.
                session, _replaced = await AcpSession.open(
                    connection,
                    cls.spec,
                    cwd=workspace_root,
                    resume=None,
                    additional_dirs=[],
                    journal_dir=workspace_root,
                    broker=PermissionBroker(lambda _event: None),
                    session_meta={},
                )
            try:
                return _catalog_rows(cls.spec, session.config_options)
            finally:
                # The probe session is removed from the user's CLI history; a failure
                # to remove it must not discard the catalog already read.
                try:
                    async with asyncio.timeout(_CATALOG_DISCARD_TIMEOUT_S):
                        await session.discard()
                except TimeoutError:
                    logger.warning("%s model catalog session did not close in time.", cls.spec.id)
        finally:
            if connection is not None:
                await connection.close()
