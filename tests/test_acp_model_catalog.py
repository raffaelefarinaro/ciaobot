"""The ACP model catalog: probed from the agent's config options, cached, and served on /api/models (#3137)."""

from __future__ import annotations

import asyncio
import json
import logging
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any, ClassVar
from unittest.mock import AsyncMock, Mock

import pytest

from ciao import provider_registry
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.provider_registry import ProviderDescriptor
from ciao.providers.acp import provider as provider_module
from ciao.providers.acp.provider import AcpProvider
from ciao.providers.acp.session import AcpSession
from ciao.providers.acp.spec import AgentSpec
from ciao.providers.acp.agents import OpencodeAcpProvider
from ciao.terminal_sessions import TerminalSessionManager
from ciao.web.app import create_app
from ciao.web.routes_api import _invalidate_all_acp_catalogs, list_models
from tests.acp_helpers import read_calls, write_scenario

_OPTIONS = [
    {
        "id": "model", "name": "Model", "category": "model", "type": "select",
        "currentValue": "m-a",
        "options": [{"value": "m-a", "name": "Model A"}, {"value": "m-b", "name": "Model B"}],
    },
    {
        "id": "thought", "name": "Thinking", "category": "thought_level", "type": "select",
        "currentValue": "low",
        "options": [{"value": "low", "name": "Low"}, {"value": "high", "name": "High"}],
    },
]
_ROWS = [
    {"model": "m-a", "label": "Model A", "variants": ["low", "high"]},
    {"model": "m-b", "label": "Model B", "variants": ["low", "high"]},
]


SPEC: AgentSpec | None = None  # target of the fake descriptor's acp_spec_path


class FakeCatalogProvider(AcpProvider):
    spec: ClassVar[AgentSpec]


def _install(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, **scenario: Any) -> Path:
    """Register the fake agent as provider ``fake`` with ``scenario``; return the calls log."""
    spec, calls = write_scenario(tmp_path, spec_thought_config_id="thought", **scenario)
    descriptor = ProviderDescriptor(
        id="fake",
        label="Fake agent",
        short_label="Fake",
        cli_label="Fake",
        factory_path="tests.test_acp_model_catalog:FakeCatalogProvider",
        acp_spec_path="tests.test_acp_model_catalog:SPEC",
    )
    monkeypatch.setattr(sys.modules[__name__], "SPEC", spec)
    monkeypatch.setattr(FakeCatalogProvider, "spec", spec, raising=False)
    # Added to the real registry: the models route still reads the opencode descriptor.
    monkeypatch.setattr(
        provider_registry, "_DESCRIPTORS", (*provider_registry.descriptors(), descriptor)
    )
    monkeypatch.setattr(
        provider_registry, "_BY_ID", {**provider_registry._BY_ID, "fake": descriptor}
    )
    return calls


def _workspace(tmp_path: Path) -> Path:
    workspace = tmp_path / "ws"
    workspace.mkdir(exist_ok=True)
    return workspace


def _only_fake_descriptor(monkeypatch: pytest.MonkeyPatch) -> None:
    registered = provider_registry.descriptors()
    fake_descriptor = next(item for item in registered if item.id == "fake")
    monkeypatch.setattr(provider_registry, "descriptors", lambda: (fake_descriptor,))


def _seed_stale_catalog(key: tuple[str, str], rows: list[dict[str, Any]]) -> None:
    provider_module._catalog_cache[key] = (
        provider_module.time.monotonic() - provider_module._CATALOG_TTL_S,
        rows,
    )


def _session_news(calls: Path) -> int:
    return sum(1 for call in read_calls(calls) if call["method"] == "session/new")


@pytest.mark.asyncio
async def test_catalog_reads_model_and_thought_options(monkeypatch, tmp_path: Path) -> None:
    calls = _install(monkeypatch, tmp_path, config_options=_OPTIONS)

    rows = await FakeCatalogProvider.model_catalog(_workspace(tmp_path), force=True)

    assert rows == _ROWS
    new = next(call for call in read_calls(calls) if call["method"] == "session/new")
    assert new["params"]["mcpServers"] == []


@pytest.mark.asyncio
async def test_catalog_cached_until_force(monkeypatch, tmp_path: Path) -> None:
    calls = _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    workspace = _workspace(tmp_path)

    first = await FakeCatalogProvider.model_catalog(workspace)
    second = await FakeCatalogProvider.model_catalog(workspace)
    assert first == second == _ROWS
    assert _session_news(calls) == 1  # the second call is served from the cache

    await FakeCatalogProvider.model_catalog(workspace, force=True)
    assert _session_news(calls) == 2


@pytest.mark.asyncio
async def test_an_outdated_agent_is_not_restarted_for_every_catalog_read(monkeypatch, tmp_path: Path) -> None:
    from ciao.providers.acp.connection import AgentVersionError

    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    workspace = _workspace(tmp_path)
    probe = AsyncMock(side_effect=AgentVersionError("too old"))
    monkeypatch.setattr(FakeCatalogProvider, "_probe_catalog", probe)
    provider_module.invalidate_acp_catalog("fake")

    for _ in range(3):
        assert await FakeCatalogProvider.model_catalog(workspace) == []
    assert probe.await_count == 1

    # An update in a terminal is noticed from the binary; asking again or invalidating also retries.
    monkeypatch.setattr(provider_module, "_binary_stamp", lambda _name: "updated")
    await FakeCatalogProvider.model_catalog(workspace)
    await FakeCatalogProvider.model_catalog(workspace, force=True)
    provider_module.invalidate_acp_catalog("fake")
    probe.side_effect = None
    probe.return_value = _ROWS
    assert await FakeCatalogProvider.model_catalog(workspace) == _ROWS
    assert probe.await_count == 4

    # Any other failure may clear by itself, so it is still retried on the next read.
    provider_module.invalidate_acp_catalog("fake")
    probe.side_effect = RuntimeError("boom")
    for _ in range(2):
        await FakeCatalogProvider.model_catalog(workspace)
    assert probe.await_count == 6
    provider_module.invalidate_acp_catalog("fake")


@pytest.mark.asyncio
async def test_failed_force_refresh_serves_the_last_good_catalog(
    monkeypatch, tmp_path: Path
) -> None:
    calls = _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    workspace = _workspace(tmp_path)
    assert await FakeCatalogProvider.model_catalog(workspace) == _ROWS

    (tmp_path / "scenario.json").write_text(
        json.dumps({"config_options": _OPTIONS, "new_error": "boom"}), encoding="utf-8"
    )
    assert await FakeCatalogProvider.model_catalog(workspace, force=True) == _ROWS
    assert _session_news(calls) == 2


@pytest.mark.asyncio
async def test_refresh_cached_catalogs_refreshes_cached_agent_workspace_pairs(
    monkeypatch, tmp_path: Path
) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    workspace = _workspace(tmp_path)
    key = ("fake", str(workspace))
    provider_module._catalog_cache.pop(key, None)
    _seed_stale_catalog(key, [{"model": "stale"}])
    called: list[tuple[Path, bool]] = []

    async def refresh(cls, workspace_root: Path, *, force: bool = False):
        called.append((workspace_root, force))
        return []

    monkeypatch.setattr(FakeCatalogProvider, "model_catalog", classmethod(refresh))
    _only_fake_descriptor(monkeypatch)
    try:
        await provider_module.refresh_cached_catalogs(SimpleNamespace(disabled_providers=[]))
    finally:
        provider_module._catalog_cache.pop(key, None)

    assert (workspace, True) in called


@pytest.mark.asyncio
async def test_refresh_cached_catalogs_skips_recent_entries(monkeypatch, tmp_path: Path) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    workspace = _workspace(tmp_path)
    key = ("fake", str(workspace))
    provider_module._catalog_cache.pop(key, None)
    provider_module._catalog_cache[key] = (provider_module.time.monotonic(), [{"model": "fresh"}])
    called = False

    async def refresh(cls, workspace_root: Path, *, force: bool = False):
        nonlocal called
        called = True
        return []

    monkeypatch.setattr(FakeCatalogProvider, "model_catalog", classmethod(refresh))
    _only_fake_descriptor(monkeypatch)
    try:
        await provider_module.refresh_cached_catalogs(SimpleNamespace(disabled_providers=[]))
    finally:
        provider_module._catalog_cache.pop(key, None)

    assert called is False


@pytest.mark.asyncio
async def test_refresh_cached_catalogs_drops_a_missing_workspace(monkeypatch, tmp_path: Path) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    key = ("fake", str(tmp_path / "archived-workspace"))
    provider_module._catalog_cache.pop(key, None)
    _seed_stale_catalog(key, [{"model": "stale"}])
    called = False

    async def refresh(cls, workspace_root: Path, *, force: bool = False):
        nonlocal called
        called = True
        return []

    monkeypatch.setattr(FakeCatalogProvider, "model_catalog", classmethod(refresh))
    _only_fake_descriptor(monkeypatch)
    try:
        await provider_module.refresh_cached_catalogs(SimpleNamespace(disabled_providers=[]))
    finally:
        provider_module._catalog_cache.pop(key, None)

    assert called is False
    assert key not in provider_module._catalog_cache


@pytest.mark.asyncio
async def test_refresh_cached_catalogs_skips_disabled_providers(monkeypatch, tmp_path: Path) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    workspace = _workspace(tmp_path)
    key = ("fake", str(workspace))
    provider_module._catalog_cache.pop(key, None)
    _seed_stale_catalog(key, [{"model": "stale"}])
    called_roots: list[Path] = []

    async def refresh(cls, workspace_root: Path, *, force: bool = False):
        called_roots.append(workspace_root)
        return []

    monkeypatch.setattr(FakeCatalogProvider, "model_catalog", classmethod(refresh))
    _only_fake_descriptor(monkeypatch)
    try:
        await provider_module.refresh_cached_catalogs(SimpleNamespace(disabled_providers=["fake"]))
    finally:
        provider_module._catalog_cache.pop(key, None)

    assert workspace not in called_roots


@pytest.mark.asyncio
async def test_refresh_cached_catalogs_bounds_concurrent_probes(
    monkeypatch, tmp_path: Path
) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    keys = []
    for index in range(6):
        workspace = tmp_path / f"ws-{index}"
        workspace.mkdir()
        key = ("fake", str(workspace))
        keys.append(key)
        provider_module._catalog_cache.pop(key, None)
        _seed_stale_catalog(key, [{"model": "stale"}])
    active = 0
    peak = 0

    async def refresh(cls, workspace_root: Path, *, force: bool = False):
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0)
        active -= 1
        return []

    monkeypatch.setattr(FakeCatalogProvider, "model_catalog", classmethod(refresh))
    _only_fake_descriptor(monkeypatch)
    try:
        await provider_module.refresh_cached_catalogs(SimpleNamespace(disabled_providers=[]))
    finally:
        for key in keys:
            provider_module._catalog_cache.pop(key, None)

    assert 1 < peak <= 4


@pytest.mark.asyncio
async def test_catalog_refresh_loop_runs_every_catalog_ttl(monkeypatch) -> None:
    config = SimpleNamespace(disabled_providers=[])
    sleeps: list[float] = []
    refreshed: list[object] = []

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)
        if len(sleeps) == 2:
            raise asyncio.CancelledError

    async def fake_refresh(received_config: object) -> None:
        refreshed.append(received_config)

    monkeypatch.setattr(provider_module, "refresh_cached_catalogs", fake_refresh)

    with pytest.raises(asyncio.CancelledError):
        await provider_module.run_catalog_refresh_loop(config, sleep=fake_sleep)

    assert sleeps == [3600.0, 3600.0]
    assert refreshed == [config]


@pytest.mark.asyncio
async def test_shutdown_cancels_in_flight_catalog_probes(monkeypatch, tmp_path: Path) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    workspace = _workspace(tmp_path)
    entered = asyncio.Event()

    async def held_probe(cls, root):
        entered.set()
        await asyncio.Event().wait()
        return _ROWS

    monkeypatch.setattr(FakeCatalogProvider, "_probe_catalog", classmethod(held_probe))
    pending = asyncio.create_task(FakeCatalogProvider.model_catalog(workspace, force=True))
    await entered.wait()
    assert ("fake", str(workspace)) in provider_module._catalog_probes

    await provider_module.shutdown_catalog_probes()

    with pytest.raises(asyncio.CancelledError):
        await pending
    assert provider_module._catalog_probes == {}


@pytest.mark.asyncio
async def test_app_lifespan_starts_and_stops_catalog_refresh(monkeypatch, tmp_path: Path) -> None:
    config = _route_config(tmp_path)
    started = asyncio.Event()
    stopped = asyncio.Event()
    shutdown_called = asyncio.Event()
    received_config: list[object] = []

    async def fake_refresh_loop(received: object) -> None:
        received_config.append(received)
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    async def fake_shutdown() -> None:
        shutdown_called.set()

    async def no_op(*_args: object) -> None:
        return None

    monkeypatch.setattr("ciao.provider_service.run_catalog_refresh_loop", fake_refresh_loop)
    monkeypatch.setattr("ciao.provider_service.shutdown_catalog_probes", fake_shutdown)
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    monkeypatch.setattr(TerminalSessionManager, "start", no_op)
    monkeypatch.setattr(TerminalSessionManager, "shutdown", no_op)

    app = create_app(config)
    async with app.router.lifespan_context(app):
        await asyncio.wait_for(started.wait(), timeout=1)

    assert received_config == [config]
    assert stopped.is_set()
    assert shutdown_called.is_set()


@pytest.mark.asyncio
async def test_invalidation_discards_in_flight_probe_without_crossing_provider_or_workspace(
    monkeypatch, tmp_path: Path
) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    workspace = _workspace(tmp_path)
    entered = asyncio.Event()
    release = asyncio.Event()

    async def held_probe(cls, root):
        entered.set()
        await release.wait()
        return _ROWS

    monkeypatch.setattr(FakeCatalogProvider, "_probe_catalog", classmethod(held_probe))
    pending = asyncio.create_task(FakeCatalogProvider.model_catalog(workspace))
    await entered.wait()
    other_key = ("other", str(workspace))
    provider_module._catalog_cache[other_key] = (0.0, [{"model": "other-model"}])
    other_workspace_key = ("fake", str(tmp_path / "another-workspace"))
    provider_module._catalog_cache[other_workspace_key] = (0.0, [{"model": "old-workspace-model"}])
    try:
        FakeCatalogProvider.invalidate_model_catalog()
        after_invalidation = asyncio.create_task(FakeCatalogProvider.model_catalog(workspace))
        await asyncio.sleep(0)
        release.set()

        assert await pending == []
        assert provider_module._catalog_cache[other_key][1] == [{"model": "other-model"}]
        assert other_workspace_key not in provider_module._catalog_cache
        assert await after_invalidation == _ROWS
    finally:
        provider_module._catalog_cache.pop(other_key, None)
        provider_module._catalog_cache.pop(other_workspace_key, None)


@pytest.mark.asyncio
async def test_catalog_failure_yields_empty_list(monkeypatch, tmp_path: Path, caplog) -> None:
    calls = _install(monkeypatch, tmp_path, config_options=_OPTIONS, new_error="secret-token boom")
    workspace = _workspace(tmp_path)
    caplog.set_level(logging.WARNING)

    assert await FakeCatalogProvider.model_catalog(workspace) == []
    # The adapter's error text never reaches the log, and a failure is not cached.
    assert "secret-token" not in caplog.text
    assert await FakeCatalogProvider.model_catalog(workspace) == []
    assert _session_news(calls) == 2


@pytest.mark.asyncio
async def test_concurrent_catalog_reads_share_a_failed_probe(monkeypatch, tmp_path: Path) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    workspace = _workspace(tmp_path)
    entered = asyncio.Event()
    release = asyncio.Event()
    probe = AsyncMock()

    async def time_out_then_recover(root):
        if probe.await_count == 1:
            entered.set()
            await release.wait()
            raise TimeoutError
        return _ROWS

    probe.side_effect = time_out_then_recover
    monkeypatch.setattr(FakeCatalogProvider, "_probe_catalog", probe)
    first = asyncio.create_task(FakeCatalogProvider.model_catalog(workspace))
    await entered.wait()
    second = asyncio.create_task(FakeCatalogProvider.model_catalog(workspace))
    await asyncio.sleep(0)
    release.set()

    assert await asyncio.gather(first, second) == [[], []]
    assert probe.await_count == 1
    assert await FakeCatalogProvider.model_catalog(workspace) == _ROWS
    assert probe.await_count == 2


@pytest.mark.asyncio
async def test_catalog_caller_cancellation_does_not_cancel_the_shared_probe(monkeypatch, tmp_path: Path) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    workspace = _workspace(tmp_path)
    entered = asyncio.Event()
    release = asyncio.Event()

    async def held_probe(root):
        entered.set()
        await release.wait()
        return _ROWS

    probe = AsyncMock(side_effect=held_probe)
    monkeypatch.setattr(FakeCatalogProvider, "_probe_catalog", probe)
    first = asyncio.create_task(FakeCatalogProvider.model_catalog(workspace))
    await entered.wait()
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    release.set()

    assert await FakeCatalogProvider.model_catalog(workspace) == _ROWS
    assert probe.await_count == 1


@pytest.mark.asyncio
async def test_catalog_probe_that_never_answers_session_new_is_bounded(
    monkeypatch, tmp_path: Path, caplog
) -> None:
    calls = _install(monkeypatch, tmp_path, config_options=_OPTIONS, new_hang=True)
    monkeypatch.setattr(provider_module, "_CATALOG_PROBE_TIMEOUT_S", 5.0)
    workspace = _workspace(tmp_path)
    caplog.set_level(logging.WARNING)

    # The bound must outlast a slow CI runner reaching session/new (a 0.5 s bound timed out in initialize there). The outer guard turns a missing bound into a failed test instead of a hung run.
    first = await asyncio.wait_for(FakeCatalogProvider.model_catalog(workspace), 30)
    assert first == []
    assert "timed out" in caplog.text
    # A completed timed-out probe is not cached: a later call probes again, and
    # an adapter that now answers fills the catalog.
    (tmp_path / "scenario.json").write_text(json.dumps({"config_options": _OPTIONS}), encoding="utf-8")
    second = await asyncio.wait_for(FakeCatalogProvider.model_catalog(workspace), 30)
    assert second == _ROWS
    assert _session_news(calls) == 2


@pytest.mark.asyncio
async def test_catalog_keeps_rows_when_closing_the_probe_session_fails(
    monkeypatch, tmp_path: Path
) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)

    async def broken_close(self) -> None:
        raise RuntimeError("adapter close text")

    monkeypatch.setattr(AcpSession, "close", broken_close)

    assert await FakeCatalogProvider.model_catalog(_workspace(tmp_path), force=True) == _ROWS


@pytest.mark.asyncio
async def test_catalog_keeps_rows_when_the_probe_session_never_closes(monkeypatch, tmp_path: Path) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    # Only the discard hangs, so only its bound needs to be short.
    monkeypatch.setattr(provider_module, "_CATALOG_DISCARD_TIMEOUT_S", 0.2)

    async def hanging_discard(self) -> None:
        await asyncio.Event().wait()

    monkeypatch.setattr(AcpSession, "discard", hanging_discard)

    assert await FakeCatalogProvider.model_catalog(_workspace(tmp_path), force=True) == _ROWS


@pytest.mark.asyncio
async def test_catalog_request_deadline_does_not_cancel_an_invalidated_probe(monkeypatch, tmp_path: Path) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    workspace = _workspace(tmp_path)
    entered = asyncio.Event()
    release = asyncio.Event()

    async def held_probe(root):
        entered.set()
        await release.wait()
        return _ROWS

    probe = AsyncMock(side_effect=held_probe)
    monkeypatch.setattr(FakeCatalogProvider, "_probe_catalog", probe)
    first = asyncio.create_task(FakeCatalogProvider.model_catalog(workspace))
    await entered.wait()
    try:
        FakeCatalogProvider.invalidate_model_catalog()
        monkeypatch.setattr(provider_module, "_CATALOG_REQUEST_TIMEOUT_S", 0.05)
        assert await asyncio.wait_for(FakeCatalogProvider.model_catalog(workspace), 1) == []
        assert not first.done()
        assert probe.await_count == 1
    finally:
        release.set()
        assert await first == []
    assert await FakeCatalogProvider.model_catalog(workspace) == _ROWS


@pytest.mark.asyncio
async def test_catalog_probes_again_once_the_ttl_has_passed(monkeypatch, tmp_path: Path) -> None:
    calls = _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    workspace = _workspace(tmp_path)
    clock = {"now": 1000.0}
    monkeypatch.setattr(provider_module, "time", SimpleNamespace(monotonic=lambda: clock["now"]))

    await FakeCatalogProvider.model_catalog(workspace)
    clock["now"] += 3599.0
    await FakeCatalogProvider.model_catalog(workspace)
    assert _session_news(calls) == 1  # still inside the hour: served from the cache

    clock["now"] += 2  # now past the hour since the first probe
    assert await FakeCatalogProvider.model_catalog(workspace) == _ROWS
    assert _session_news(calls) == 2


def _route_config(tmp_path: Path) -> CiaoConfig:
    config = CiaoConfig(
        pwa_auth_token="test",
        workspace_root=tmp_path,
        state_path=tmp_path / ".runtime" / "state.json",
        media_root=tmp_path / ".runtime" / "media",
    )
    config.workspaces = {"work": WorkspaceConfig(name="work", vault_root="work")}
    return config


def _models_request(config: CiaoConfig):
    from starlette.requests import Request

    return Request({
        "type": "http", "method": "GET", "path": "/api/models",
        "headers": [], "app": SimpleNamespace(state=SimpleNamespace(config=config)),
        "path_params": {}, "query_string": b"",
    })


@pytest.mark.asyncio
async def test_catalog_keeps_the_description_that_names_the_default_entry(
    monkeypatch, tmp_path: Path,
) -> None:
    # Claude Code's adapter describes its `default` entry by the model it runs;
    # the PWA names that entry by it instead of showing the word "Default".
    options = [
        {
            **_OPTIONS[0],
            "currentValue": "default",
            "options": [
                {"value": "default", "name": "Default (recommended)", "description": "Opus 4.5"},
                {"value": "m-b", "name": "Model B", "description": "  "},
                {"value": "m-c", "name": "Model C", "description": "Sonnet 4.5 · $3/$15 per Mtok"},
                {"value": "m-d", "name": "Model D", "description": "x" * 200},
            ],
        },
        _OPTIONS[1],
    ]
    _install(monkeypatch, tmp_path, config_options=options)
    monkeypatch.setattr(OpencodeAcpProvider, "model_catalog", AsyncMock(return_value=[]))

    rows = await FakeCatalogProvider.model_catalog(_workspace(tmp_path), force=True)
    assert rows == [
        {
            "model": "default", "label": "Default (recommended)",
            "variants": ["low", "high"], "description": "Opus 4.5",
        },
        {"model": "m-b", "label": "Model B", "variants": ["low", "high"]},
        # Only the part before " · ", and never more than 80 characters.
        {"model": "m-c", "label": "Model C", "variants": ["low", "high"], "description": "Sonnet 4.5"},
        {"model": "m-d", "label": "Model D", "variants": ["low", "high"], "description": "x" * 80},
    ]

    body = json.loads((await list_models(_models_request(_route_config(tmp_path)))).body)
    assert body["provider_catalog_evidence"]["fake"]["models"] == [
        {"id": "default", "label": "Default (recommended)", "description": "Opus 4.5"},
        {"id": "m-b", "label": "Model B"},
        {"id": "m-c", "label": "Model C", "description": "Sonnet 4.5"},
        {"id": "m-d", "label": "Model D", "description": "x" * 80},
    ]


def test_disabled_providers_are_not_probed_or_advertised(monkeypatch, tmp_path: Path) -> None:
    from ciao.app_settings import AppSettingsStore
    from ciao.provider_service import ProviderService
    from ciao.web.routes_api import provider_connection_action, _provider_config_payload_with_inventory

    config = _route_config(tmp_path)
    store = AppSettingsStore(tmp_path / "settings.json")
    request = _models_request(config)
    request.app.state.app_settings = store
    existing_chat = ProviderService(config, provider="codex")
    probes = []

    def probe(self, env, **context):
        probes.append(self.id)
        return {"name": self.id, "ok": False, "state": "not_installed"}

    monkeypatch.setattr(provider_registry.ProviderDescriptor, "status_probe", probe)
    inventory = Mock(return_value={})
    monkeypatch.setattr("ciao.opencode_cli.opencode_credential_inventory", inventory)
    for provider in provider_registry.provider_ids():
        request.scope["path_params"] = {"provider": provider, "action": "disable"}
        assert json.loads(asyncio.run(provider_connection_action(request)).body)["state"] == "disabled"
        assert probes == []

    AppSettingsStore(tmp_path / "settings.json").apply_to_config(config)
    inventory.reset_mock()
    assert all(row["state"] == "disabled" for row in _provider_config_payload_with_inventory(config)["connections"].values())
    assert not probes
    inventory.assert_not_called()
    catalog = AsyncMock(return_value=[])
    monkeypatch.setattr("ciao.web.routes_api._acp_catalog", catalog)
    body = json.loads(asyncio.run(list_models(request)).body)
    catalog.assert_not_awaited()
    assert body["providers"] == body["models"] == []
    assert body["provider_models"] == body["thinking_levels"] == {}
    with pytest.raises(ValueError, match="Codex is disabled"):
        existing_chat.ensure_provider("codex")
    request.scope["path_params"] = {"provider": "codex", "action": "verify"}
    assert asyncio.run(provider_connection_action(request)).status_code == 409
    request.scope["path_params"] = {"provider": "codex", "action": "enable"}
    assert json.loads(asyncio.run(provider_connection_action(request)).body)["state"] == "not_installed"
    assert probes == ["codex"]


def test_archiving_invalidates_every_acp_catalog(monkeypatch, tmp_path: Path) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    invalidated: list[str] = []

    def invalidate(cls) -> None:
        invalidated.append(cls.spec.id)

    monkeypatch.setattr(FakeCatalogProvider, "invalidate_model_catalog", classmethod(invalidate))
    _only_fake_descriptor(monkeypatch)

    _invalidate_all_acp_catalogs()

    assert invalidated == ["fake"]


@pytest.mark.asyncio
async def test_list_models_refresh_query_forces_acp_refresh(monkeypatch, tmp_path: Path) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    force_values: list[bool] = []

    async def refresh(cls, workspace_root: Path, *, force: bool = False):
        force_values.append(force)
        return []

    monkeypatch.setattr(FakeCatalogProvider, "model_catalog", classmethod(refresh))
    registered = provider_registry.descriptors()
    fake_descriptor = next(item for item in registered if item.id == "fake")
    monkeypatch.setattr(provider_registry, "descriptors", lambda: (fake_descriptor,))
    request = _models_request(_route_config(tmp_path))
    request.scope["query_string"] = b"refresh=1"

    await list_models(request)

    assert force_values == [True]


def test_list_models_includes_acp_provider_catalog(monkeypatch, tmp_path: Path) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    monkeypatch.setattr(OpencodeAcpProvider, "model_catalog", AsyncMock(return_value=[]))
    config = _route_config(tmp_path)

    body = json.loads(asyncio.run(list_models(_models_request(config))).body)

    assert body["provider_models"]["fake"] == ["m-a", "m-b"]
    assert body["provider_defaults"]["fake"] == "m-a"
    assert body["provider_catalog_evidence"]["fake"] == {
        "status": "observed",
        "source": "acp_config_options",
        "models": [{"id": "m-a", "label": "Model A"}, {"id": "m-b", "label": "Model B"}],
        "reason": None,
    }
    assert body["model_reasoning_levels"]["m-a"] == ["low", "high"]
    assert {item["id"] for item in body["providers"]} >= {"fake"}


def test_list_models_takes_the_opencode_catalog_from_the_acp_probe_only(
    monkeypatch, tmp_path: Path
) -> None:
    """The HTTP opencode catalog is no longer read: /api/models asks the ACP provider."""
    from ciao.providers.acp.agents import OpencodeAcpProvider

    http_catalog = AsyncMock(side_effect=AssertionError("the HTTP opencode catalog must not run"))
    acp_catalog = AsyncMock(return_value=[{"model": "oc/a", "label": "OC A", "variants": []}])
    monkeypatch.setattr(OpencodeAcpProvider, "model_catalog", http_catalog)
    monkeypatch.setattr(OpencodeAcpProvider, "model_catalog", acp_catalog)
    config = _route_config(tmp_path)

    body = json.loads(asyncio.run(list_models(_models_request(config))).body)

    assert body["provider_models"]["opencode"] == ["oc/a"]
    assert body["backends"]["opencode"] is True
    http_catalog.assert_not_awaited()
    acp_catalog.assert_awaited()


def test_list_models_keeps_an_acp_provider_empty_when_its_probe_fails(
    monkeypatch, tmp_path: Path
) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS, new_error="boom")
    monkeypatch.setattr(OpencodeAcpProvider, "model_catalog", AsyncMock(return_value=[]))
    config = _route_config(tmp_path)

    body = json.loads(asyncio.run(list_models(_models_request(config))).body)

    assert body["provider_models"]["fake"] == []
    assert body["provider_catalog_evidence"]["fake"]["status"] == "unknown"
    assert "opencode" in body["provider_models"]  # the route still answers for the others


@pytest.mark.asyncio
async def test_models_response_rechecks_cached_provider_after_a_peer_probe_waits(
    monkeypatch, tmp_path: Path
) -> None:
    _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    workspace = _workspace(tmp_path)
    fresh = {"model": "opencode/fresh", "label": "Fresh", "variants": []}
    stale = {"model": "opencode/stale", "label": "Stale", "variants": []}
    state = {"row": stale}
    fake_entered = asyncio.Event()
    release_fake = asyncio.Event()

    async def fake_opencode_probe(cls, root):
        return [dict(state["row"])]

    async def held_fake_probe(cls, root):
        fake_entered.set()
        await release_fake.wait()
        return _ROWS

    monkeypatch.setattr(OpencodeAcpProvider, "_probe_catalog", classmethod(fake_opencode_probe))
    monkeypatch.setattr(FakeCatalogProvider, "_probe_catalog", classmethod(held_fake_probe))
    monkeypatch.setattr(
        provider_registry,
        "descriptors",
        lambda: tuple(item for item in provider_registry._DESCRIPTORS if item.id in {"fake", "opencode"}),
    )
    await OpencodeAcpProvider.model_catalog(workspace)
    request = _models_request(_route_config(tmp_path))
    pending = asyncio.create_task(list_models(request))
    await fake_entered.wait()
    state["row"] = fresh
    provider_module.invalidate_acp_catalog("opencode")
    release_fake.set()

    response = await pending
    body = json.loads(response.body)
    assert body["provider_models"]["opencode"] == ["opencode/fresh"]
    assert body["provider_models"]["fake"] == ["m-a", "m-b"]


_DELETE_ADVERTISED = {"sessionCapabilities": {"delete": {}, "close": {}}}


@pytest.mark.asyncio
async def test_catalog_probe_session_is_deleted_when_the_agent_advertises_delete(
    monkeypatch, tmp_path: Path
) -> None:
    calls = _install(monkeypatch, tmp_path, config_options=_OPTIONS, initialize=_DELETE_ADVERTISED)

    assert await FakeCatalogProvider.model_catalog(_workspace(tmp_path), force=True) == _ROWS
    new_id = _session_ids(calls, "session/new")[0]
    # The probe leaves nothing in the user's CLI history: deleted, not merely closed.
    assert _session_ids(calls, "session/delete") == [new_id]
    assert _session_ids(calls, "session/close") == []


@pytest.mark.asyncio
async def test_catalog_probe_session_is_closed_when_delete_is_not_advertised(
    monkeypatch, tmp_path: Path
) -> None:
    calls = _install(monkeypatch, tmp_path, config_options=_OPTIONS, initialize={"sessionCapabilities": {"close": {}}})

    assert await FakeCatalogProvider.model_catalog(_workspace(tmp_path), force=True) == _ROWS
    assert _session_ids(calls, "session/delete") == []
    assert _session_ids(calls, "session/close") == _session_ids(calls, "session/new")


@pytest.mark.asyncio
async def test_catalog_keeps_rows_when_the_probe_delete_fails_and_logs_no_adapter_text(
    monkeypatch, tmp_path: Path, caplog
) -> None:
    _install(
        monkeypatch, tmp_path, config_options=_OPTIONS, initialize=_DELETE_ADVERTISED,
        delete_error="secret-token /private/path boom",
    )
    caplog.set_level(logging.WARNING)

    assert await FakeCatalogProvider.model_catalog(_workspace(tmp_path), force=True) == _ROWS
    assert "secret-token" not in caplog.text and "/private/path" not in caplog.text


@pytest.mark.asyncio
async def test_verify_invalidates_the_acp_catalog_cache(monkeypatch, tmp_path: Path) -> None:
    calls = _install(monkeypatch, tmp_path, config_options=_OPTIONS)
    workspace = _workspace(tmp_path)
    await FakeCatalogProvider.model_catalog(workspace)
    assert _session_news(calls) == 1

    provider_module.invalidate_acp_catalog(FakeCatalogProvider.spec.id)
    await FakeCatalogProvider.model_catalog(workspace)
    assert _session_news(calls) == 2


def _session_ids(calls: Path, method: str) -> list[str]:
    return [call["params"]["sessionId"] for call in read_calls(calls) if call["method"] == method]


@pytest.mark.asyncio
async def test_verify_drops_the_cached_acp_catalog_so_the_next_read_probes(
    monkeypatch, tmp_path: Path
) -> None:
    """The opencode verify action clears the ACP catalog cache, not only the HTTP one."""
    from starlette.requests import Request

    from ciao.web import routes_api

    workspace = _workspace(tmp_path)
    key = ("opencode", str(workspace))
    provider_module._catalog_cache[key] = (provider_module.time.monotonic(), list(_ROWS))
    monkeypatch.setattr(
        routes_api, "_provider_config_payload_with_inventory",
        lambda _config: {"connections": {"opencode": {}}},
    )
    request = Request({
        "type": "http", "method": "POST",
        "path": "/api/settings/providers/opencode/verify",
        "headers": [],
        "app": SimpleNamespace(state=SimpleNamespace(config=SimpleNamespace(workspace_root=workspace))),
        "path_params": {"provider": "opencode", "action": "verify"},
        "query_string": b"",
    })

    response = await routes_api.provider_connection_action(request)

    assert response.status_code == 200
    assert key not in provider_module._catalog_cache
