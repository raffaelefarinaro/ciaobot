"""Real ACP agent specs and the provider classes that run them (#3138, #3139).

Every agent Ciaobot runs over ACP has one ``AgentSpec`` here and one ``AcpProvider`` subclass that
sets it. The ``claude`` provider runs ``claude-agent-acp``. Ciaobot's disable options (the trim
layer, the workspace's extra denies and the claude.ai connectors switch) reach the adapter as
``_meta.claudeCode.options``, which the adapter applies to the CLI. Everything else
the CLI owns, so nothing else is sent.

Login stays in the CLI: ``codex_auth_command`` only builds the command the Settings terminal
runs, and Ciaobot never reads or stores the credentials it writes.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import shlex
from collections.abc import Mapping
from fnmatch import fnmatchcase
from pathlib import Path
from types import MappingProxyType
from typing import Any

from acp.exceptions import RequestError

from ciao import claude_sessions
from ciao.claude_trim import claude_settings_layer
from ciao.models import AgentRequest, StreamEvent
from ciao.providers.acp import workflows
from ciao.providers.acp.connection import AcpConnection, AgentStartError, AgentVersionError
from ciao.providers.acp.normalize import UpdateNormalizer, child_tool_id
from ciao.providers.acp.permissions import PermissionDetails, permission_details
from ciao.providers.acp.provider import AcpProvider, AgentClient
from ciao.providers.acp.spec import AgentSpec, ModeChoice, VersionGate
from ciao.providers.base import CleanupTimedOut
from ciao.opencode_cli import (
    OPENCODE_V2_REQUIRED,
    cached_opencode_version,
    opencode_start_supported,
)
from ciao.tool_path import resolve_tool

logger = logging.getLogger(__name__)

CLAUDE = AgentSpec(
    id="claude",
    binary="claude-agent-acp",
    # CLAUDE_CODE_DISABLE_CRON removes the cron tools and stops durable jobs in a project's
    # .claude/scheduled_tasks.json from firing; the loop family is denied in claude_trim.py.
    env={
        "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1",
        "CLAUDE_CODE_DISABLE_ARTIFACT": "1",
        "CLAUDE_CODE_DISABLE_CRON": "1",
    },
    # The claude.ai connectors switch travels only in _meta.claudeCode.options.env (see below).
    unset_env=("ENABLE_CLAUDEAI_MCP_SERVERS",),
    # Background shells: the adapter then sends `terminal_exit` when a background Bash ends.
    client_meta={"terminal_output_delta": True},
    # Each subagent is a child session with a real start and end, resumes (SendMessage) included
    # (see "Background subagents per provider" in docs/ARCHITECTURE.md).
    subagent_sessions=True,
    continues_after_shell=True,
    marks_own_turn_end=True,
    modes={
        "plan": (ModeChoice("mode", ("plan",)),),
        "normal": (ModeChoice("mode", ("default",)),),
        "auto": (ModeChoice("mode", ("auto", "acceptEdits")),),
        "bypass": (ModeChoice("mode", ("bypassPermissions",)),),
    },
    model_config_id="model",
    thought_config_id="effort",
    slash_capsule_as_block=True,
)

# A one-shot call has no tools, no skills, no setting sources and no MCP servers.
CLAUDE_ONESHOT_OPTIONS: Mapping[str, Any] = MappingProxyType({
    "tools": [],
    "skills": [],
    "settingSources": [],
    "strictMcpConfig": True,
})

_CONNECTORS_ENV_KEY = "ENABLE_CLAUDEAI_MCP_SERVERS"
_CONNECTORS_OFF_ENV = {_CONNECTORS_ENV_KEY: "false"}


def _claude_has_managed_input(request: AgentRequest) -> bool:
    # Headless Claude's AskUserQuestion interrupts and resumes on a new turn.
    # Only replace it where the chat host can retain a managed form at turn end.
    # Never apply this rule to a provider waiting for an in-turn tool result.
    attachment = request.managed_mcp
    if (
        request.provider != "claude" or request.mode not in ("normal", "auto", "bypass")
        or request.compact or request.unattended or attachment is None
        or attachment.registry is None or attachment.on_turn_end is None
    ):
        return False
    return not any(
        fnmatchcase("mcp__ciaobot", rule) or fnmatchcase("mcp__ciaobot__request_input", rule)
        for rule in request.disallowed_tools
    )


def claude_session_options(request: AgentRequest) -> dict[str, Any]:
    """The ``_meta.claudeCode.options`` dict for a chat: its disable options only.

    - ``disallowedTools``: the request's denies (trim tool and skill denies, then the
      workspace's extra denies, in that order), then any redundant question tool.
    - ``settings``: the trim layer as an object. A string would be read by the adapter as a
      file path relative to the working directory.
    - ``env``: ``ENABLE_CLAUDEAI_MCP_SERVERS=false`` only when the chat's connectors are off.

    An option with no value is left out, so an unchanged chat sends the same dict every turn.
    """
    options: dict[str, Any] = {}
    denied = list(request.disallowed_tools)
    if "AskUserQuestion" not in denied and _claude_has_managed_input(request):
        denied.append("AskUserQuestion")
    if denied:
        options["disallowedTools"] = denied
    settings = (
        request.claude_settings
        if request.claude_settings is not None
        else claude_settings_layer({})
    )
    if settings:
        options["settings"] = dict(settings)
    if request.extra_env.get("ENABLE_CLAUDEAI_MCP_SERVERS") == "false":
        options["env"] = dict(_CONNECTORS_OFF_ENV)
    return options


def _claude_cli_env() -> dict[str, str]:
    """Point the adapter at the user's own ``claude``, and its login, when one resolves."""
    from ciao.adapter_install import absolute_executable
    from ciao.setup_status import claude_cli_path

    path = absolute_executable(claude_cli_path() or None)
    return {"CLAUDE_CODE_EXECUTABLE": path} if path else {}


class ClaudeAcpProvider(AcpProvider):
    spec = CLAUDE

    def session_meta(self, request: AgentRequest) -> dict[str, Any]:
        """Ciaobot's disable options for this chat, as ``_meta`` on session/new, load and resume."""
        return {"claudeCode": {"options": claude_session_options(request)}}

    @classmethod
    def oneshot_meta(cls) -> dict[str, Any]:
        return {"claudeCode": {"options": dict(CLAUDE_ONESHOT_OPTIONS)}}

    @classmethod
    def spawn_env(cls) -> dict[str, str]:
        """The user's own ``claude`` as ``CLAUDE_CODE_EXECUTABLE``, when one resolves.

        Credentials are not added here: the engine environment already reaches the adapter, and
        the CLI handles its own login.
        """
        return _claude_cli_env()

    @classmethod
    def process_env(cls, request: AgentRequest) -> dict[str, str]:
        # The connectors switch travels only in _meta.claudeCode.options.env. A process
        # env value would outlive a reload, since the connection is reused across it.
        env = super().process_env(request)
        env.pop(_CONNECTORS_ENV_KEY, None)
        return env

    @classmethod
    async def read_thread(
        cls, workspace_root: Path, session_id: str, *, runtime_root: Path
    ) -> dict[str, Any]:
        thread = await super().read_thread(workspace_root, session_id, runtime_root=runtime_root)
        if rows := thread.get("acp_journal"):
            thread["acp_journal"] = await asyncio.to_thread(workflows.history_rows, workspace_root, session_id, rows)
        return thread

    @classmethod
    async def delete_session(
        cls, workspace_root: Path, session_id: str, *, runtime_root: Path
    ) -> bool | None:
        # The ACP journal and the CLI's own session file both go. Either one deleting counts.
        journal = await super().delete_session(workspace_root, session_id, runtime_root=runtime_root)
        try:
            # A git subprocess and file removal: run in a worker thread, not on the event loop.
            cli_file = await asyncio.to_thread(
                claude_sessions.delete_session_file, session_id, str(workspace_root)
            )
        except OSError:
            # Neither the id nor the OSError text is logged: the id comes from the adapter, and
            # the error text carries the path.
            logger.warning("Could not delete a Claude session file; it was left in place.")
            cli_file = False
        return True if (journal or cli_file) else None


def claude_auth_command(*, device_auth: bool = False) -> list[str]:
    """The interactive Claude Code login, as argv. ``device_auth`` has no Claude equivalent."""
    del device_auth
    from ciao.setup_status import claude_cli_path

    binary = claude_cli_path()
    if not binary:
        raise FileNotFoundError("Claude CLI not found")
    return [binary, "auth", "login"]


_AGY_MCP_ARGUMENT_CHARS = 4096
AGY_REQUIRED = "Update Antigravity CLI to 1.6.0 or newer with `agy update`."


def agy_supported(version: str) -> bool:
    # Earlier builds could lose background replies or ignore saved permission rules.
    return bool(re.fullmatch(r"[0-9]{1,5}(?:\.[0-9]{1,5}){2}", version)) and (
        tuple(map(int, version.split("."))) >= (1, 6, 0)
    )


def _agy_permission(call: Mapping[str, Any]) -> PermissionDetails | None:
    """AGY reports both shell commands and MCP calls as ACP execute operations."""
    name = call.get("name")
    raw = call.get("rawInput")
    if name not in ("run_command", "call_mcp_tool"):
        return permission_details(call)
    if not isinstance(raw, Mapping) or "command" in raw or "cwd" in raw:
        return None
    if name == "run_command":
        normalized = {"command": raw.get("CommandLine")}
        if "Cwd" in raw:
            normalized["cwd"] = raw["Cwd"]
        return permission_details({**call, "kind": "execute", "rawInput": normalized})

    server, tool, args = raw.get("ServerName"), raw.get("ToolName"), raw.get("Arguments")
    if not all(isinstance(s, str) and re.fullmatch(r"[\w.-]{1,128}", s) for s in (server, tool)):
        return None
    if not isinstance(args, dict) or "CommandLine" in raw:
        return None
    summary = json.dumps(args, separators=(",", ":"))
    if len(summary) > _AGY_MCP_ARGUMENT_CHARS:
        return None
    return PermissionDetails(f"{server}/{tool}", summary)


def _agy_tool_update(update: dict[str, Any]) -> str | None:
    """AGY multiplexes child tools on the parent session as <child-id>:call_<id>."""
    name = update.get("name")
    raw = update.get("rawInput")
    if name == "invoke_subagent":
        update["name"] = "Agent"
        if isinstance(raw, Mapping):
            update["rawInput"] = {"description": raw.get("Role"), "subagent_type": raw.get("TypeName")}
    elif name == "run_command":
        details = _agy_permission(update)
        if details:
            update["rawInput"] = {"command": details.tool_input, "cwd": details.shell_cwd}
        output = update.get("rawOutput")
        if isinstance(output, Mapping) and "exit_code" in output:
            update["rawOutput"] = {**output, "metadata": {"exit": output["exit_code"]}}
    elif name == "call_mcp_tool":
        details = _agy_permission(update)
        update["kind"] = "other"
        if details:
            update["name"] = details.title
        # Only the action is needed for saved schedules and artifacts.
        args = raw.get("Arguments") if isinstance(raw, Mapping) else None
        action = args.get("action") if isinstance(args, Mapping) else None
        update["rawInput"] = {"action": action} if action in ("create", "update", "publish") else {}
    call_id = update.get("toolCallId")
    if isinstance(call_id, str) and ":call_" in call_id:
        return child_tool_id(call_id.partition(":call_")[0])
    return None


AGY = AgentSpec(
    id="agy",
    binary="agy",
    # AGY requires separate workers for client-supplied HTTP MCP servers.
    args=("acp", "--process-per-session", "--disable-telemetry"),
    bypass_args=("--dangerously-skip-permissions",),
    permission_adapter=_agy_permission,
    tool_update=_agy_tool_update,
    # Require the running ACP server itself to identify its version.
    version_gate=VersionGate(supported=agy_supported, refusal=AGY_REQUIRED, probe=lambda _: ""),
    modes={
        "plan": (ModeChoice("mode", ("plan",)),),
        "normal": (ModeChoice("mode", ("default",)),),
        "auto": (ModeChoice("mode", ("auto",)),),
        # The process flag supplies approval; clear any plan mode saved on the session.
        "bypass": (ModeChoice("mode", ("default",)),),
    },
    model_config_id="model",
    thought_config_id="thought_level",
)


class AgyAcpProvider(AcpProvider):
    spec = AGY


def agy_auth_command(*, device_auth: bool = False) -> list[str]:
    """Antigravity handles its Google login in the terminal."""
    binary = resolve_tool("agy")
    if not binary:
        raise FileNotFoundError("Antigravity CLI not found")
    return [binary, "acp", "--login"]


_CODEX_SHELL = re.compile(r"(?:/(?:[^\s/]+/)*)?(?:bash|zsh|sh)\s+-l?c\s")


def _codex_tool_update(update: dict[str, Any]) -> str | None:
    """Show the command the model wrote, not the ``/bin/zsh -lc '...'`` line codex-acp 2.16+ sends.

    For activity rows only. An approval card does not pass here: it shows the exact line that runs.
    """
    raw = update.get("rawInput")
    command = raw.get("command") if isinstance(raw, Mapping) else None
    if isinstance(raw, Mapping) and isinstance(command, str) and _CODEX_SHELL.match(command):
        try:
            argv = shlex.split(command)
        except ValueError:
            return None
        if len(argv) == 3:
            update["rawInput"] = {**raw, "command": argv[2]}
    return None


CODEX = AgentSpec(
    id="codex",
    binary="codex-acp",
    env={},  # CODEX_PATH is the user's own codex, added by CodexAcpProvider.spawn_env.
    # No subagents opt-in yet: codex-acp offers it, but no live Codex turn confirmed it (see
    # "Background subagents per provider" in docs/ARCHITECTURE.md).
    client_meta={},
    # codex-acp reports its sign-in state as an unprefixed ``auth/status_update`` (see CodexAcpProvider.ext_update).
    extension_notifications=("auth/status_update",),
    tool_update=_codex_tool_update,
    modes={
        "plan": (
            ModeChoice("mode", ("read-only",)),
            ModeChoice("collaboration_mode", ("plan",)),
        ),
        "normal": (
            ModeChoice("mode", ("workspace-write",)),
            ModeChoice("collaboration_mode", ("default",)),
        ),
        "auto": (
            ModeChoice("mode", ("agent",)),
            ModeChoice("collaboration_mode", ("default",)),
        ),
        "bypass": (
            ModeChoice("mode", ("agent-full-access",)),
            ModeChoice("collaboration_mode", ("default",)),
        ),
    },
    model_config_id="model",
    thought_config_id="reasoning_effort",
)


class CodexAcpProvider(AcpProvider):
    spec = CODEX

    def ext_update(
        self, normalizer: UpdateNormalizer, method: str, payload: Mapping[str, Any]
    ) -> list[StreamEvent]:
        """``auth/status_update`` is debug-logged only: the payload's state, never its account labels.

        ``payload`` is always a mapping (the connection passes ``{}`` for a non-object), so each
        field is checked before use and anything unexpected is ignored. No events are produced.
        """
        if method == "auth/status_update":
            state = payload.get("state")
            accounts = payload.get("accounts")
            logger.debug(
                "codex auth status: state=%s accounts=%d",
                state if isinstance(state, str) else type(state).__name__,
                len(accounts) if isinstance(accounts, list) else 0,
            )
            return []
        return super().ext_update(normalizer, method, payload)

    @classmethod
    def spawn_env(cls) -> dict[str, str]:
        """The user's own ``codex`` as ``CODEX_PATH``, when one resolves.

        Without it codex-acp would run the codex it bundles, which Ciaobot does not install. A
        relative or non-executable result is left unset, so the variable never names a path the
        adapter would resolve against its own working directory.
        """
        from ciao.adapter_install import absolute_executable

        path = absolute_executable(codex_binary())
        return {"CODEX_PATH": path} if path else {}


_OPENCODE_CHILD_UPDATE = "opencode/session/child_update"

OPENCODE = AgentSpec(
    id="opencode",
    binary="opencode",
    args=("acp",),
    # Headless sessions load workspace configuration on startup. Watching
    # every ancestor for live reload can dominate session/new and session/load.
    env={"OPENCODE_DISABLE_FILEWATCHER": "1"},
    # Child sessions arrive as ``opencode/session/child_update`` instead of folded into the parent.
    client_meta={"opencode/child-session-updates": True},
    continues_after_shell=True,
    extension_notifications=(_OPENCODE_CHILD_UPDATE,),
    # opencode has no bypass mode: its permission cards follow the user's opencode config (plan Q7).
    modes={
        "plan": (ModeChoice("mode", ("plan",)),),
        "normal": (ModeChoice("mode", ("build",)),),
        "auto": (ModeChoice("mode", ("build",)),),
        "bypass": (ModeChoice("mode", ("build",)),),
    },
    model_config_id="model",
    thought_config_id="effort",
    # The native service can initialize and discover its own MCP servers
    # before it answers session/new or session/load. Its startup and catalog
    # defaults are 30 seconds each; leave room for project initialization too.
    managed_session_timeout_s=90.0,
    # The floor is the one in ciao.opencode_cli (shared with the Settings status row).
    version_gate=VersionGate(
        supported=opencode_start_supported,
        refusal=OPENCODE_V2_REQUIRED,
        probe=cached_opencode_version,
    ),
)

# The ceiling on one session's store cleanup (open, session/delete, close). A healthy agent
# answers in well under a second; past this the chat's cleanup gives up rather than hold the caller.
_DELETE_TIMEOUT_S = 10.0
# ACP's "resource not found" (JSON-RPC -32002): the session is not in the agent's store.
_RESOURCE_NOT_FOUND = -32002


class OpencodeAcpProvider(AcpProvider):
    """OpenCode routes native child notifications to the live session's normalizer."""

    spec = OPENCODE
    auth_required_may_timeout = True

    @classmethod
    async def delete_session(
        cls, workspace_root: Path, session_id: str, *, runtime_root: Path
    ) -> bool | None:
        """Remove the chat's session from opencode's own store, then its journal.

        opencode keeps each session in its store under the agent root, so the agent is asked to
        delete it when it advertises ``session/delete``. The agent is spawned only when this
        chat's journal exists: no journal means the chat never reached a prompt, or the session
        is already gone. The whole store cleanup is bounded by ``_DELETE_TIMEOUT_S``; past it,
        :class:`CleanupTimedOut` tells the caller to skip the chat's remaining session ids.
        Start and delete failures are logged by type only, and the journal result stands.
        """
        journal = await super().delete_session(workspace_root, session_id, runtime_root=runtime_root)
        if not journal:
            return None
        if not session_id:
            return True
        try:
            await asyncio.wait_for(
                cls._delete_from_store(workspace_root, session_id), _DELETE_TIMEOUT_S
            )
        except TimeoutError as exc:
            logger.warning(
                "opencode did not finish deleting a session in time (%s); its store kept it.",
                type(exc).__name__,
            )
            raise CleanupTimedOut(type(exc).__name__) from None
        return True

    @classmethod
    async def _delete_from_store(cls, workspace_root: Path, session_id: str) -> None:
        try:
            connection = await AcpConnection.open(
                cls.spec, cwd=workspace_root, env=cls.spawn_env(), client=AgentClient()  # type: ignore[abstract]
            )
        except AgentVersionError:
            return  # the version gate has already logged its one refusal
        except AgentStartError:
            logger.warning("opencode could not start to delete a session; its store kept it.")
            return
        try:
            caps = connection.agent_capabilities.get("sessionCapabilities")
            if isinstance(caps, Mapping) and caps.get("delete") is not None:
                await connection.conn.delete_session(session_id=session_id)
        except RequestError as exc:
            if exc.code == _RESOURCE_NOT_FOUND:
                logger.debug("opencode's store has no such session; nothing to delete.")
            else:
                logger.warning("opencode could not delete a session (%s).", type(exc).__name__)
        except Exception as exc:  # noqa: BLE001 — the adapter's error text is never logged
            logger.warning("opencode could not delete a session (%s).", type(exc).__name__)
        finally:
            await connection.close()

    def ext_update(
        self, normalizer: UpdateNormalizer, method: str, payload: Mapping[str, Any]
    ) -> list[StreamEvent]:
        if method == _OPENCODE_CHILD_UPDATE:
            return normalizer.feed_child(payload)
        return super().ext_update(normalizer, method, payload)


def codex_binary() -> str | None:
    """The ``codex`` CLI on the terminal PATH, or ``None``. The one lookup Codex code uses."""
    return resolve_tool("codex")


def codex_auth_command(*, device_auth: bool = False) -> list[str]:
    """``codex login`` with the resolved binary, for the Settings terminal.

    Raises ``FileNotFoundError`` when ``codex`` is not on the terminal PATH.
    """
    codex = codex_binary()
    if codex is None:
        raise FileNotFoundError("codex was not found on PATH.")
    argv = [codex, "login"]
    if device_auth:
        argv.append("--device-auth")
    return argv
