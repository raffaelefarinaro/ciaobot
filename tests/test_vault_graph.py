from __future__ import annotations

import os
from datetime import UTC, datetime

import pytest
from starlette.testclient import TestClient
from ciao.config import CiaoConfig
from ciao.web.app import create_app
from tests.session import signed_in


@pytest.fixture
def client(tmp_path):
    personal = tmp_path / "personal" / "memory-vault"
    work = tmp_path / "work" / "memory-vault"
    personal.mkdir(parents=True)
    work.mkdir(parents=True)

    # A relates to B via frontmatter `related:` and to C (a different
    # workspace) via an inline relative markdown link.
    (personal / "A.md").write_text(
        "---\n"
        "type: note\n"
        "related: [B]\n"
        "description: Note A.\n"
        "---\n"
        "# A\n\nSee [C](../../work/memory-vault/C.md) too (another root; not an edge here).\n",
        encoding="utf-8", newline=""
    )
    (personal / "B.md").write_text(
        "---\n"
        "type: note\n"
        "description: Note B, the target.\n"
        "---\n"
        "# B\n",
        encoding="utf-8", newline=""
    )
    (work / "C.md").write_text(
        "---\n"
        "type: note\n"
        "description: Note C in Work.\n"
        "---\n"
        "# C\n",
        encoding="utf-8", newline=""
    )

    from ciao.setup_marker import write_vault_index_ownership

    write_vault_index_ownership(tmp_path / ".runtime", [personal, work], owner="ciao")
    cfg = CiaoConfig(
        pwa_auth_token="test-secret",
        workspace_root=tmp_path,
        state_path=tmp_path / ".runtime" / "state.json",
        media_root=tmp_path / "media",
        vault_root=tmp_path / "memory-vault",
    )
    app = create_app(cfg)
    return signed_in(TestClient(app))


def _node(data, title):
    return next(n for n in data["nodes"] if n["title"] == title)


_CONFIRM = "/api/memory/confirm-fact?workspace=personal"


def _facts(client):
    node = _node(client.get("/api/vault/graph?workspace=personal").json(), "A")
    return node["id"], node["entry_coverage"]["stale_entries"]


def test_confirm_one_duplicate_preserves_other_ages_and_bytes(client, tmp_path):
    note = tmp_path / "personal/memory-vault/A.md"
    original = "# A\r\n\r\n- Same  \r\n- Same  \r\n- Old [verified: 2020-02-02]"
    note.write_bytes(original.encode())
    os.utime(note, (1500000000, 1500000000))
    path, facts = _facts(client)
    assert len({f["fact_id"] for f in facts}) == 3
    body = {"path": path, "fact_id": facts[1]["fact_id"]}
    assert client.post(_CONFIRM, json=body).json() == {"ok": True}
    today = datetime.now(UTC).date()
    assert note.read_bytes() == original.replace("Same  \r\n- Old", f"Same [verified: {today}]  \r\n- Old").encode()
    _, remaining = _facts(client)
    assert [f["age_days"] for f in remaining] == [facts[0]["age_days"], facts[2]["age_days"]]
    assert client.post(_CONFIRM, json=body).status_code == 409


@pytest.mark.parametrize("stamp", ["[verified: 2019-03-01]", "[verified: yesterday]", "[verified 2020-01-01]"])
def test_confirm_replaces_only_the_opening_stamp(client, tmp_path, stamp):
    note = tmp_path / "personal/memory-vault/A.md"
    text = f"---\ntype: note\nupdated: 2018-01-01\n---\n# A\n1. Café {stamp}\n- Other\n"
    note.write_bytes(text.encode())
    path, facts = _facts(client)
    response = client.post(_CONFIRM, json={"path": path, "fact_id": facts[0]["fact_id"]})
    assert response.status_code == 200
    assert note.read_bytes() == text.replace(stamp, f"[verified: {datetime.now(UTC).date()}]").encode()


def test_confirm_rejects_wrong_scope_and_unrelated_edits(client, tmp_path):
    note = tmp_path / "personal/memory-vault/A.md"
    text = "# A\n- Fact [verified: 2020-01-01]\n"
    note.write_bytes(text.encode())
    path, facts = _facts(client)
    body = {"path": path, "fact_id": facts[0]["fact_id"]}
    assert client.post(_CONFIRM, json={}).status_code == 400
    assert client.post(_CONFIRM.replace("personal", "work"), json=body).is_error
    assert client.post(_CONFIRM, json={**body, "path": path.replace("A.md", "../memory-vault/A.md")}).is_error
    assert note.read_bytes() == text.encode()
    changed = (text + "\nUnrelated change").encode()
    note.write_bytes(changed)
    assert client.post(_CONFIRM, json=body).status_code == 409
    assert note.read_bytes() == changed
    note.rename(tmp_path / "outside.md")
    note.symlink_to(tmp_path / "outside.md")
    assert client.post(_CONFIRM, json=body).is_error
    assert note.is_symlink()


def test_confirm_rechecks_revision_at_publish(client, tmp_path, monkeypatch):
    from ciao import file_kernel

    note = tmp_path / "personal/memory-vault/A.md"
    original = b"# A\n- Fact [verified: 2020-01-01]\n"
    note.write_bytes(original)
    path, facts = _facts(client)
    publish = file_kernel.write_queue_atomically

    def editor_race(target, text, **kwargs):
        note.write_bytes(original + b"Edited\n")
        return publish(target, text, **kwargs)

    monkeypatch.setattr(file_kernel, "write_queue_atomically", editor_race)
    body = {"path": path, "fact_id": facts[0]["fact_id"]}
    assert client.post(_CONFIRM, json=body).status_code == 409
    assert note.read_bytes() == original + b"Edited\n"
    assert not list(note.parent.glob("*.tmp"))


def test_confirm_requires_valid_request(client):
    assert client.post(_CONFIRM, content=b"").status_code == 400
    assert client.post(_CONFIRM, json={"path": 1, "fact_id": "bad"}).status_code == 400
    assert client.post(_CONFIRM.split("?")[0], json={"path": "A.md", "fact_id": "bad"}).status_code == 400


def test_graph_only_issues_tokens_for_fully_visible_facts(client, tmp_path):
    note = tmp_path / "personal/memory-vault/A.md"
    note.write_text("---\ntype: note\nupdated: 2018-01-01\n---\n# A\n"
                    "- One\n  continuation\n- Old [verified: 2018-01-01] [verified: 2019-01-01]\n- " + "word " * 50)
    _, facts = _facts(client)
    assert len(facts) == 3
    assert all("fact_id" not in fact for fact in facts)


def test_confirm_linked_fact_preserves_exact_markdown(client, tmp_path):
    note = tmp_path / "personal/memory-vault/A.md"
    original = "---\ntype: note\nupdated: 2018-01-01\n---\n# A\n- Alex is married to [Sam](Sam.md)."
    note.write_bytes(original.encode())
    path, [fact] = _facts(client)
    assert fact["excerpt"] == "Alex is married to Sam."
    response = client.post(_CONFIRM, json={"path": path, "fact_id": fact["fact_id"]})
    assert response.json() == {"ok": True}
    assert note.read_bytes() == f"{original} [verified: {datetime.now(UTC).date()}]".encode()


def test_confirm_rejects_forged_tokens_before_reading(client, tmp_path, monkeypatch):
    note = tmp_path / "personal/memory-vault/A.md"
    note.write_text("# A\n- Example [verified: 2020-01-01]\n")
    path, facts = _facts(client)
    def unexpected_read(*args):
        pytest.fail("invalid token reached note read")

    monkeypatch.setattr("ciao.web.routes_api._read_map_note", unexpected_read)
    token = facts[0]["fact_id"]
    for candidate in (facts[0]["identity"], token[:-1] + ("0" if token[-1] != "0" else "1")):
        assert client.post(_CONFIRM, json={"path": path, "fact_id": candidate}).is_error
    assert client.post(_CONFIRM, json={"path": path.replace("A.md", "B.md"), "fact_id": token}).is_error


def test_vault_graph_unscoped_covers_all_workspaces(client):
    resp = client.get("/api/vault/graph")
    assert resp.status_code == 200
    data = resp.json()

    assert data["workspace"] == "all"
    assert data["workspaces"] == ["personal", "work"]
    titles = {n["title"] for n in data["nodes"]}
    assert {"A", "B", "C"} <= titles

    edge_pairs = {tuple(sorted((e["source"], e["target"]))) for e in data["edges"]}
    assert ("personal/memory-vault/A.md", "personal/memory-vault/B.md") in edge_pairs


def test_vault_graph_workspace_filter_drops_cross_workspace_edges(client):
    resp = client.get("/api/vault/graph?workspace=personal")
    assert resp.status_code == 200
    data = resp.json()

    assert data["workspace"] == "personal"
    titles = {n["title"] for n in data["nodes"]}
    assert titles == {"A", "B"}

    edge_pairs = {tuple(sorted((e["source"], e["target"]))) for e in data["edges"]}
    assert edge_pairs == {("personal/memory-vault/A.md", "personal/memory-vault/B.md")}


def test_vault_graph_surfaces_description_and_degree(client):
    resp = client.get("/api/vault/graph")
    data = resp.json()

    b = _node(data, "B")
    assert b["description"] == "Note B, the target."
    assert b["degree"] == 1

    a = _node(data, "A")
    assert a["description"] == "Note A."
    assert a["degree"] == 1


def test_vault_graph_reports_note_mtimes(client):
    """The Memory Map seeds its local view from the most recently written note,
    so every node has to carry a usable timestamp."""
    resp = client.get("/api/vault/graph")
    assert resp.status_code == 200
    nodes = resp.json()["nodes"]
    assert nodes, "expected the fixture vault to produce nodes"
    for node in nodes:
        assert isinstance(node["mtime"], (int, float))
        assert node["mtime"] > 0, f"{node['title']} has no mtime"


def test_vault_graph_survives_a_note_that_cannot_be_stat_ed(client, tmp_path):
    """A note indexed but unreadable (deleted between scan and stat, broken
    symlink) must degrade to mtime 0 rather than failing the whole request."""
    vault = tmp_path / "memory-vault"
    (tmp_path / "personal" / "memory-vault" / "Ghost.md").write_text(
        "---\ntype: note\ndescription: Vanishes.\n---\n# Ghost\n", encoding="utf-8", newline=""
    )
    # Replace the file with a dangling symlink: still indexed by name, but
    # stat() on it raises.
    (tmp_path / "personal" / "memory-vault" / "Ghost.md").unlink()
    (tmp_path / "personal" / "memory-vault" / "Ghost.md").symlink_to(tmp_path / "personal" / "memory-vault" / "nope.md")

    resp = client.get("/api/vault/graph")
    assert resp.status_code == 200
    titles = {n["title"] for n in resp.json()["nodes"]}
    assert "Ghost" not in titles or _node(resp.json(), "Ghost")["mtime"] == 0.0


def test_vault_graph_reports_staleness_from_mtime(client, tmp_path):
    """The map's needs-review list is computed by the same detector the audit
    and daily curation consume, so all three surfaces agree."""
    import os
    import time

    vault = tmp_path / "memory-vault"
    # Fixture notes are type `note` (the 30-day horizon): push one well
    # past it while its sibling stays fresh.
    old = time.time() - 400 * 86400
    os.utime(tmp_path / "personal" / "memory-vault" / "B.md", (old, old))

    resp = client.get("/api/vault/graph")
    assert resp.status_code == 200
    data = resp.json()

    aged = _node(data, "B")
    assert aged["stale"] is True
    assert aged["age_days"] >= 400

    fresh = _node(data, "A")
    assert fresh["stale"] is False


def test_vault_graph_frontmatter_updated_beats_old_mtime(client, tmp_path):
    """`updated:` is a deliberate re-verification claim, so it wins over an
    older file mtime (a future date also proves negative ages stay sane)."""
    import os
    import time

    vault = tmp_path / "memory-vault"
    (tmp_path / "personal" / "memory-vault" / "Verified.md").write_text(
        "---\ntype: person\nupdated: 2099-01-01\n---\n# Verified\n",
        encoding="utf-8", newline=""
    )
    old = time.time() - 400 * 86400
    os.utime(tmp_path / "personal" / "memory-vault" / "Verified.md", (old, old))

    resp = client.get("/api/vault/graph")
    node = _node(resp.json(), "Verified")
    assert node["stale"] is False
    assert node["age_days"] <= 0
    assert node["updated"] == "2099-01-01"


def _age(path, days):
    import os
    import time

    old = time.time() - days * 86400
    os.utime(path, (old, old))


def test_vault_graph_never_flags_what_the_review_queue_never_lists(client, tmp_path):
    """The map's "unchecked" count must equal what the queue can show."""
    vault = tmp_path / "personal" / "memory-vault"
    notes = {
        "Workspace/Proposals.md": "note",
        "journal/daily/_template.md": "note",
        "projects/completed/Done.md": "project",
        "Ideas/ops.md": "log",
        "Ideas/diary.md": "journal",
    }
    for rel, note_type in notes.items():
        path = vault / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"---\ntype: {note_type}\n---\n# {path.stem}\n", encoding="utf-8", newline="")
        _age(path, 400)

    data = client.get("/api/vault/graph").json()
    for rel in notes:
        node = next(n for n in data["nodes"] if n["id"].endswith(rel))
        assert node["stale"] is False, rel
        # The age is still reported: the map shows it either way.
        assert node["age_days"] >= 400, rel


# ---- The managed check state, as the map reports it -------------------------
#
# A note somebody checked is not "unchecked" however old its own `updated:` says,
# and neither is one a proposal is waiting on. Without this the map flagged the
# note and linked onward to a queue that had deliberately stopped asking.


def _checked_client(tmp_path):
    """A graph client over a vault whose notes carry recorded checks.

    Returns the client, the config, and the vault root. The check state is filed
    under `config.workspace_vault_root`, which is the same answer
    `note_verification.note_check_state_path` gives, and the note key inside it
    is the vault-relative path — the route resolves that from the scan's own
    absolute map rather than by stripping a prefix.
    """
    from ciao.config import CiaoConfig
    from ciao.web.app import create_app

    vault = tmp_path / "memory-vault"
    (tmp_path / "personal" / "memory-vault").mkdir(parents=True, exist_ok=True)
    for name in ("Checked", "Pending", "Untouched"):
        (tmp_path / "personal" / "memory-vault" / f"{name}.md").write_text(
            f"---\ntype: note\nupdated: 2025-01-01\n---\n# {name}\n", encoding="utf-8", newline=""
        )
    cfg = CiaoConfig(
        pwa_auth_token="test-secret",
        workspace_root=tmp_path,
        state_path=tmp_path / ".runtime",
        media_root=tmp_path / "media",
        vault_root=vault,
    )
    return signed_in(TestClient(create_app(cfg))), cfg, vault


def _graph_node(client, title):
    return next(
        n for n in client.get("/api/vault/graph").json()["nodes"] if n["title"] == title
    )


def test_an_unchecked_note_still_reports_no_check_at_all(client, tmp_path):
    """`null` is the honest answer, and it must not read as a stale note."""
    _checked, _cfg, _vault = _checked_client(tmp_path)

    node = _graph_node(_checked, "Untouched")

    assert node["check"] is None
    assert node["stale"] is True


def _spy_entry_coverage(monkeypatch, record):
    """Wrap note_entry_coverage, recording the call's kwargs and whether an
    event loop is running on the calling thread."""
    import asyncio

    from ciao import memory_audit

    real = memory_audit.note_entry_coverage

    def spy(*a, **kw):
        try:
            asyncio.get_running_loop()
            on_loop = True
        except RuntimeError:
            on_loop = False
        record.append((on_loop, kw))
        return real(*a, **kw)

    monkeypatch.setattr("ciao.memory_audit.note_entry_coverage", spy)


def test_vault_graph_builds_nodes_off_the_event_loop(client, monkeypatch):
    calls: list[tuple[bool, dict]] = []
    _spy_entry_coverage(monkeypatch, calls)

    resp = client.get("/api/vault/graph")

    assert resp.status_code == 200
    assert calls, "expected per-note entry coverage to run"
    assert all(not on_loop for on_loop, _kw in calls)


def test_vault_graph_skips_coverage_for_notes_the_queue_never_lists(
    client, tmp_path, monkeypatch
):
    vault = tmp_path / "personal" / "memory-vault"
    queue = vault / "Workspace" / "Queue.md"
    queue.parent.mkdir(parents=True, exist_ok=True)
    queue.write_text(
        "---\ntype: note\nupdated: 2020-01-01\n---\n# Queue\n", encoding="utf-8", newline=""
    )
    calls: list[tuple[bool, dict]] = []
    _spy_entry_coverage(monkeypatch, calls)

    data = client.get("/api/vault/graph").json()

    assert _node(data, "Queue")["entry_coverage"] is None
    rendered = [kw.get("rendered", "") for _on_loop, kw in calls]
    assert not any(r.endswith("Workspace/Queue.md") for r in rendered)
    assert any(r.endswith(("A.md", "B.md", "C.md")) for r in rendered)


def test_vault_graph_payload_matches_the_route(client):
    from ciao.web import routes_api

    cfg = client.app.state.config

    payload = routes_api._vault_graph_payload(cfg, None)

    assert payload == client.get("/api/vault/graph").json()
