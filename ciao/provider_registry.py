"""Descriptors for the runtime agent providers Ciaobot can run.

A *runtime provider* is a CLI or SDK that executes a whole agentic turn:
``claude``, ``opencode``, ``codex`` and ``agy``. Every model Ciaobot can run belongs to
one of them, and each authenticates itself -- there is no separate notion of a
model-routing backend layered underneath.

This module is the single enumeration of that set. It deliberately holds only
data plus dotted import paths, and imports nothing from the rest of the app, so
that ``config``, ``cli``, ``setup_status``, and the web layer can
all read it without an import cycle and without pulling a provider SDK into
processes that never start a turn.

``ciao/provider_service.py`` resolves the factories and owns the live provider
instance; everything that merely needs to *enumerate* or *label* providers
should read from here instead of repeating a provider-id literal.
"""

from __future__ import annotations

from dataclasses import dataclass
from importlib import import_module
from typing import TYPE_CHECKING, Literal

if TYPE_CHECKING:
    from ciao.providers.acp.spec import AgentSpec
    from ciao.providers.base import BaseProvider


@dataclass(frozen=True, slots=True)
class ProviderDescriptor:
    """Static facts about one runtime provider."""

    id: str
    # Long form for settings rows and workspace pickers, naming the vendor:
    # "Anthropic (via Claude Code)".
    label: str
    # Compact form for chat headers, model chips and picker headings: the CLI
    # the chat runs on, "Claude Code".
    short_label: str
    # The CLI product's own name, for text about what the tool loaded:
    # "Claude Code".
    cli_label: str
    # ``module:attr`` for the provider class. Resolved on first use so that
    # importing this registry never imports an agent SDK.
    factory_path: str
    # ``module:attr`` for ``auth_command(*, device_auth: bool) -> list[str]``.
    auth_command_path: str = ""
    # Whether auth_command(device_auth=True) appends a provider-supported
    # device-authorization flag. Remote browsers need this because the CLI's
    # default login opens a loopback callback on the engine's own machine.
    supports_device_auth: bool = False
    # Fixed command safe to show in chat when ACP requests authentication.
    login_hint: str = ""
    # Arguments after the CLI binary. Empty means Settings cannot sign out.
    logout_args: tuple[str, ...] = ()
    # ``module:attr`` for ``() -> Iterable[str]`` listing the skills the
    # provider's own CLI loads (its bundled/system skills, not Ciaobot's).
    system_skills_path: str = ""
    # ``module:attr`` for the install/auth status probe. Signature is
    # ``(env, *, config, config_path, workspace_root,
    # **unused) -> dict``; see ``ciao/setup_status.py``. Empty means the
    # provider contributes no Settings connection row.
    status_probe_path: str = ""
    # Name of the ``CiaoConfig`` attribute holding this provider's operator
    # default-model setting (a dataclass with a ``default_model`` field).
    # Empty means the provider has no operator-settable default model.
    default_model_settings_attr: str = ""
    # Native thinking/reasoning levels, surfaced as-is in the PWA model picker.
    # Empty tuple = the provider has no level control.
    thinking_levels: tuple[str, ...] = ()
    # Default model for a workspace that pins this provider without naming a
    # model. Empty means "let the provider's own account catalog decide", and
    # the chat records the effective model once the provider resolves it.
    default_model: str = ""
    # Name of the ``CiaoConfig`` attribute holding the operator-configured
    # default model for this provider, when it has one. Takes precedence over
    # ``default_model``; empty means the provider has no such setting.
    default_model_config_key: str = ""
    # module:attr of the AgentSpec when this provider runs over ACP.
    acp_spec_path: str = ""
    # The flags below are opt-in. A provider without the capability takes the
    # default path.
    #
    # The agent's own session blob (Claude's ``<session>.jsonl``) is evidence that
    # a chat's session still exists on disk.
    session_blob_on_disk: bool = False
    # The CLI loads Ciaobot's per-workspace tool denylist and Claude Code settings
    # layer for a chat.
    workspace_cli_settings: bool = False
    # Tier aliases (haiku/sonnet/opus/fable) are this CLI's own model names and pass
    # through. Elsewhere a tier alias falls back to the provider's default model.
    tier_model_aliases: bool = False
    # claude.ai account connectors load into the CLI, and
    # ``ENABLE_CLAUDEAI_MCP_SERVERS`` switches them off.
    claude_ai_connectors_toggle: bool = False
    # The chat title arrives as a session event during the turn, so there is no
    # native title read after the first turn.
    title_from_session_events: bool = False
    # History is read from the CLI's own session JSONL lineage. Other providers
    # serve Ciaobot's local transcript when no ACP journal answers.
    session_jsonl_history: bool = False
    # The adapter reports canonical child execution rounds for background work.
    tracks_child_execution_rounds: bool = False

    def factory(self) -> type["BaseProvider"]:
        """Import and return the provider class."""
        module_name, _, attr = self.factory_path.partition(":")
        return getattr(import_module(module_name), attr)  # type: ignore[no-any-return]

    def acp_spec(self) -> "AgentSpec | None":
        """Import and return the ACP ``AgentSpec``, or ``None`` when the provider is not ACP."""
        if not self.acp_spec_path:
            return None
        module_name, _, attr = self.acp_spec_path.partition(":")
        return getattr(import_module(module_name), attr)  # type: ignore[no-any-return]

    def auth_command(self, *, device_auth: bool = False) -> list[str]:
        """Build the interactive login command for this provider.

        Raises ``FileNotFoundError`` when the provider's binary is missing, and
        ``NotImplementedError`` when the provider has no interactive login.
        """
        if not self.auth_command_path:
            raise NotImplementedError(f"provider '{self.id}' has no login command")
        module_name, _, attr = self.auth_command_path.partition(":")
        builder = getattr(import_module(module_name), attr)
        return list(builder(device_auth=device_auth))

    def system_skills(self) -> list[str]:
        """Skills the provider's own CLI loads. Empty when it exposes none."""
        if not self.system_skills_path:
            return []
        module_name, _, attr = self.system_skills_path.partition(":")
        return list(getattr(import_module(module_name), attr)())

    def status_probe(self, env: object, **context: object) -> dict:
        """Run this provider's install/auth probe.

        Resolved through ``getattr`` on the module rather than a direct import
        so tests that monkeypatch the probe by name still take effect.
        """
        module_name, _, attr = self.status_probe_path.partition(":")
        probe = getattr(import_module(module_name), attr)
        return dict(probe(env, **context))

_DESCRIPTORS: tuple[ProviderDescriptor, ...] = (
    ProviderDescriptor(
        id="claude",
        label="Anthropic (via Claude Code)",
        short_label="Claude Code",
        cli_label="Claude Code",
        factory_path="ciao.providers.acp.agents:ClaudeAcpProvider",
        auth_command_path="ciao.providers.acp.agents:claude_auth_command",
        logout_args=("auth", "logout"),
        system_skills_path="ciao.setup_status:discover_claude_system_skills",
        status_probe_path="ciao.setup_status:claude_status_probe",
        thinking_levels=("low", "medium", "high", "xhigh", "max"),
        default_model_config_key="claude_default_model",
        acp_spec_path="ciao.providers.acp.agents:CLAUDE",
        session_blob_on_disk=True,
        workspace_cli_settings=True,
        tier_model_aliases=True,
        claude_ai_connectors_toggle=True,
        title_from_session_events=True,
        session_jsonl_history=True,
    ),
    ProviderDescriptor(
        id="opencode",
        label="OpenCode",
        short_label="OpenCode",
        cli_label="opencode",
        factory_path="ciao.providers.acp.agents:OpencodeAcpProvider",
        acp_spec_path="ciao.providers.acp.agents:OPENCODE",
        auth_command_path="ciao.opencode_cli:auth_command",
        logout_args=("auth", "logout"),
        system_skills_path="ciao.opencode_cli:opencode_system_skills",
        status_probe_path="ciao.setup_status:opencode_status_probe",
        default_model_settings_attr="opencode",
        tracks_child_execution_rounds=True,
        # opencode calls reasoning effort a model `variant`. The catalog is
        # authoritative and narrows this per model; the union is the validation
        # fallback when discovery is unavailable.
        thinking_levels=("low", "medium", "high", "max"),
        # Models come from the signed-in accounts' catalog; an empty default
        # lets opencode pick, and the chat records what it resolved.
    ),
    ProviderDescriptor(
        id="codex",
        label="OpenAI (via Codex)",
        short_label="Codex",
        cli_label="Codex",
        factory_path="ciao.providers.acp.agents:CodexAcpProvider",
        auth_command_path="ciao.providers.acp.agents:codex_auth_command",
        supports_device_auth=True,
        logout_args=("logout",),
        status_probe_path="ciao.setup_status:codex_status_probe",
        # UNVERIFIED DEFAULT: these names are not confirmed against a live codex-acp. codex-acp
        # reads the efforts from its runtime model catalog, which narrows this per model. Confirm
        # them at the real-Mac/live checkpoint; do not change them before that.
        thinking_levels=("minimal", "low", "medium", "high", "xhigh"),
        acp_spec_path="ciao.providers.acp.agents:CODEX",
    ),
    ProviderDescriptor(
        id="agy",
        label="Antigravity",
        short_label="Antigravity",
        cli_label="agy",
        factory_path="ciao.providers.acp.agents:AgyAcpProvider",
        acp_spec_path="ciao.providers.acp.agents:AGY",
        auth_command_path="ciao.providers.acp.agents:agy_auth_command",
        login_hint="agy acp --login",
        status_probe_path="ciao.setup_status:agy_status_probe",
        thinking_levels=("low", "medium", "high", "xhigh"),
    ),
)

_BY_ID: dict[str, ProviderDescriptor] = {item.id: item for item in _DESCRIPTORS}


def descriptors() -> tuple[ProviderDescriptor, ...]:
    """Every runtime provider, in stable presentation order."""
    return _DESCRIPTORS


def provider_ids() -> tuple[str, ...]:
    """Provider ids accepted by chats, schedules, and the CLI."""
    return tuple(_BY_ID)


def is_enabled(config: object, provider: str) -> bool:
    return provider not in getattr(config, "disabled_providers", ())


def require_enabled(config: object, provider: str) -> None:
    if not is_enabled(config, provider):
        raise ValueError(f"{label(provider, short=True)} is disabled in Settings → Providers.")


def get(provider: str) -> ProviderDescriptor | None:
    """Look up a descriptor, or ``None`` for an unknown id."""
    return _BY_ID.get(provider)


def is_provider(provider: str) -> bool:
    """Whether ``provider`` names a runtime provider."""
    return provider in _BY_ID


def require(provider: str) -> ProviderDescriptor:
    """Look up a descriptor, raising ``ValueError`` for an unknown id."""
    descriptor = _BY_ID.get(provider)
    if descriptor is None:
        raise ValueError(f"Unknown provider '{provider}'")
    return descriptor


ProviderFlag = Literal[
    "session_blob_on_disk",
    "workspace_cli_settings",
    "tier_model_aliases",
    "claude_ai_connectors_toggle",
    "title_from_session_events",
    "session_jsonl_history",
]


def flag(provider: str | None, name: ProviderFlag) -> bool:
    """Whether a registered provider sets a behaviour flag; False for unknown ids and None."""
    descriptor = _BY_ID.get(provider) if provider else None
    return descriptor is not None and bool(getattr(descriptor, name))


def label(provider: str, *, short: bool = False) -> str:
    """Human-facing name for a provider, falling back to the raw id."""
    descriptor = _BY_ID.get(provider)
    if descriptor is None:
        return provider
    return descriptor.short_label if short else descriptor.label


def thinking_levels() -> dict[str, tuple[str, ...]]:
    """Native thinking/reasoning levels keyed by provider id."""
    return {item.id: item.thinking_levels for item in _DESCRIPTORS if item.thinking_levels}
