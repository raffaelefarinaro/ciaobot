"""A connected index is only read or written for the currently registered source."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from ciao.control_plane import CiaoControlPlane, McpPrincipal


def _note(path: Path, title: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"---\ntype: note\n---\n# {title}\n", encoding="utf-8")


# -- after the re-rooting the index is per root ------------------------------


def test_stale_server_workspace_root_cannot_authorize_new_registration(tmp_path, monkeypatch):
    from ciao import fts_search
    from ciao.config import CiaoConfig, WorkspaceConfig
    from ciao.control_plane import ControlPlaneError

    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    (runtime / "vault-index-ownership.json").write_text(
        json.dumps({"roots": [{"path": str(tmp_path), "owner": "external"}]}),
        encoding="utf-8",
    )
    old = tmp_path / "old"
    new = tmp_path / "new"
    _note(old / "Old.md", "privateword")
    _note(new / "New.md", "replacement")
    config = CiaoConfig(pwa_auth_token="t", workspace_root=tmp_path, state_path=runtime / "state.json",
                        media_root=runtime, workspaces={"personal": WorkspaceConfig("personal", str(old))})
    registry = runtime / "workspaces.json"
    # Another process saved the new root. The live server still holds its
    # previous config, so generation checks alone would all pass.
    registry.write_text(json.dumps([{"name": "personal", "vault_root": str(new)}]))
    plane = CiaoControlPlane(config, project_chat_manager=SimpleNamespace(_workspace_vault_root=lambda _: old),
                             schedule_manager=SimpleNamespace())
    principal = McpPrincipal(token_id="t", chat_id="c", project_id="p", workspace="personal", provider="claude")
    monkeypatch.setattr(fts_search, "read_connected_note", lambda *args: pytest.fail("read obsolete root"))
    with pytest.raises(ControlPlaneError, match="Source is no longer registered") as failure:
        asyncio.run(plane.vault_search(principal, "privateword"))
    assert failure.value.code == "workspace_changed"
    database = fts_search.connected_db_path(runtime, old)
    with fts_search.connected_index_connection(database) as conn:
        fts_search.init_db(conn)
        namespace = fts_search.adopted_vault_key_prefix(old, "personal")
        assert fts_search.connected_entries(conn, namespace) is None
        assert not fts_search.search_vault(conn, "privateword", path_prefix=namespace)


def test_lookup_rechecks_a_preselected_link_against_the_pinned_registry(tmp_path, monkeypatch):
    from ciao import fts_search
    from ciao.config import SharedBrainLink

    install = tmp_path / "install"
    runtime = install / ".runtime"
    runtime.mkdir(parents=True)
    former = tmp_path / "former-link" / "notes"
    current = tmp_path / "current-link" / "notes"
    _note(former / "Old.md", "oldword")
    _note(current / "Current.md", "currentword")
    (runtime / "workspaces.json").write_text(json.dumps([{
        "name": "personal", "vault_root": "memory-vault/personal",
        "shared_brains": [{"name": "team", "path": str(current.parent),
                           "identity": "github.com/example/current", "lifetime_id": "new-link"}],
    }]))
    read = fts_search.read_connected_note
    reads = []

    def observed(root, rel):
        reads.append(root / rel)
        return read(root, rel)

    monkeypatch.setattr(fts_search, "read_connected_note", observed)
    with pytest.raises(fts_search.ConnectedWorkspaceChanged, match="Source is no longer registered"):
        fts_search.lookup_connected_entries(former, "personal", runtime, install, refresh=True)
    assert reads == []
    assert [e.title for e in fts_search.lookup_connected_entries(current, "personal", runtime, install,
                                                                 refresh=True, link=SharedBrainLink(
                                                                     "team", str(current.parent),
                                                                     "github.com/example/current", "new-link"))] == ["currentword"]
    assert reads == [current / "Current.md"]
    database = fts_search.connected_db_path(runtime, former)
    with fts_search.connected_index_connection(database) as conn:
        prefix = fts_search.adopted_vault_key_prefix(former, "personal")
        assert fts_search.connected_entries(conn, prefix) is None
        assert not fts_search.search_vault(conn, "oldword", path_prefix=prefix)


@pytest.mark.parametrize("changed", ["identity", "lifetime_id", "legacy"])
def test_independently_loaded_stale_link_cannot_index_same_path_replacement(tmp_path, monkeypatch, changed, capsys):
    from ciao import cli, config as config_module, fts_search
    from ciao.config import configured_connected_workspace

    install = tmp_path / "install"
    runtime = install / ".runtime"
    runtime.mkdir(parents=True)
    linked = tmp_path / "linked"
    notes = linked / "notes"
    _note(notes / "Topic.md", "privateword")
    env = {"CIAO_WORKSPACE": str(install), "CIAO_RUNTIME_ROOT": str(runtime),
           "CIAO_ACTIVE_WORKSPACE": "personal", "PWA_AUTH_TOKEN": "test"}
    row = {"name": "team", "path": str(linked), "identity": "github.com/example/first", "lifetime_id": "first"}

    if changed == "legacy":
        del row["lifetime_id"]

    def save():
        staging = runtime / "workspaces.tmp"
        staging.write_text(json.dumps([{
            "name": "personal", "vault_root": "memory-vault/personal", "shared_brains": [row],
        }]))
        staging.replace(runtime / "workspaces.json")

    save()
    stale = configured_connected_workspace(env, notes)
    assert stale is not None and stale.link is not None
    if changed != "legacy":
        row[changed] = "github.com/example/replacement" if changed == "identity" else "second"
    save()
    fresh = configured_connected_workspace(env, notes)
    assert fresh is not None and fresh.link is not None
    original_read = fts_search.read_connected_note
    reads = []

    def observed(root, rel):
        reads.append(root / rel)
        return original_read(root, rel)

    monkeypatch.setattr(fts_search, "read_connected_note", observed)
    for refresh in (False, True):
        with pytest.raises(fts_search.ConnectedWorkspaceChanged, match="Shared brain registration changed"):
            fts_search.lookup_connected_entries(notes, stale.name, runtime, install,
                                                refresh=refresh, link=stale.link)
    # The process selected its source from stale state before this request's
    # generation was captured. Exercise the actual CLI handoff too.
    with monkeypatch.context() as stale_process:
        for key, value in env.items():
            stale_process.setenv(key, value)
        stale_process.setattr(config_module, "configured_connected_workspace", lambda *a, **kw: stale)
        assert cli.main(["vault-search", "privateword", "--vault-root", str(notes)]) == 1
        assert "Shared brain registration changed" in capsys.readouterr().err
    assert reads == []
    database = fts_search.connected_db_path(runtime, notes)
    old_key = fts_search.adopted_vault_key_prefix(notes, stale.name, link=stale.link)
    new_key = fts_search.adopted_vault_key_prefix(notes, fresh.name, link=fresh.link)
    assert old_key != new_key
    with fts_search.connected_index_connection(database) as conn:
        fts_search.init_db(conn)
        assert conn.execute("SELECT COUNT(*) FROM vault_fts").fetchone() == (0,)
        assert conn.execute("SELECT COUNT(*) FROM connected_indexes").fetchone() == (0,)
    entries = fts_search.lookup_connected_entries(notes, fresh.name, runtime, install, link=fresh.link)
    assert [e.title for e in entries] == ["privateword"]
    assert reads == [notes / "Topic.md"]
    with fts_search.connected_index_connection(database) as conn:
        assert not fts_search.search_vault(conn, "privateword", path_prefix=old_key)
        assert fts_search.search_vault(conn, "privateword", path_prefix=new_key)
