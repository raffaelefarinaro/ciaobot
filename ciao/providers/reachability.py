"""Whether a provider's API endpoint can be reached from this machine.

A Mac that wakes from sleep can run the engine for a while before its
network is usable: the adapter starts, but opening a session times out
because the CLI cannot reach its API. Two callers ask the same question:

- the ACP provider, when a turn failed before its prompt reached the agent
  with an error that names no cause (`AcpProvider.run_streaming`), and
- the schedule catch-up pass, before it fires missed runs
  (`ScheduleManager.catch_up`).

The check is one HTTPS request to the provider's API host. Any HTTP
response, whatever its status, means the network path works; only a
transport failure (DNS, refused or reset connection, TLS, proxy, timeout)
means it does not. The request carries no credentials.
"""

from __future__ import annotations

import logging
import os
from collections.abc import Mapping

import httpx

logger = logging.getLogger(__name__)

# One probe's budget. Short: the caller is a failed turn or a waiting catch-up.
PROBE_TIMEOUT_S = 5.0

# The API host each provider's CLI talks to.
_PROVIDER_ENDPOINTS = {
    "agy": "https://daily-cloudcode-pa.googleapis.com/",
    "claude": "https://api.anthropic.com/",
    "codex": "https://api.openai.com/",
}
# OpenCode routes a model through the upstream named by its prefix
# (`anthropic/claude-sonnet-4-5`); only well-known upstreams are probed.
_UPSTREAM_ENDPOINTS = {
    "anthropic": "https://api.anthropic.com/",
    "openai": "https://api.openai.com/",
    "google": "https://generativelanguage.googleapis.com/",
    "openrouter": "https://openrouter.ai/",
    "opencode": "https://opencode.ai/",
}


# Settings that point a CLI at another endpoint than the public API host
# (a gateway, a proxy base URL, Bedrock, Vertex, Foundry). With any of them
# set, the public host says nothing about the endpoint the agent uses, so
# there is nothing to probe: a failure is not classed as a network one, and
# the catch-up does not wait on a host the agent never calls.
_ENDPOINT_OVERRIDES = {
    "https://api.anthropic.com/": (
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_BEDROCK_BASE_URL",
        "ANTHROPIC_VERTEX_BASE_URL",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
    ),
    "https://api.openai.com/": (
        "OPENAI_BASE_URL",
        "OPENAI_API_BASE",
        "AZURE_OPENAI_ENDPOINT",
    ),
}


def _overridden(url: str, env: Mapping[str, str]) -> bool:
    return any(str(env.get(name, "")).strip() for name in _ENDPOINT_OVERRIDES.get(url, ()))


def provider_endpoint(
    provider: str, model: str = "", *, env: Mapping[str, str] | None = None,
) -> str | None:
    """The URL probed for ``provider`` (and an OpenCode ``model``), or None.

    None when the provider has no known public endpoint, or when ``env`` (the
    engine's environment by default, which the agent inherits) points the CLI
    at a different one.
    """
    url: str | None = None
    if provider in _PROVIDER_ENDPOINTS:
        url = _PROVIDER_ENDPOINTS[provider]
    elif provider == "opencode":
        upstream, sep, _ = (model or "").partition("/")
        if sep:
            url = _UPSTREAM_ENDPOINTS.get(upstream)
    if url is None or _overridden(url, os.environ if env is None else env):
        return None
    return url


async def endpoint_reachable(url: str, *, timeout: float = PROBE_TIMEOUT_S) -> bool:
    """True when ``url`` answers with any HTTP response within ``timeout``."""
    try:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
            await client.head(url)
    except httpx.TransportError as exc:
        logger.info("Provider endpoint unreachable (%s).", type(exc).__name__)
        return False
    return True


async def provider_reachable(
    provider: str, model: str = "", *, env: Mapping[str, str] | None = None,
) -> bool | None:
    """Whether the provider's endpoint answers; None when there is no endpoint to probe."""
    url = provider_endpoint(provider, model, env=env)
    if url is None:
        return None
    return await endpoint_reachable(url)
