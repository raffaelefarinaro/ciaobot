"""The workspace registry is credential-adjacent, and no agent operation writes workspace settings."""

from __future__ import annotations

from pathlib import Path

from ciao.execution_modes import is_credential_adjacent
from ciao.mcp_server import OPERATIONS


def test_agent_surface_has_no_operation_that_writes_workspace_settings() -> None:
    assert [op.name for op in OPERATIONS if op.name.startswith("workspace")] == ["workspaces_list"]


def test_workspace_registry_is_credential_adjacent() -> None:
    registry = Path("/home/user/workspace/.runtime/workspaces.json")
    assert is_credential_adjacent(registry)
