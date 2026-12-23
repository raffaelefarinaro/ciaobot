import ctypes
import io
import json
import os
import shutil
import struct
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest
from starlette.testclient import TestClient

from ciao import shared_brain_graph as graph, workspace_archive
from ciao.config import CiaoConfig, SharedBrainLink, WorkspaceConfig
from ciao.web.app import create_app
from tests.session import signed_in


URL = "/api/vault/shared-brain-graph"
SYNTHETIC_GIT_ORIGIN = "https://example.invalid/org/team.git"


def test_shared_yaml_aliases_never_reach_construction(monkeypatch):
    def refuse(*args):
        pytest.fail("parser constructed aliased frontmatter")

    monkeypatch.setattr(graph.vault_index, "_parse_frontmatter", refuse)
    scan = graph.Scan()
    graph._parse_note("---\nx: &x [1]\ny: [*x, *x]\n---\n# One", Path("A.md"), "id", False, scan)
    assert scan.truncated


def note(root: Path, relative: str, body: str) -> None:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")


def approved_identity(path: Path) -> graph.folder_io.RegistrationIdentity:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        identity = graph.folder_io.directory_registration_identity(fd)
    finally:
        os.close(fd)
    if identity is None:
        pytest.skip("filesystem does not expose a directory registration identity")
    return identity


@pytest.fixture
def setup(tmp_path):
    install = tmp_path / "install"
    roots = {name: tmp_path / name for name in ("team", "other", "disabled", "gone")}
    for name in ("team", "other", "disabled"):
        roots[name].mkdir()
    state = install / ".runtime"
    state.mkdir(parents=True)
    config = CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=install,
        vault_root=install / "memory-vault",
        state_path=state / "state.json",
        media_root=state / "media",
        workspaces={
            workspace: WorkspaceConfig(
                name=workspace,
                vault_root=f"memory-vault/{workspace}",
                shared_brains=[
                    SharedBrainLink(
                        name=name, path=str(roots[name]), identity=f"folder:{roots[name]}",
                        kind="folder", enabled=name != "disabled",
                        directory_identity=(
                            approved_identity(roots[name])
                            if roots[name].exists() else None
                        ),
                    )
                    for name in names
                ],
            )
            for workspace, names in (("personal", ("team", "disabled", "gone")), ("work", ("other",)))
        },
    )
    config.persist_workspace_registry()
    return config, roots


def test_nested_project_brain_is_never_scanned_from_parent(setup):
    from ciao.brain_management import find_notes

    config, roots = setup
    restricted = roots["team"] / "restricted"
    note(restricted, "Private.md", "# Scoped subject")
    workspace = config.workspace("personal")
    workspace.shared_brains.append(SharedBrainLink(
        name="reserved", identity=f"folder:{restricted}", kind="folder", path=str(restricted),
        project_ids=("special",), directory_identity=approved_identity(restricted),
    ))
    config.persist_workspace_registry()
    with pytest.raises(ValueError):
        find_notes(config, workspace, workspace.shared_brains[0], "Scoped", 5)
    registration = graph.ConnectedRegistration.capture(config.state_path.parent)
    data = graph.build_graph(config, workspace, registration)
    assert data["brains"][0]["status"] == "unavailable"
    assert "Scoped subject" not in str(data)


def test_graph_auth_scope_notes_and_explicit_citations(setup):
    config, roots = setup
    note(roots["team"], "A.md", "# Shared A\n\n[real link](pages/B.md)\n\n[broken](Wrong/B.md)\n")
    note(roots["team"], "pages/B.md", "# Shared B\n")
    note(roots["other"], "A.md", "# Other A\n")
    note(roots["disabled"], "Secret.md", "# Disabled title\n")
    note(
        config.agent_vault_root("personal"), "Home.md",
        "---\ntitle: Own note\nrelated: ['team:pages/B.md', 'team:B.md', 'other:A.md']\n---\n"
        "```\n[Example](team:A.md)\n```\n",
    )
    client = TestClient(create_app(config))
    assert client.get(f"{URL}?workspace=personal").status_code == 401
    signed_in(client)
    assert client.get(URL).status_code == 400
    assert client.get(f"{URL}?workspace=missing").status_code == 404

    response = client.get(f"{URL}?workspace=personal")
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    data = response.json()
    assert data["workspace"] == "personal"
    team, disabled, gone = data["brains"]
    assert [row["status"] for row in (team, disabled, gone)] == ["available", "disabled", "unavailable"]
    assert [row["name"] for row in data["brains"]] == ["team", "disabled", "gone"]
    assert disabled["nodes"] == gone["nodes"] == []
    a, b = team["nodes"]
    assert [a["title"], b["title"]] == ["Shared A", "Shared B"]
    assert team["edges"] == [{"source": a["id"], "target": b["id"]}]
    assert data["citations"] == [{"source": "personal/memory-vault/Home.md", "target": b["id"]}]
    assert data["connections"] == [
        {"source": "personal", "target": team["id"]},
        {"source": "personal", "target": gone["id"]},
    ]
    assert str(config.workspace_root.parent) not in response.text
    assert "Disabled title" not in response.text
    assert "Other A" not in response.text

    switched = client.get(f"{URL}?workspace=work").json()
    assert [node["title"] for node in switched["brains"][0]["nodes"]] == ["Other A"]
    assert switched["brains"][0]["nodes"][0]["id"] != a["id"]
    assert switched["citations"] == []


def test_v110_registry_can_link_folder_and_git_through_picker_and_show_both_on_map(tmp_path, monkeypatch):
    install = tmp_path / "install"
    runtime = install / ".runtime"
    runtime.mkdir(parents=True)
    # v1.10.0 persist_workspace_registry wrote this list without shared links or lifetimes.
    registry = runtime / "workspaces.json"
    registry.write_text(json.dumps([{
        "name": "personal", "vault_root": "personal", "default_provider": "claude",
        "disallowed_tools": None, "claude_ai_connectors": True, "gws_profile": "", "color": "pink",
    }]), encoding="utf-8")
    config = CiaoConfig.from_env({
        "PWA_AUTH_TOKEN": "test-token", "CIAO_WORKSPACE": str(install),
        "CIAO_RUNTIME_ROOT": str(runtime),
    })
    plain = (tmp_path / "Reading Notes").resolve()
    checkout = (tmp_path / "Team Checkout").resolve()
    plain.mkdir()
    approved_identity(plain)
    subprocess.run(["git", "init", "-q", str(checkout)], check=True)
    subprocess.run(["git", "-C", str(checkout), "config", "extensions.worktreeConfig", "true"], check=True)
    subprocess.run([
        "git", "-C", str(checkout), "config", "--worktree", "remote.origin.url", SYNTHETIC_GIT_ORIGIN,
    ], check=True)
    note(plain, "Folder.md", "# Reading from a folder\n")
    note(checkout, "Checkout.md", "# Reading from a Git checkout\n")
    monkeypatch.setattr(graph.shared_brain, "schedule_update", lambda *_: None)
    client = signed_in(TestClient(create_app(config)))
    assert client.get(URL, params={"workspace": "personal"}).json()["brains"] == []

    settings = "/api/workspaces/personal"
    listing = client.get("/api/shared-brain-folders", params={"path": str(tmp_path)}).json()
    assert {str(plain), str(checkout)} <= {row["path"] for row in listing["dirs"]}
    revision = client.get(settings + "/shared-brains").json()["revision"]
    rows = []
    for path in (plain, checkout):
        response = client.get(settings + "/shared-brains/preview", params={"path": str(path), "revision": revision})
        assert response.status_code == 200, response.text
        found = response.json()
        row = {"name": found["name"], "path": found["path"], "kind": found["kind"]}
        if path == checkout:
            assert found["sync"]["origin"] == SYNTHETIC_GIT_ORIGIN
            row["sync_approval"] = found["sync"]["approval"]
        else:
            assert found["sync"] is None
        rows.append(row)
    response = client.patch(settings, json={"shared_brains": rows, "shared_brains_if": revision})
    assert response.status_code == 200, response.text
    assert "directory_identity" not in response.text and "sync_approval" not in response.text
    saved = json.loads(registry.read_text(encoding="utf-8"))[0]["shared_brains"]
    assert all(row["directory_identity"] for row in saved)
    assert "sync_approval" not in saved[0] and saved[1]["sync_approval"] == rows[1]["sync_approval"]

    response = client.get(URL, params={"workspace": "personal"})
    assert response.status_code == 200, response.text
    assert str(tmp_path) not in response.text
    assert [(brain["name"], brain["kind"], brain["status"], [node["title"] for node in brain["nodes"]])
            for brain in response.json()["brains"]] == [
        ("reading-notes", "folder", "available", ["Reading from a folder"]),
        ("team-checkout", "git", "available", ["Reading from a Git checkout"]),
    ]

    subprocess.run([
        "git", "-C", str(checkout), "config", "--worktree", "remote.origin.url",
        "https://example.invalid/org/Team.git",
    ], check=True)
    brains = client.get(URL, params={"workspace": "personal"}).json()["brains"]
    assert [(brain["status"], len(brain["nodes"])) for brain in brains] == [
        ("available", 1), ("unavailable", 0),
    ]


def test_traversal_stays_under_the_linked_root(setup, monkeypatch):
    config, roots = setup
    team = roots["team"]
    note(roots["other"], "Sensitive.md", "# Outside title")
    note(team, "Visible.md", "# Visible\n\n[escape](../other/Sensitive.md)")
    (team / "Linked.md").symlink_to(roots["other"] / "Sensitive.md")
    (team / "linked-tree").symlink_to(roots["other"], target_is_directory=True)
    os.link(roots["other"] / "Sensitive.md", team / "Hardlink.md")
    os.mkfifo(team / "Pipe.md")
    reads = []
    real_read = graph.folder_io.read_regular

    def observe(fd, name, limit, **kwargs):
        reads.append(name)
        return real_read(fd, name, limit, **kwargs)

    monkeypatch.setattr(graph.folder_io, "read_regular", observe)
    client = signed_in(TestClient(create_app(config)))
    result = client.get(f"{URL}?workspace=personal").json()
    assert [node["title"] for node in result["brains"][0]["nodes"]] == ["Visible"]
    assert result["brains"][0]["edges"] == []
    assert reads == ["Visible.md"]

    team.rename(team.with_name("old-team"))
    team.symlink_to(roots["other"], target_is_directory=True)
    reads.clear()
    result = client.get(f"{URL}?workspace=personal").json()
    assert result["brains"][0]["status"] == "unavailable"
    assert reads == []


def test_swapped_note_symlink_is_refused_at_open(setup, monkeypatch):
    config, roots = setup
    target = roots["team"] / "Note.md"
    note(roots["team"], target.name, "# Previously safe")
    note(roots["other"], "Outside.md", "# Outside title")
    real_read = graph.folder_io.read_regular

    def swap(fd, name, limit, **kwargs):
        if name == target.name:
            target.unlink()
            target.symlink_to(roots["other"] / "Outside.md")
        return real_read(fd, name, limit, **kwargs)

    monkeypatch.setattr(graph.folder_io, "read_regular", swap)
    result = signed_in(TestClient(create_app(config))).get(f"{URL}?workspace=personal")
    brain = result.json()["brains"][0]
    assert brain["nodes"] == []
    assert brain["truncated"]


@pytest.mark.parametrize("change", ["unlink", "disable", "relink"])
def test_registration_change_during_read_revokes_the_payload(setup, monkeypatch, change):
    config, roots = setup
    note(roots["team"], "A.md", "# Private after revocation")
    real_scan = graph._scan
    workspace = config.workspaces["personal"]
    old_link = workspace.shared_brains[0]

    def change_registration(root, **kwargs):
        scan = real_scan(root, **kwargs)
        if root == roots["team"]:
            if change == "unlink":
                links = workspace.shared_brains[1:]
            else:
                updated = replace(old_link, enabled=False) if change == "disable" else replace(
                    old_link, lifetime_id="replacement-lifetime",
                )
                links = [updated, *workspace.shared_brains[1:]]
            config.workspaces["personal"] = replace(workspace, shared_brains=links)
            config.persist_workspace_registry()
        return scan

    monkeypatch.setattr(graph, "_scan", change_registration)
    client = signed_in(TestClient(create_app(config)))
    response = client.get(f"{URL}?workspace=personal")
    assert response.status_code == 409
    assert response.json() == {"error": "workspace registration changed"}


def test_obsolete_link_lifetime_cannot_read_root(setup, monkeypatch):
    config, _ = setup
    workspace = config.workspaces["personal"]
    workspace.shared_brains[0] = replace(workspace.shared_brains[0], lifetime_id="obsolete-lifetime")
    monkeypatch.setattr(graph, "_scan", lambda *args, **kwargs: pytest.fail("read without a live lifetime"))
    client = signed_in(TestClient(create_app(config)))
    assert client.get(f"{URL}?workspace=personal").status_code == 409


def test_ignores_and_file_caps_apply_before_reading(setup, monkeypatch):
    config, roots = setup
    team = roots["team"]
    note(team, ".ciaoignore", "ignored/\n")
    for index in range(5):
        note(team, f"ignored/{index}.md", "# Skipped before file budget")
    note(team, "A-oversized.md", "x" * 129)
    note(team, "B.md", "# Kept B")
    note(team, "C.md", "# Kept C")
    note(team, "D.md", "# Omitted")
    monkeypatch.setattr(graph, "MAX_FILE_BYTES", 128)
    monkeypatch.setattr(graph, "MAX_SHARED_NOTES", 2)
    reads = []
    real_read = graph.folder_io.read_regular

    def observe(fd, name, limit, **kwargs):
        reads.append((name, limit))
        return real_read(fd, name, limit, **kwargs)

    monkeypatch.setattr(graph.folder_io, "read_regular", observe)
    data = signed_in(TestClient(create_app(config))).get(f"{URL}?workspace=personal").json()
    assert reads == [(".ciaoignore", 129), ("B.md", 129), ("C.md", 129)]
    assert data["brains"][0]["truncated"]
    assert [node["title"] for node in data["brains"][0]["nodes"]] == ["Kept B", "Kept C"]


def test_citation_and_local_edge_budgets_keep_only_genuine_edges(setup, monkeypatch):
    config, roots = setup
    note(roots["team"], "A.md", "# A\n[B](B.md)\n[C](C.md)\n")
    note(roots["team"], "B.md", "# B")
    note(roots["team"], "C.md", "# C")
    note(
        config.agent_vault_root("personal"), "Home.md",
        "# Home\n\n~~~\nSource: `team:C.md`\n~~~\n\n"
        "    [indented code](team:C.md)\n![image](team:C.md)\n"
        "- Source: `team:A.md`\n[duplicate](team:A.md)\n[citation](team:B.md)\n",
    )
    monkeypatch.setattr(graph, "MAX_EDGES", 1)
    monkeypatch.setattr(graph, "MAX_CITATIONS", 1)
    data = signed_in(TestClient(create_app(config))).get(f"{URL}?workspace=personal").json()
    brain = data["brains"][0]
    first, second, omitted = brain["nodes"]
    assert brain["truncated"]
    assert brain["edges"] == [{"source": first["id"], "target": second["id"]}]
    assert [first["degree"], second["degree"], omitted["degree"]] == [1, 1, 0]
    assert data["citations_truncated"]
    assert data["citations"] == [{"source": "personal/memory-vault/Home.md", "target": first["id"]}]


def test_shared_notes_cite_other_linked_brains_using_exact_paths(setup):
    config, roots = setup
    personal = config.workspaces["personal"]
    personal.shared_brains = [link for link in personal.shared_brains if link.name != "gone"]
    personal.shared_brains.append(config.workspaces["work"].shared_brains[0])
    config.persist_workspace_registry()
    note(
        roots["team"], "A.md",
        "# A\n\n[Exact](other:docs/B.markdown)\n\\[Escaped](other:Code.md)\n"
        "````\nSource: `other:Code.md`\n`````\n"
        "`[Example](other:Code.md)`\n![image](other:Code.md)\n"
        "``[Double ticks](other:Code.md)``\n"
        "Text ``continued\n[Multiple lines](other:Code.md)\n`ends here``.\n"
        "[Ambiguous stem](other:B)\n[Wrong case](other:docs/b.markdown)\n"
        "[Traversal](other:../other/Code.md)\n",
    )
    note(roots["other"], "docs/B.markdown", "# Shared B")
    note(roots["other"], "Code.md", "# No genuine citation")
    data = signed_in(TestClient(create_app(config))).get(f"{URL}?workspace=personal").json()
    a = data["brains"][0]["nodes"][0]["id"]
    b = next(node["id"] for node in data["brains"][-1]["nodes"] if node["title"] == "Shared B")
    assert data["citations"] == [{"source": a, "target": b}]
    assert not data["citations_truncated"]


def test_directory_listing_is_capped_before_opening_candidates(setup, monkeypatch):
    config, roots = setup
    for index in range(10):
        note(roots["team"], f"{index}.md", f"# Note {index}")
    monkeypatch.setattr(graph, "MAX_ENTRIES", 3)
    reads = []
    real_read = graph.folder_io.read_regular

    def observe(fd, name, limit, **kwargs):
        reads.append(name)
        return real_read(fd, name, limit, **kwargs)

    monkeypatch.setattr(graph.folder_io, "read_regular", observe)
    data = signed_in(TestClient(create_app(config))).get(f"{URL}?workspace=personal").json()
    assert len(reads) == 3
    assert data["brains"][0]["truncated"]
    assert len(data["brains"][0]["nodes"]) == 3


def test_git_brain_verifies_origin_in_its_own_no_follow_config(setup, monkeypatch):
    config, roots = setup
    team = roots["team"]
    workspace = config.workspaces["personal"]
    workspace.shared_brains[0] = replace(
        workspace.shared_brains[0], kind="git", identity="example.invalid/org/team",
        sync_approval=graph.shared_brain._sync_approval(str(team), SYNTHETIC_GIT_ORIGIN),
    )
    config.persist_workspace_registry()
    monkeypatch.setattr(graph.shared_brain, "_git", lambda *args: pytest.fail("the map inspected a repository via Git"))
    note(team, "A.md", "# Local checkout note")
    note(team, ".git", "gitdir: ../somewhere-else")
    client = signed_in(TestClient(create_app(config)))
    assert client.get(f"{URL}?workspace=personal").json()["brains"][0]["status"] == "unavailable"

    (team / ".git").unlink()
    note(team, ".git/config", '[remote "origin"]\nurl = https://example.invalid/org/team.git')
    brain = client.get(f"{URL}?workspace=personal").json()["brains"][0]
    assert brain["kind"] == "git"
    assert brain["status"] == "available"
    assert [node["title"] for node in brain["nodes"]] == ["Local checkout note"]

    note(team, ".git/config", '[remote "origin"]\nurl = https://example.invalid/org/different.git')
    brain = client.get(f"{URL}?workspace=personal").json()["brains"][0]
    assert brain["status"] == "unavailable"
    assert brain["nodes"] == []


def test_unpinned_link_is_not_silently_approved_and_replaced_folder_is_refused(setup, monkeypatch):
    config, roots = setup
    team = roots["team"]
    renamed = team.with_name("original-team")
    team.rename(renamed)
    team.mkdir()
    note(team, "Different.md", "# Replacement content")
    client = signed_in(TestClient(create_app(config)))
    monkeypatch.setattr(graph.folder_io, "read_all", lambda *args: pytest.fail("read replacement content"))
    data = client.get(f"{URL}?workspace=personal").json()
    assert data["brains"][0]["status"] == "unavailable"
    assert data["citations_truncated"]

    workspace = config.workspaces["personal"]
    workspace.shared_brains[0] = replace(workspace.shared_brains[0], directory_identity=None)
    config.persist_workspace_registry()
    monkeypatch.setattr(graph, "_scan", lambda *args, **kwargs: pytest.fail("scanned an unpinned link"))
    data = client.get(f"{URL}?workspace=personal").json()
    assert data["brains"][0]["status"] == "unavailable"
    assert data["citations_truncated"]


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS registration identity")
@pytest.mark.parametrize("change", ["device", "volume", "file_id", "birth_time", "unsupported", "legacy"])
def test_macos_registration_pin_gates_note_reads(setup, monkeypatch, change):
    config, roots = setup
    team = roots["team"]
    note(team, "A.md", "# Shared note")
    note(config.agent_vault_root("personal"), "Home.md", "# Own note\n\n[shared](team:A.md)\n")
    workspace = config.workspaces["personal"]
    link = workspace.shared_brains[0]
    actual = os.stat(team)
    real_fstat = os.fstat

    if change == "device":
        # Capture a pin with a different device number, then scan using a
        # coherent current-boot descriptor chain and mount.
        with monkeypatch.context() as capture:
            capture.setattr(os, "fstat", lambda fd: SimpleNamespace(
                st_dev=actual.st_dev + 1, st_ino=actual.st_ino, st_birthtime=actual.st_birthtime,
            ))
            pin = approved_identity(team)
        workspace.shared_brains[0] = replace(link, directory_identity=pin)
    elif change == "legacy":
        legacy = (actual.st_dev, actual.st_ino, round(actual.st_birthtime * 1_000_000_000))
        workspace.shared_brains[0] = replace(link, directory_identity=legacy)
    else:
        volume, file_id, birth_ns = approved_identity(team)
        other_volume = "11111111-1111-4111-8111-111111111111"
        if volume == other_volume:
            other_volume = "22222222-2222-4222-8222-222222222222"
        observed = {
            "volume": (other_volume, file_id, birth_ns),
            "file_id": (volume, file_id + 1, birth_ns),
            "birth_time": (volume, file_id, birth_ns + 1),
            "unsupported": None,
        }[change]
        real_identity = graph.folder_io.directory_registration_identity

        def registration_identity(fd):
            return observed if real_fstat(fd).st_ino == actual.st_ino else real_identity(fd)

        monkeypatch.setattr(graph.folder_io, "directory_registration_identity", registration_identity)

    config.persist_workspace_registry()
    client = signed_in(TestClient(create_app(config)))
    if change != "device":
        monkeypatch.setattr(graph.Directory, "read", lambda *args: pytest.fail("read an unproved root"))
    response = client.get(f"{URL}?workspace=personal")
    assert response.status_code == 200
    data = response.json()
    brain = data["brains"][0]
    if change == "device":
        assert brain["status"] == "available"
        assert [node["title"] for node in brain["nodes"]] == ["Shared note"]
        assert len(data["citations"]) == 1
    else:
        assert brain["status"] == "unavailable"
        assert brain["nodes"] == data["citations"] == []


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS registration identity")
@pytest.mark.parametrize("invalid", [
    "missing_symbol", "failure", "short", "long", "missing_uuid", "zero_uuid", "unknown_capability",
    "unsupported_capability", "missing_file_id", "missing_birth", "bad_time",
])
def test_macos_bad_attributes_cannot_authorize_note_reads(setup, monkeypatch, invalid):
    config, roots = setup
    note(roots["team"], "A.md", "# Must not be read")
    real_fgetattrlist = graph.folder_io._fgetattrlist
    team_inode = roots["team"].stat().st_ino
    header = struct.Struct("=I5I")

    def fgetattrlist(fd, request, buffer, size, options):
        if os.fstat(fd).st_ino != team_inode:
            return real_fgetattrlist(fd, request, buffer, size, options)
        _, _, common, volume, *_ = struct.unpack_from("=HH5I", request)
        if volume:
            if invalid == "failure":
                return -1
            payload = struct.pack(
                "=I12xI12x16s", int(invalid != "unsupported_capability"),
                int(invalid != "unknown_capability"), bytes([int(invalid != "zero_uuid")]) * 16,
            )
            if invalid == "missing_uuid":
                volume &= ~0x00040000
        else:
            payload = struct.pack("=qqQ", 1, 1_000_000_000 if invalid == "bad_time" else 2, 3)
            if invalid == "missing_file_id":
                common &= ~0x02000000
            if invalid == "missing_birth":
                common &= ~0x00000200
        length = size + {"short": -1, "long": 1}.get(invalid, 0)
        ctypes.memmove(buffer, header.pack(length, common, volume, 0, 0, 0) + payload, size)
        return 0

    monkeypatch.setattr(graph.folder_io, "_fgetattrlist", None if invalid == "missing_symbol" else fgetattrlist)
    monkeypatch.setattr(graph.Directory, "read", lambda *args: pytest.fail("read an unproved root"))
    client = signed_in(TestClient(create_app(config)))
    response = client.get(f"{URL}?workspace=personal")
    assert response.status_code == 200
    assert response.json()["brains"][0]["status"] == "unavailable"


def test_guard_uses_disk_registry_and_case_folds_protected_paths(setup, monkeypatch):
    config, roots = setup
    team = roots["team"]
    note(team, "Protected.md", "# Protected by another process")
    # Change only the persisted registry; the serving config still believes
    # work owns its previous Ciao folder.
    runtime = config.state_path.parent
    other_process_config = replace(config, workspaces={
        **config.workspaces,
        "work": replace(config.workspaces["work"], vault_root=str(team).upper()),
    })
    other_process_config.persist_workspace_registry()
    assert (runtime / "workspaces.json").is_file()
    monkeypatch.setattr(graph.folder_io, "read_all", lambda *args: pytest.fail("read protected vault"))
    data = signed_in(TestClient(create_app(config))).get(f"{URL}?workspace=personal").json()
    assert data["brains"][0]["status"] == "unavailable"
    assert data["citations_truncated"]


def test_opened_hardlink_is_refused_before_reading_bytes(setup, monkeypatch):
    config, roots = setup
    team = roots["team"]
    note(team, "A.md", "# Readable before swap")
    note(roots["other"], "Secret.md", "# Must not be read")
    read_regular = graph.folder_io.read_regular

    def swap(parent, name, limit, **kwargs):
        if name == "A.md":
            # Keep the opened inode unchanged; only its link count changed
            # after the directory entry's stat. The fd guard must refuse it.
            os.link(team / name, roots["other"] / "Alias.md")
        return read_regular(parent, name, limit, **kwargs)

    monkeypatch.setattr(graph.folder_io, "read_regular", swap)
    monkeypatch.setattr(graph.folder_io, "read_all", lambda *args: pytest.fail("read a hardlinked fd"))
    data = signed_in(TestClient(create_app(config))).get(f"{URL}?workspace=personal").json()
    assert data["brains"][0]["nodes"] == []
    assert data["brains"][0]["truncated"]
    assert data["citations_truncated"]


def test_detached_child_descriptor_cannot_read_notes(setup, monkeypatch):
    config, roots = setup
    team = roots["team"]
    note(team, "sub/A.md", "# Do not follow the moved child")
    original_read = graph.folder_io.read_regular

    def detach(parent, name, limit, **kwargs):
        if name == "A.md":
            (team / "sub").rename(roots["other"] / "moved")
            (team / "sub").mkdir()
        return original_read(parent, name, limit, **kwargs)

    monkeypatch.setattr(graph.folder_io, "read_regular", detach)
    monkeypatch.setattr(graph.folder_io, "read_all", lambda *args: pytest.fail("read a detached child fd"))
    data = signed_in(TestClient(create_app(config))).get(f"{URL}?workspace=personal").json()
    assert data["brains"][0]["status"] == "unavailable"
    assert data["citations_truncated"]


def test_markdown_uses_real_headings_and_links_not_examples(setup):
    config, roots = setup
    team = roots["team"]
    note(team, "A.md", """<!--
# Comment title
[Comment](C.md)
-->

> ~~~md
> # Quoted example title
> [Quoted example](C.md)
> ~~~

Actual title
============

[`Code label`](B.md)
""")
    note(team, "B.md", "# Real target")
    note(team, "C.md", "# Not linked")
    data = signed_in(TestClient(create_app(config))).get(f"{URL}?workspace=personal").json()
    a, b, _ = data["brains"][0]["nodes"]
    assert a["title"] == "Actual title"
    assert data["brains"][0]["edges"] == [{"source": a["id"], "target": b["id"]}]


def test_operator_link_records_identity_in_registry_and_retains_it_on_toggle(setup):
    config, roots = setup
    team = roots["team"]
    note(team, "A.md", "# Approved folder")
    client = signed_in(TestClient(create_app(config)))
    settings = "/api/workspaces/personal"
    assert client.patch(settings, json={"shared_brains": []}).status_code == 200

    row = {"name": "team", "kind": "folder", "path": str(team), "directory_identity": [1, 1, 0]}
    response = client.patch(settings, json={"shared_brains": [row]})
    assert response.status_code == 200
    assert "directory_identity" not in response.text
    pinned = config.workspaces["personal"].shared_brains[0].directory_identity
    assert pinned == approved_identity(team)
    assert client.get(f"{URL}?workspace=personal").json()["brains"][0]["status"] == "available"
    assert client.patch(settings, json={"shared_brains": [{**row, "enabled": False}]}).status_code == 200
    assert config.workspaces["personal"].shared_brains[0].directory_identity == pinned


def test_git_config_includes_and_duplicate_origins_do_not_authorize_read(setup, monkeypatch):
    config, roots = setup
    team = roots["team"]
    workspace = config.workspaces["personal"]
    workspace.shared_brains[0] = replace(
        workspace.shared_brains[0], kind="git", identity="example.invalid/org/team",
        sync_approval=graph.shared_brain._sync_approval(str(team), SYNTHETIC_GIT_ORIGIN),
    )
    config.persist_workspace_registry()
    note(team, "A.md", "# Must not be read")
    note(roots["other"], "git-config", '[remote "origin"]\nurl = https://example.invalid/org/team.git')
    client = signed_in(TestClient(create_app(config)))
    read_regular = graph.folder_io.read_regular

    def metadata_only(parent, name, limit, **kwargs):
        assert name == "config", f"read {name} before Git origin authorization"
        return read_regular(parent, name, limit, **kwargs)

    monkeypatch.setattr(graph.folder_io, "read_regular", metadata_only)
    for raw in (
        f"[include]\npath = {roots['other'] / 'git-config'}",
        '[remote "origin"]\nurl = https://example.invalid/org/team.git\n'
        'url = https://example.invalid/org/other.git',
    ):
        note(team, ".git/config", raw)
        data = client.get(f"{URL}?workspace=personal").json()
        assert data["brains"][0]["status"] == "unavailable"
        assert data["citations_truncated"]


@pytest.mark.parametrize(("settings", "duplicate_in_worktree"), [
    ("worktreeConfig =", False),
    ('worktreeConfig = ""', False),
    ("worktreeConfig = malformed", False),
    ("worktreeConfig = false\n\tworktreeConfig = true", False),
    ("worktreeConfig = true", True),
])
def test_inactive_or_invalid_worktree_origin_cannot_authorize_note_reads(
    setup, monkeypatch, settings, duplicate_in_worktree,
):
    config, roots = setup
    team = roots["team"]
    workspace = config.workspaces["personal"]
    workspace.shared_brains[0] = replace(
        workspace.shared_brains[0], kind="git", identity="example.invalid/org/team",
        sync_approval=graph.shared_brain._sync_approval(str(team), SYNTHETIC_GIT_ORIGIN),
    )
    config.persist_workspace_registry()
    note(team, ".git/config", f"[extensions]\n\t{settings}\n")
    supplemental = "[extensions]\n\tworktreeConfig = true\n" if duplicate_in_worktree else ""
    note(team, ".git/config.worktree", supplemental + f'[remote "origin"]\n\turl = {SYNTHETIC_GIT_ORIGIN}\n')
    note(team, "Private.md", "# Must not be read")
    reads = []
    read_regular = graph.folder_io.read_regular

    def metadata_only(parent, name, limit, **kwargs):
        reads.append(name)
        return read_regular(parent, name, limit, **kwargs)

    monkeypatch.setattr(graph.folder_io, "read_regular", metadata_only)
    data = signed_in(TestClient(create_app(config))).get(f"{URL}?workspace=personal").json()
    assert reads == (["config", "config.worktree"] if duplicate_in_worktree else ["config"])
    assert data["brains"][0]["status"] == "unavailable"
    assert data["brains"][0]["nodes"] == []


def test_zero_note_budget_is_partial_even_when_no_nodes_are_returned(setup, monkeypatch):
    config, roots = setup
    config.workspaces["personal"].shared_brains = [config.workspaces["personal"].shared_brains[0]]
    config.persist_workspace_registry()
    note(roots["team"], "A.md", "# Skipped")
    monkeypatch.setattr(graph, "MAX_SHARED_NOTES", 0)
    monkeypatch.setattr(graph.folder_io, "read_all", lambda *args: pytest.fail("read past the zero note cap"))
    data = signed_in(TestClient(create_app(config))).get(f"{URL}?workspace=personal").json()
    assert data["brains"][0]["status"] == "available"
    assert data["brains"][0]["nodes"] == []
    assert data["brains"][0]["truncated"]
    assert data["citations_truncated"]


def test_archive_does_not_export_or_restore_the_local_directory_approval(setup):
    config, _ = setup
    workspace = config.workspaces["personal"]
    approved = workspace.shared_brains[0]
    archive = workspace_archive._registry_entry(config, workspace)
    archived_link = archive["shared_brains"][0]
    assert "directory_identity" not in archived_link
    archived_link["directory_identity"] = list(approved.directory_identity)
    restored = workspace_archive.restored_settings(config, {"workspace": archive})
    assert restored["shared_brains"][0].name == approved.name
    assert restored["shared_brains"][0].directory_identity is None


def test_git_origin_config_is_rechecked_after_note_reads(setup, monkeypatch):
    config, roots = setup
    team = roots["team"]
    personal = config.workspaces["personal"]
    personal.shared_brains[0] = replace(
        personal.shared_brains[0], kind="git", identity="example.invalid/org/team",
        sync_approval=graph.shared_brain._sync_approval(str(team), SYNTHETIC_GIT_ORIGIN),
    )
    config.persist_workspace_registry()
    note(team, ".git/config", '[remote "origin"]\nurl = https://example.invalid/org/team.git')
    note(team, "A.md", "# Private after the origin changes")
    scan_directory = graph._scan_directory

    def change_origin(*args, **kwargs):
        scan_directory(*args, **kwargs)
        note(team, ".git/config", '[remote "origin"]\nurl = https://example.invalid/org/other.git')

    monkeypatch.setattr(graph, "_scan_directory", change_origin)
    data = signed_in(TestClient(create_app(config))).get(f"{URL}?workspace=personal").json()
    assert data["brains"][0]["status"] == "unavailable"
    assert data["brains"][0]["nodes"] == []
    assert data["citations_truncated"]


def test_same_device_child_mount_is_refused_before_note_content(setup, monkeypatch):
    config, roots = setup
    child = roots["team"] / "mounted"
    note(child, "A.md", "# Not in the approved mount")
    identity = graph.folder_io.DirectoryIdentity.from_stat(child.stat())
    mount_identity = graph.folder_io.mount_identity

    def new_mount(fd):
        return -1 if identity.matches(os.fstat(fd)) else mount_identity(fd)

    monkeypatch.setattr(graph.folder_io, "mount_identity", new_mount)
    monkeypatch.setattr(graph.folder_io, "read_all", lambda *args: pytest.fail("read content across a mount"))
    data = signed_in(TestClient(create_app(config))).get(f"{URL}?workspace=personal").json()
    assert data["brains"][0]["status"] == "unavailable"
    assert data["citations_truncated"]


def test_overlong_markdown_reference_definition_cannot_supply_an_edge(setup):
    config, roots = setup
    team = roots["team"]
    note(
        team, "A.md",
        '# Referring note\n\n[Too long][bad] and [Good][good].\n\n'
        f'[bad]: B.md "{"x" * graph.MAX_LINK_LINE_CHARS}"\n[good]: C.md\n',
    )
    note(team, "B.md", "# Not linked")
    note(team, "C.md", "# Real target")
    data = signed_in(TestClient(create_app(config))).get(f"{URL}?workspace=personal").json()
    brain = data["brains"][0]
    source, _, target = brain["nodes"]
    assert brain["edges"] == [{"source": source["id"], "target": target["id"]}]
    assert brain["truncated"]


def test_preview_zero_birth_time_is_not_a_persisted_approval(setup):
    config, _ = setup
    workspace = config.workspaces["personal"]
    link = workspace.shared_brains[0]
    assert link.directory_identity is not None
    stale = replace(link, directory_identity=(*link.directory_identity[:2], 0))
    from ciao.config import shared_brain_row, shared_brains_from_rows

    assert shared_brains_from_rows([shared_brain_row(stale)])[0].directory_identity is None


def test_link_without_birth_time_still_registers_but_cannot_read_graph(setup, monkeypatch):
    config, roots = setup
    note(roots["team"], "A.md", "# Cannot prove this root")
    client = signed_in(TestClient(create_app(config)))
    settings = "/api/workspaces/personal"
    assert client.patch(settings, json={"shared_brains": []}).status_code == 200
    monkeypatch.setattr(graph.shared_brain, "directory_registration_identity", lambda fd: None)
    row = {"name": "team", "kind": "folder", "path": str(roots["team"])}
    assert client.patch(settings, json={"shared_brains": [row]}).status_code == 200
    assert config.workspaces["personal"].shared_brains[0].directory_identity is None
    monkeypatch.setattr(graph.folder_io, "read_all", lambda *args: pytest.fail("read an unproved root"))
    data = client.get(f"{URL}?workspace=personal").json()
    assert data["brains"][0]["status"] == "unavailable"
    assert data["citations_truncated"]


@pytest.fixture
def linux_mount_platform(setup, monkeypatch):
    # Simulate only the Linux mount policy on macOS; the fixture already
    # registered its directories with the real platform's pin format.
    if sys.platform == "darwin":
        monkeypatch.setattr(
            graph.folder_io, "directory_registration_identity", graph.folder_io._darwin_registration_identity,
        )
    monkeypatch.setattr(graph.folder_io, "sys", SimpleNamespace(platform="linux"))


def test_linux_mountinfo_fixture_refuses_bound_root_before_reading_content(setup, monkeypatch, linux_mount_platform):
    config, roots = setup
    note(roots["team"], "A.md", "# Content from registered root")
    client = signed_in(TestClient(create_app(config)))
    monkeypatch.setattr(graph.folder_io, "mount_identity", lambda fd: 35)
    mount_root = b"/protected-vault/descendant"
    device = roots["team"].stat().st_dev
    backing = b"%d:%d" % (os.major(device), os.minor(device))

    def proc_open(path, mode):
        assert path == "/proc/self/mountinfo" and mode == "rb"
        return io.BytesIO(b"34 1 8:1 / / rw - ext4 /dev/root rw\n35 34 " + backing + b" " + mount_root
                          + b" " + os.fsencode(roots["team"]) + b" rw - ext4 /dev/root rw\n")

    monkeypatch.setattr(graph.folder_io, "open", proc_open, raising=False)
    with monkeypatch.context() as scoped:
        scoped.setattr(graph.folder_io, "read_all", lambda *args: pytest.fail("read a bind alias root"))
        data = client.get(f"{URL}?workspace=personal").json()
        assert data["brains"][0]["status"] == "unavailable"
        assert data["citations_truncated"]

    mount_root = b"/"
    data = client.get(f"{URL}?workspace=personal").json()
    assert data["brains"][0]["status"] == "available"
    assert [node["title"] for node in data["brains"][0]["nodes"]] == ["Content from registered root"]


def test_full_graph_refuses_whole_filesystem_alias_of_mount_under_pinned_vault(setup, monkeypatch, linux_mount_platform):
    config, roots = setup
    note(roots["team"], "A.md", "# Linked filesystem content")
    protected = roots["other"] / "Protected Vault"
    (protected / "Nested Mount").mkdir(parents=True)
    public = roots["other"] / "Unprotected Mount"
    public.mkdir()
    disk_config = replace(config, workspaces={
        **config.workspaces,
        "work": replace(config.workspaces["work"], vault_root=str(protected)),
    })
    disk_config.persist_workspace_registry()
    client = signed_in(TestClient(create_app(config)))
    monkeypatch.setattr(graph.folder_io, "mount_identity", lambda fd: 35)
    device = roots["team"].stat().st_dev
    backing = b"%d:%d" % (os.major(device), os.minor(device))
    protected_device = backing

    def entry(mount_id, device, path):
        encoded = os.fsencode(path).replace(b" ", b"\\040")
        return b"%d 34 %s / %s rw - ext4 /dev/test rw\n" % (mount_id, device, encoded)

    def proc_open(path, mode):
        assert path == "/proc/self/mountinfo" and mode == "rb"
        return io.BytesIO(
            b"34 1 8:1 / / rw - ext4 /dev/root rw\n"
            + entry(36, protected_device, protected / "Nested Mount")
            + entry(35, backing, roots["team"])
            + entry(37, backing, public)
        )

    monkeypatch.setattr(graph.folder_io, "open", proc_open, raising=False)
    with monkeypatch.context() as scoped:
        scoped.setattr(graph.folder_io, "read_all", lambda *args: pytest.fail("read a whole-filesystem alias"))
        data = client.get(f"{URL}?workspace=personal").json()
        assert data["brains"][0]["status"] == "unavailable"
        assert data["citations_truncated"]

    protected_device = backing + b"0"
    data = client.get(f"{URL}?workspace=personal").json()
    assert data["brains"][0]["status"] == "available"
    assert [node["title"] for node in data["brains"][0]["nodes"]] == ["Linked filesystem content"]

    scan_directory = graph._scan_directory

    def mount_during_read(*args, **kwargs):
        nonlocal protected_device
        scan_directory(*args, **kwargs)
        protected_device = backing

    monkeypatch.setattr(graph, "_scan_directory", mount_during_read)
    data = client.get(f"{URL}?workspace=personal").json()
    assert data["brains"][0]["status"] == "unavailable"
    assert data["brains"][0]["nodes"] == []


def test_linux_mount_scope_requires_provable_ancestry_for_disjoint_placements(setup, monkeypatch, linux_mount_platform):
    config, roots = setup
    note(roots["team"], "A.md", "# Linked filesystem content")
    branch = roots["other"] / "external"
    alternate = branch / "alternate"
    alternate.mkdir(parents=True)
    unrelated = roots["other"] / "unrelated"
    unrelated.mkdir()
    client = signed_in(TestClient(create_app(config)))
    monkeypatch.setattr(graph.folder_io, "mount_identity", lambda fd: 35)
    device = roots["team"].stat().st_dev
    backing = b"%d:%d" % (os.major(device), os.minor(device))
    parent_root = b"/"

    def proc_open(path, mode):
        assert path == "/proc/self/mountinfo" and mode == "rb"
        return io.BytesIO(
            b"34 1 8:1 / / rw - ext4 /dev/root rw\n"
            + b"35 34 %s / %s rw - ext4 /dev/test rw\n" % (backing, os.fsencode(roots["team"]))
            + b"36 34 8:3 %s %s rw - btrfs /dev/other rw\n" % (parent_root, os.fsencode(branch))
            + b"37 36 %s / %s rw - ext4 /dev/test rw\n" % (backing, os.fsencode(alternate))
            + b"38 34 8:4 /@unrelated %s rw - btrfs /dev/unrelated rw\n" % os.fsencode(unrelated)
        )

    monkeypatch.setattr(graph.folder_io, "open", proc_open, raising=False)
    open_chain = graph.folder_io.open_chain

    def require_metadata_only(root, parts):
        if tuple(parts) == (*alternate.parts[1:], "."):
            pytest.fail("opened an unrelated mountpoint instead of checking its metadata")
        return open_chain(root, parts)

    # The scope check needs only metadata at the mountpoint. It does not
    # open the unreadable leaf, and the unrelated subtree is not consulted.
    alternate.chmod(0)
    try:
        with monkeypatch.context() as scoped:
            scoped.setattr(graph.folder_io, "open_chain", require_metadata_only)
            response = client.get(f"{URL}?workspace=personal").json()
            assert response["brains"][0]["status"] == "available"
            assert [node["title"] for node in response["brains"][0]["nodes"]] == ["Linked filesystem content"]
    finally:
        alternate.chmod(0o700)

    def deny_placement_parent(root, parts):
        if tuple(parts) == alternate.parts[1:]:
            raise PermissionError("fixture: alternate mount parent cannot be traversed")
        return open_chain(root, parts)

    with monkeypatch.context() as scoped:
        scoped.setattr(graph.folder_io, "open_chain", deny_placement_parent)
        scoped.setattr(graph.folder_io, "read_all", lambda *args: pytest.fail("read without placement ancestry"))
        data = client.get(f"{URL}?workspace=personal").json()
        assert data["brains"][0]["status"] == "unavailable"
        assert data["brains"][0]["nodes"] == []
        assert data["citations_truncated"]

    # The same related placement now sits beneath a Btrfs subtree mount.
    # Its visible path is outside the vault, but its backing ancestry is unknown.
    parent_root = b"/@snapshots"
    monkeypatch.setattr(graph.folder_io, "read_all", lambda *args: pytest.fail("read through ambiguous subtree"))
    data = client.get(f"{URL}?workspace=personal").json()
    assert data["brains"][0]["status"] == "unavailable"
    assert data["brains"][0]["nodes"] == []
    assert data["citations_truncated"]


@pytest.mark.skipif(sys.platform != "linux", reason="needs the Linux mount namespace and kernel mountinfo")
@pytest.mark.parametrize("placement_kind", ["subtree", "whole-filesystem"])
def test_linux_kernel_rejects_unsafe_mount_placements(tmp_path, placement_kind):
    unshare = shutil.which("unshare")
    mount = shutil.which("mount")
    if not unshare or not mount:
        pytest.skip("unshare and mount tools are required")
    namespace = [unshare, "--user", "--map-root-user", "--mount", "--"]
    if subprocess.run([*namespace, "true"], capture_output=True, timeout=10).returncode:
        pytest.skip("unprivileged user and mount namespaces are not available")
    protected = tmp_path / "vault" / "descendant"
    protected.mkdir(parents=True)
    alias = tmp_path / "linked"
    alias.mkdir()
    script = """
import os
import subprocess
import sys
from ciao.os_support import folder_io
from ciao.shared_brain_graph import ProtectedRoots, _casefolded
from pathlib import Path

mount, protected, alias, kind = sys.argv[1:]
if kind == "whole-filesystem":
    if subprocess.run([mount, "-t", "tmpfs", "tmpfs", protected], capture_output=True).returncode:
        sys.exit(77)
if subprocess.run([mount, "--bind", protected, alias], capture_output=True).returncode:
    sys.exit(77)
assert os.path.samefile(protected, alias)
fd = os.open(alias, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    mount_id = folder_io.mount_identity(fd)
    backing_root = folder_io._linux_mount_table()[mount_id].root
    if kind == "subtree":
        assert backing_root.endswith(b"/vault/descendant")
        try:
            folder_io.full_filesystem_mounts(fd, mount_id)
        except folder_io.FolderChanged:
            pass
        else:
            raise AssertionError("actual Linux subtree bind mount was accepted")
    else:
        assert backing_root == b"/"
        assert {Path(protected), Path(alias)} <= set(folder_io.full_filesystem_mounts(fd, mount_id))
        boundary = ProtectedRoots((_casefolded(Path(protected).parent),), frozenset(), frozenset())
        try:
            boundary.require_mount_disjoint(fd, mount_id)
        except ValueError as exc:
            assert "mounted inside a protected root" in str(exc)
        else:
            raise AssertionError("actual Linux whole-filesystem alias was accepted")
finally:
    os.close(fd)
"""
    result = subprocess.run(
        [*namespace, sys.executable, "-c", script, mount, str(protected), str(alias), placement_kind],
        capture_output=True, text=True, timeout=15,
    )
    if result.returncode == 77:
        pytest.skip("the namespace does not permit a scratch bind mount")
    assert result.returncode == 0, result.stderr
