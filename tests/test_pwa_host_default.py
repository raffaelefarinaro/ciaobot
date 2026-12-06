"""Tests for the bind address: the engine always listens on every interface.

Issue #389: the dataclass default said loopback while the fallback (and the
actual server bind) said all interfaces. The bind address is no longer a
setting at all: neither a stored `pwa_host` in `app_settings.json` nor the
retired `PWA_HOST` variable changes it.
"""

from __future__ import annotations

import dataclasses
import json
from pathlib import Path

from ciao.config import CiaoConfig


def _workspace(tmp_path: Path, settings: dict | None = None) -> dict[str, str]:
    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    if settings is not None:
        (runtime / "app_settings.json").write_text(json.dumps(settings), encoding="utf-8")
    return {"CIAO_WORKSPACE": str(tmp_path), "PWA_AUTH_TOKEN": "t"}


def test_pwa_host_binds_all_interfaces():
    assert CiaoConfig.from_env({}).pwa_host == "0.0.0.0"


def test_pwa_host_dataclass_default_is_all_interfaces():
    # CiaoConfig has many required fields; compare the dataclass default via
    # dataclasses.fields instead of constructing an instance.
    field = next(
        f for f in dataclasses.fields(CiaoConfig) if f.name == "pwa_host"
    )
    assert field.default == "0.0.0.0" == CiaoConfig.from_env({}).pwa_host


def test_a_stored_bind_address_from_an_older_install_is_ignored(tmp_path: Path):
    env = _workspace(tmp_path, {"pwa_host": "127.0.0.1"})
    assert CiaoConfig.from_env(env).pwa_host == "0.0.0.0"


def test_the_retired_env_variable_is_neither_read_nor_imported(tmp_path: Path):
    env = {**_workspace(tmp_path), "PWA_HOST": "127.0.0.1"}
    config = CiaoConfig.from_env(env)
    assert config.pwa_host == "0.0.0.0"
    assert "PWA_HOST" not in config.legacy_env_settings
