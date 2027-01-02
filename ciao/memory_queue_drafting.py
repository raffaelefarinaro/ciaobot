"""Draft memory proposals from captured evidence after a clean Workspace care run.

Each call is one model request without tools. The person still approves every
proposal and confirms every note; nothing here writes to a vault.
"""

from __future__ import annotations

import asyncio
import json
import logging
import tempfile
from collections.abc import Mapping
from types import MappingProxyType

from ciao import job_runs
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.memory_queue_capture import ModelRoute, TranscriptReader, TransportUnavailable
from ciao.memory_queue_intake import draft_captured_event, registered_queue
from ciao.providers.oneshot import OneShotError, run_oneshot
from ciao.workspaces import WorkspaceRegistryConflict

logger = logging.getLogger(__name__)

PASS_LIMIT = 30  # requests; a backlog drains over several daily runs, so the person gets a few at a time
_MAX_FAILURES = 2  # consecutive, per provider; an offline or signed-out provider fails every call
_JOB = "memory_drafting"
_RECENT_RUNS = 50  # every workspace shares the job, so look past the others' runs
_CALL_TIMEOUT_S = 100.0  # below the extraction's own ceiling

_OPENCODE_DENY = [{"action": "*", "resource": "*", "effect": "deny"}]
_OPENCODE_CONFIG = json.dumps({
    "share": "disabled",
    "permissions": _OPENCODE_DENY,
    # One-shots run in the plan agent. Title generation would send the evidence to a second model.
    "agents": {"plan": {"system": "Answer directly.", "permissions": _OPENCODE_DENY}, "title": {"disabled": True}},
})
# Providers whose requests were read on a loopback model and carried no tools. Claude needs nothing
# beyond its one-shot options. Add a provider only after the same check
# (docs/DEVELOPMENT.md, "Memory Queue extraction foundation").
_TOOL_FREE_ENV: Mapping[str, Mapping[str, str]] = MappingProxyType({
    "claude": {},
    "opencode": {
        "OPENCODE_CONFIG": "",
        "OPENCODE_CONFIG_DIR": "",
        "OPENCODE_CONFIG_CONTENT": _OPENCODE_CONFIG,
        "OPENCODE_CONFIG_PROJECT_DISABLE": "1",
        "OPENCODE_DISABLE_PROJECT_CONFIG": "1",
        "OPENCODE_DISABLE_CLAUDE_CODE": "1",
    },
})


class _ToolFreeTransport:
    """One provider's one-shot without the user's tools, MCP servers, plugins or instructions."""

    def __init__(self, provider: str, config_home: str) -> None:
        self._provider = provider
        self._env = dict(_TOOL_FREE_ENV[provider])
        if provider == "opencode":
            # User plugins, skills and provider overrides live here. The sign-in does not.
            self._env["XDG_CONFIG_HOME"] = config_home

    async def __call__(self, model: str, evidence: str, /, *, instructions: str, request_id: str) -> str:
        try:
            reply = await run_oneshot(
                evidence, system_prompt=instructions, model=model, env=self._env, timeout_s=_CALL_TIMEOUT_S,
                provider=self._provider, max_retries=0, require_selected_model=True,
            )
        except OneShotError as exc:
            raise TransportUnavailable from exc
        text = reply.strip()
        if text.startswith("```") and text.endswith("```"):
            text = text.removesuffix("```").partition("\n")[2]
        return text


def automatic_providers(config: CiaoConfig) -> frozenset[str]:
    """Providers whose excerpts are checked here; every other excerpt waits for the person."""
    return frozenset(_TOOL_FREE_ENV) - set(config.disabled_providers)


def last_check(workspace: str) -> dict | None:
    """The newest recorded pass for one workspace, or None when the log holds none."""
    runs = job_runs.load_runs(_RECENT_RUNS).get(_JOB, {}).get("recent", [])
    return next((run for run in runs if (run.get("extra") or {}).get("workspace") == workspace), None)


async def draft_waiting(
    config: CiaoConfig, workspace: WorkspaceConfig, read_transcript: TranscriptReader | None = None,
) -> None:
    """Draft from the newest waiting evidence, one request at a time. Failures leave it waiting."""
    providers = automatic_providers(config)

    def waiting() -> list[tuple[str, ModelRoute]]:
        with registered_queue(config, workspace) as store:
            return store.waiting(providers)

    try:
        rows = await asyncio.to_thread(waiting)
        if not rows:
            return
        async with job_runs.track(_JOB, "Memory suggestions", extra={"workspace": workspace.name}) as run:
            with tempfile.TemporaryDirectory(prefix="ciaobot-memory-", ignore_cleanup_errors=True) as home:
                failures = dict.fromkeys(providers, 0)
                requests = checked = suggested = 0
                for capture_id, route in rows:
                    if failures[route.provider] == _MAX_FAILURES:
                        continue
                    if requests == PASS_LIMIT:
                        break
                    requests += 1
                    status = await draft_captured_event(
                        config, workspace, capture_id, {route: _ToolFreeTransport(route.provider, home)},
                        read_transcript,
                    )
                    failed = status in ("unavailable", "retry_pending")
                    failures[route.provider] = failures[route.provider] + 1 if failed else 0
                    checked += not failed
                    if failed:
                        run.extra.setdefault("unreachable", []).append(capture_id)
                    suggested += status == "proposed"
                    run.extra.update(checked=checked, with_suggestions=suggested)
                    if failures[route.provider] == _MAX_FAILURES:
                        run.extra.setdefault("unavailable_providers", []).append(route.provider)
                if not checked:
                    run.skip("provider unavailable")
    except (OSError, ValueError, WorkspaceRegistryConflict) as exc:
        logger.warning("Could not draft memory suggestions (%s)", type(exc).__name__)
