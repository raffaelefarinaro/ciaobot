"""The credential-adjacency predicate that guards vault-persisted file reads (#1746)."""

from __future__ import annotations

from pathlib import Path

import pytest

from ciao.execution_modes import is_credential_adjacent

_ROOT = Path("/a")


@pytest.mark.parametrize(
    ("parts", "expected"),
    [
        ((".runtime", "x"), True),
        ((".runtime", "x", "y", "z"), True),
        (("secrets", "d", "k"), True),
        ((".env",), True),
        ((".env.local",), True),
        (("notes", "env.md"), False),
        (("notes", ".envelope"), False),
        (("my-secrets-notes", "x.md"), False),
        # Case-insensitive on every platform: macOS volumes
        # resolve these to the same store (#1746 review round 1).
        ((".ENV",), True),
        ((".Env.Local",), True),
        (("Secrets", "d", "k"), True),
        ((".RUNTIME", "a", "b"), True),
        # `.env` variants beyond `.env.*`.
        ((".envrc",), True),
        ((".env-local",), True),
        ((".env_prod",), True),
        ((".envelope",), False),
    ],
)
def test_is_credential_adjacent(parts: tuple[str, ...], expected: bool) -> None:
    assert is_credential_adjacent(_ROOT.joinpath(*parts)) is expected


def test_claude_denylist_is_trim_plus_extras_only(tmp_path: Path) -> None:
    from ciao.claude_trim import trim_tool_denies
    from ciao.config import CiaoConfig, WorkspaceConfig

    runtime = tmp_path / ".runtime"
    config = CiaoConfig(
        pwa_auth_token="t",
        workspace_root=tmp_path,
        state_path=runtime / "state.json",
        media_root=runtime / "media",
    )
    config.workspaces["work"] = WorkspaceConfig(
        name="work", vault_root="memory-vault/work", disallowed_tools=["Bash"]
    )

    denies = config.disallowed_tools_for_workspace("work")

    assert denies == [*trim_tool_denies({}), "Bash"]
    assert not [d for d in denies if any(m in d for m in (".env", ".runtime", "secrets"))]
