"""Provider orchestration and active-operation tracking."""

from __future__ import annotations

from collections.abc import AsyncGenerator, Callable
from contextlib import aclosing
import logging
import math
from pathlib import Path
from typing import Any

from ciao import provider_registry
from ciao.config import BridgeConfig
from ciao.models import AgentRequest, ManagedMcpAttachment, StreamEvent
from ciao.memory_tool import prune_expired_entries
from ciao.providers.base import (
    ActiveHandle, BaseProvider, ProviderCapabilities,
)
from ciao.turn_stall import QuietTurn
from ciao.workspace_guide import guide_path

ProviderImpl = BaseProvider
logger = logging.getLogger(__name__)


def supported_providers() -> tuple[str, ...]:
    """Provider names accepted by chats, schedules, and the CLI."""
    return provider_registry.provider_ids()


async def run_catalog_refresh_loop(config: object) -> None:
    """Refresh cached provider model catalogs without exposing adapters to web hosts."""
    from ciao.providers.acp.provider import run_catalog_refresh_loop as run_acp_catalog_refresh_loop

    await run_acp_catalog_refresh_loop(config)


async def shutdown_catalog_probes() -> None:
    """Drain in-flight provider catalog probes before the app closes."""
    from ciao.providers.acp.provider import shutdown_catalog_probes as shutdown_acp_catalog_probes

    await shutdown_acp_catalog_probes()


def capabilities_for(provider: str) -> ProviderCapabilities:
    """Static capabilities of a provider, without instantiating it.

    Lets routes and the PWA describe a provider the current chat is not
    running. Unknown ids get the all-``False`` default rather than raising, so
    a stale chat record degrades to "supports nothing" instead of a 500.
    """
    descriptor = provider_registry.get(provider)
    if descriptor is None:
        return ProviderCapabilities()
    return descriptor.factory().capabilities


class ProviderService:
    """Routes requests to a provider and tracks its live operation."""

    def __init__(
        self,
        config: BridgeConfig,
        provider: str = "",
        *,
        agent_root: Path | None = None,
    ) -> None:
        self._config = config
        self._agent_root = agent_root
        self._provider: ProviderImpl | None = None
        self._continuation_hook: Callable[[list[Any]], str | None] | None = None
        self._shells_hook: Callable[[], None] | None = None
        self._idle_checkpoint_hook: Callable[[], None] | None = None
        self._late_turn_hook: Callable[[], ManagedMcpAttachment | None] | None = None
        self._active_handle: ActiveHandle | None = None
        if provider:
            self._ensure_provider(provider)

    def _ensure_provider(self, provider: str) -> ProviderImpl:
        """Create the provider instance on first use based on provider name."""
        provider_registry.require_enabled(self._config, provider)
        if self._provider is None:
            factory = provider_registry.require(provider).factory()
            # The agent root is data threaded from the caller, not re-derived
            # here. A caller that supplies none lands on ``workspace_root``.
            root = self._agent_root if self._agent_root is not None else self._config.workspace_root
            self._provider = factory(root, config=self._config)
            self._provider.continuation_hook = self._continuation_hook
            self._provider.shells_hook = self._shells_hook
            self._provider.idle_checkpoint_hook = self._idle_checkpoint_hook
            self._provider.late_turn_hook = self._late_turn_hook
        return self._provider

    def ensure_provider(self, provider: str) -> ProviderImpl:
        """The provider instance, created on first use (see ``_ensure_provider``)."""
        return self._ensure_provider(provider)

    def _register_handle(self, handle: ActiveHandle | None) -> None:
        self._active_handle = handle

    def active_handle(self) -> ActiveHandle | None:
        """Snapshot the live operation handle, if any.

        Callers that are about to tear a turn down (stop with escalation)
        grab the handle first so the polite provider-level stop can still be
        issued after the turn's own cleanup has unregistered it.
        """
        return self._active_handle

    async def stop_active(self) -> bool:
        if self._active_handle is None:
            return False
        await self._active_handle.stop()
        self._active_handle = None
        return True

    async def execute_streaming(
        self, request: AgentRequest
    ) -> AsyncGenerator[StreamEvent, None]:
        # Native provider guide loaders read CLAUDE.md/AGENTS.md at session
        # start. Remove only entries whose explicit expiry has passed before
        # that happens; memory remains in the guide and is never duplicated
        # into a provider-specific prompt block. The guide that loads for this
        # chat is the one at its agent root, so that is the one pruned.
        try:
            guide_root = (
                self._agent_root
                if self._agent_root is not None
                else Path(getattr(self._config, "workspace_root", "."))
            )
            result = prune_expired_entries(guide_path(guide_root))
            memory_changed = bool(
                result.get("removed", {}).get("memory", 0)
                or result.get("removed", {}).get("profile", 0)
            )
            if memory_changed:
                logger.info("Pruned expired workspace memory entries: %s", result.get("removed"))
                # Native guide content is loaded when the provider process or
                # session starts. Reconnect before resuming so the current
                # turn cannot keep a just-expired fact in its native snapshot.
                if self._provider is not None and (
                    self.background_work_outstanding
                    or (request.managed_mcp is not None and self.native_followups_unsettled)
                ):
                    # Reconnecting would kill background shells/subagents the
                    # provider process still owns (#1391). The pruned guide
                    # loads at the next reconnect, which an idle reconnect or
                    # reap may reach before the next turn.
                    logger.info(
                        "Deferring the memory-prune reconnect: background work is running"
                    )
                elif self._provider is not None:
                    await self.disconnect()
        except Exception:  # noqa: BLE001 - memory hygiene must not block a turn
            logger.warning("Could not prune expired workspace memory", exc_info=True)
        provider = self._ensure_provider(request.provider)
        async for event in provider.run_streaming(request, self._register_handle):
            yield event

    @property
    def can_drain(self) -> bool:
        """True when the live provider currently permits a between-turn reader."""
        return self._provider is not None and self._provider.can_drain

    def set_continuation_hook(self, hook: Callable[[list[Any]], str | None]) -> None:
        """Ask for a held shell notice when the provider's own continuation starts speaking."""
        self._continuation_hook = hook
        if self._provider is not None:
            self._provider.continuation_hook = hook

    def set_shells_hook(self, hook: Callable[[], None]) -> None:
        """Ask to be told when the live provider's running background-shell count changes."""
        self._shells_hook = hook
        if self._provider is not None:
            self._provider.shells_hook = hook

    def set_idle_checkpoint_hook(self, hook: Callable[[], None]) -> None:
        self._idle_checkpoint_hook = hook
        if self._provider is not None:
            self._provider.idle_checkpoint_hook = hook

    def set_late_turn_hook(self, hook: Callable[[], ManagedMcpAttachment | None]) -> None:
        self._late_turn_hook = hook
        if self._provider is not None:
            self._provider.late_turn_hook = hook

    @property
    def late_managed_attachment(self) -> ManagedMcpAttachment | None:
        return self._provider.late_managed_attachment if self._provider is not None else None

    @property
    def late_turn_open(self) -> bool:
        return self._provider is not None and self._provider.late_turn_open

    @property
    def native_followups_unsettled(self) -> bool:
        return self._provider is not None and self._provider.native_followups_unsettled

    @property
    def running_shells(self) -> int:
        """Background shells the live provider runs now; 0 with no provider."""
        return self._provider.running_shells if self._provider is not None else 0

    @property
    def running_agents(self) -> int:
        return self._provider.running_agents if self._provider is not None else 0

    @property
    def continues_after_shell(self) -> bool:
        """Whether the live provider resumes a session on its own when a background shell ends."""
        spec = getattr(self._provider, "spec", None)
        return bool(getattr(spec, "continues_after_shell", False))

    @property
    def background_work_outstanding(self) -> bool:
        """True while the provider reports background work its process owns."""
        return self._provider is not None and self._provider.background_work_outstanding

    @property
    def result_work_pending(self) -> bool:
        return self._provider is not None and self._provider.result_work_pending

    @property
    def quiet_turn(self) -> QuietTurn | None:
        return self._provider.quiet_turn if self._provider is not None else None

    @property
    def background_activity_age(self) -> float:
        """Seconds since the provider last saw server activity (inf if unknown)."""
        if self._provider is None:
            return math.inf
        return self._provider.seconds_since_activity

    @property
    def cli_connected(self) -> bool:
        """True while the provider's persistent CLI subprocess owner is healthy.

        Asymmetric no-owner semantics: a service with no provider instance
        reports False; a provider that tracks no long-lived subprocess
        inherits the base default of True, so only a genuinely tracked CLI
        loss is reported. Nothing here implies server liveness.
        """
        if self._provider is None:
            return False
        return self._provider.cli_connected

    async def drain_events(self) -> AsyncGenerator[StreamEvent, None]:
        """Forward the live provider's shared between-turn events unchanged.

        Every provider exposes ``drain_events`` through the base contract;
        adapters without a between-turn reader yield nothing. Events keep
        their identity and order, and exceptions and cancellation propagate
        exactly as raised — no buffering, translation or suppression.
        Eligibility is the host's decision (``can_drain``): this iterator
        never re-checks it, so an explicit caller may collect events even
        when ineligible.
        """
        if self._provider is None:
            return
        # Close the provider's generator here, not at GC: a caller that
        # closes this one (break, cancellation) must release the reader
        # (the Claude consume task, an ACP event reader) before it returns.
        async with aclosing(self._provider.drain_events()) as inner:
            async for event in inner:
                yield event

    @property
    def provider(self) -> ProviderImpl | None:
        return self._provider

    @property
    def capabilities(self) -> ProviderCapabilities:
        if self._provider is None:
            return ProviderCapabilities()
        return self._provider.capabilities

    @property
    def current_session_id(self) -> str | None:
        """Session id as currently known to the underlying provider."""
        if self._provider is None:
            return None
        return self._provider.current_session_id

    async def disconnect(self) -> None:
        """Disconnect the provider (e.g. SDK client)."""
        if self._provider is not None:
            await self._provider.disconnect()
            self._provider = None
