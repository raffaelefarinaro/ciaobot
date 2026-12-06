"""Typed note publication through the signed Queue and durable receipts."""

from __future__ import annotations

import os
import subprocess
import sys
from datetime import datetime, timedelta
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from ciao.memory_queue_capture import CaptureStore
from ciao.memory_queue_intake import capture_event
from ciao.web.app import create_app
from ciao.web.auth import SESSION_COOKIE
from tests.test_workspace_archive import _app

BODY = "Verify the release checksum.\n\nRecord verification in the release ticket."
QUEUE = "/api/memory/managed-queue?workspace=work"
HOST = {"base_url": "http://localhost", "client": ("127.0.0.1", 5555)}


@pytest.fixture
def queue(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("CIAO_MEMORY_DIR", str(tmp_path / ".runtime"))
    _, config, manager, _ = _app(tmp_path)
    config.persist_workspace_registry()
    app = create_app(config)
    app.state.project_chat_manager = manager
    client = TestClient(app, **HOST)
    client.cookies.set(SESSION_COOKIE, app.state.serializer.dumps({"user": "owner"}))
    capture_event(config, config.workspace("work"), "task_completion", "fixture-task", "done", BODY)
    source, = client.get(QUEUE).json()["captures"]
    proposed = client.post(QUEUE, json={
        "action": "stage", "capture_id": source["id"], "statement": BODY,
    }).json()
    vault = config.workspace_vault_root("work")
    history = vault / "Workspace" / "Learnings.md"
    history.parent.mkdir(exist_ok=True)
    history.write_text("# Historical learnings\n", encoding="utf-8")
    return client, config, manager, proposed, vault


def create_action(proposal: dict, title: str = "Release verification") -> dict:
    return {"action": "create_note", "proposal_id": proposal["id"], "revision": proposal["revision"],
            "title": title, "body": BODY}


def approve(client: TestClient, proposal: dict) -> dict:
    response = client.post(QUEUE, json={
        "action": "approve", "proposal_id": proposal["id"], "revision": proposal["revision"],
    })
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "approved_unapplied"
    return response.json()


def test_usage_counts_a_committed_receipt_only_in_the_selected_local_period(queue, monkeypatch: pytest.MonkeyPatch):
    client, _, _, proposed, _ = queue
    yesterday = datetime.now().astimezone().replace(hour=12, minute=0, second=0) - timedelta(days=1)

    class ReceiptClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return yesterday.astimezone(tz)

    monkeypatch.setattr("ciao.memory_queue_apply.datetime", ReceiptClock)
    assert client.post(QUEUE, json=create_action(approve(client, proposed))).status_code == 200
    for period, expected in (("today", 0), ("yesterday", 1), ("7", 1)):
        response = client.get(f"/api/stats?workspace=work&range={period}")
        assert response.status_code == 200
        assert response.json()["managed_notes"] == {"user": expected}


def test_confirmed_exact_revision_creates_one_note_and_reports_only_the_authoritative_receipt(queue):
    client, _, _, proposed, vault = queue
    assert client.post(QUEUE, json=create_action(proposed)).status_code == 409
    approved = approve(client, proposed)
    assert list(vault.glob("Memory - *.md")) == []
    action = create_action(approved)
    assert client.post(QUEUE, json={**action, "body": BODY + " Changed."}).status_code == 409
    assert client.post(QUEUE, json={**action, "revision": proposed["revision"]}).status_code == 409
    assert client.post(QUEUE, json={**action, "path": "Workspace/Learnings.md"}).status_code == 400
    assert client.post(QUEUE, json=action, headers={"Origin": "https://elsewhere.invalid"}).status_code == 403
    assert TestClient(client.app, **HOST).post(QUEUE, json=action).status_code == 401
    remote = TestClient(client.app, base_url="http://localhost", client=("192.0.2.1", 5555))
    remote.cookies.update(client.cookies)
    assert remote.get(QUEUE).json()["note_creation_on_host"] is False
    assert remote.post(QUEUE, json=action).status_code == 403
    assert client.post(QUEUE, json=action, headers={"Via": "test-proxy"}).status_code == 403
    assert client.post(QUEUE.replace("=work", "=personal"), json=action).status_code == 404
    response = client.post(QUEUE, json=action)
    assert response.status_code == 200, response.text
    receipt = response.json()
    assert receipt["outcome"] == "applied" and receipt["undo_supported"] is False
    note = vault / receipt["note_path"]
    assert note.name == "Memory - Release verification.md"
    data = note.read_text()
    assert "type: note\n" in data and f"\n{BODY}\n" in data
    assert receipt["operation_id"] in data
    assert client.post(QUEUE, json=action).json() == receipt
    assert client.post(QUEUE, json={**action, "title": "Another title"}).status_code == 409
    assert list(vault.glob("Memory - *.md")) == [note]
    assert (vault / "Workspace" / "Learnings.md").read_text() == "# Historical learnings\n"

    changes = client.get("/api/memory/changes?workspace=work").json()
    created, = [row for day in changes["groups"] for row in day["entries"] if row["kind"] == "note-created"]
    assert (created["path"], created["by"]["kind"], created["undo"]) == (note.name, "user", False)
    assert changes["today"]["lines_changed"] == 0
    assert client.get("/api/stats?workspace=work&range=7").json()["managed_notes"] == {"user": 1}
    graph = client.get("/api/vault/graph?workspace=work")
    assert graph.status_code == 200
    assert any(node["title"] == action["title"] for node in graph.json()["nodes"])

    # Once committed, Changes describes matching bytes, not file identity.
    replacement = vault / "replacement.md"
    replacement.write_bytes(note.read_bytes())
    replacement_inode = replacement.stat().st_ino
    assert replacement_inode != note.stat().st_ino
    replacement.replace(note)
    changes = client.get("/api/memory/changes?workspace=work").json()
    matching, = [row for day in changes["groups"] for row in day["entries"] if row["kind"] == "note-created"]
    assert matching["open_path"] == created["open_path"] != ""

    note.unlink()
    assert client.post(QUEUE, json=action).json() == receipt
    assert not note.exists()
    assert client.get("/api/stats?workspace=work&range=7").json()["managed_notes"] == {"user": 1}
    changes = client.get("/api/memory/changes?workspace=work").json()
    historical, = [row for day in changes["groups"] for row in day["entries"] if row["kind"] == "note-created"]
    assert historical["open_path"] == ""


@pytest.mark.parametrize("kind", ["existing", "concurrent", "symlink", "case-alias"])
def test_note_publication_never_clobbers_an_existing_destination(queue, monkeypatch: pytest.MonkeyPatch, kind: str):
    client, _, _, proposed, vault = queue
    action = create_action(approve(client, proposed))
    filename = "Memory - Release verification.md"
    target = vault / (filename.lower() if kind == "case-alias" else filename)
    owner_file = vault / "Another note.md"
    owner_file.write_text("Preserve these bytes.")
    if kind == "symlink":
        target.symlink_to(owner_file)
    elif kind != "concurrent":
        target.write_bytes(owner_file.read_bytes())
    else:
        real_link = os.link

        def race(src, dst, **kwargs):
            if src.startswith(".pending-note-") and dst == filename:
                target.write_bytes(owner_file.read_bytes())
            return real_link(src, dst, **kwargs)

        monkeypatch.setattr("ciao.memory_queue_apply.os.link", race)
    assert client.post(QUEUE, json=action).status_code == 409
    assert target.read_bytes() == owner_file.read_bytes() == b"Preserve these bytes."
    assert target.is_symlink() == (kind == "symlink")
    waiting, = client.get(QUEUE).json()["proposals"]
    assert waiting["status"] == "approved_unapplied" and waiting["application_title"] is None
    assert client.post(QUEUE, json={**action, "title": "New title"}).status_code == 200


@pytest.mark.parametrize("change", ["intact", "edited", "replaced-identically", "missing"])
def test_unconfirmed_publication_recovers_only_the_original_artifact(queue, monkeypatch: pytest.MonkeyPatch, change: str):
    client, config, manager, proposed, vault = queue
    action = create_action(approve(client, proposed))
    real_write = CaptureStore._write

    def fail_at_receipt(directory, capture_id, row):
        if any(item.outcome == "applied" for item in row.proposals):
            raise OSError("fixture interruption after publication")
        real_write(directory, capture_id, row)

    with monkeypatch.context() as fault:
        fault.setattr(CaptureStore, "_write", staticmethod(fail_at_receipt))
        assert client.post(QUEUE, json=action).status_code == 503
    note, = list(vault.glob("Memory - *.md"))
    original = note.read_bytes()
    pending, = client.get(QUEUE).json()["proposals"]
    assert pending["application_title"] == action["title"] and pending["status"] == "approved_unapplied"
    assert client.get("/api/stats?workspace=work&range=7").json()["managed_notes"] == {"user": 0}
    if change == "edited":
        note.write_bytes(b"User changed the original.")
    elif change == "replaced-identically":
        substitute = vault / "substitute.md"
        substitute.write_bytes(original)
        substitute.replace(note)
    elif change == "missing":
        note.unlink()

    app = create_app(config)
    app.state.project_chat_manager = manager
    reopened = TestClient(app, **HOST)
    reopened.cookies.set(SESSION_COOKIE, app.state.serializer.dumps({"user": "owner"}))
    response = reopened.post(QUEUE, json=action)
    if change == "intact":
        assert response.status_code == 200, response.text
        assert response.json()["operation_id"].encode() in original
        assert note.read_bytes() == original
        assert reopened.get("/api/stats?workspace=work&range=7").json()["managed_notes"] == {"user": 1}
    else:
        assert response.status_code == 409
        assert reopened.get("/api/stats?workspace=work&range=7").json()["managed_notes"] == {"user": 0}
        if change == "missing":
            assert not note.exists()
        else:
            assert note.read_bytes() == (original if change == "replaced-identically" else b"User changed the original.")


def test_restart_drain_blocks_publication_without_consuming_approval(queue):
    client, _, manager, proposed, vault = queue
    action = create_action(approve(client, proposed))
    manager.begin_restart_drain()
    try:
        assert client.post(QUEUE, json=action).status_code == 409
        assert list(vault.glob("Memory - *.md")) == []
    finally:
        manager.cancel_restart_drain()
    assert client.post(QUEUE, json=action).status_code == 200


def test_restart_drain_after_intent_stops_the_link(queue, monkeypatch: pytest.MonkeyPatch):
    client, _, manager, proposed, vault = queue
    action = create_action(approve(client, proposed))
    write = CaptureStore._write

    def drain_after_intent(directory, capture_id, row):
        write(directory, capture_id, row)
        if any(item.application is not None for item in row.proposals):
            manager.begin_restart_drain()

    try:
        with monkeypatch.context() as fault:
            fault.setattr(CaptureStore, "_write", staticmethod(drain_after_intent))
            assert client.post(QUEUE, json=action).status_code == 409
        assert list(vault.glob("Memory - *.md")) == []
        pending, = client.get(QUEUE).json()["proposals"]
        assert pending["status"] == "approved_unapplied" and pending["application_title"] is None
    finally:
        manager.cancel_restart_drain()
    assert client.post(QUEUE, json=action).status_code == 200


def test_vault_rename_at_link_leaves_both_directories_untouched_by_recovery(queue, monkeypatch: pytest.MonkeyPatch):
    client, _, _, proposed, vault = queue
    action = create_action(approve(client, proposed))
    moved = vault.with_name(f"{vault.name}-moved")
    filename = "Memory - Release verification.md"
    link = os.link

    def move_before_link(source, destination, **kwargs):
        if source.startswith(".pending-note-") and destination == filename:
            vault.rename(moved)
            vault.mkdir()
            (vault / filename).write_bytes(b"Unrelated note in the replacement vault.")
        return link(source, destination, **kwargs)

    with monkeypatch.context() as fault:
        fault.setattr("ciao.memory_queue_apply.os.link", move_before_link)
        response = client.post(QUEUE, json=action)
    assert response.status_code == 409 and "vault moved" in response.json()["error"]
    linked_bytes = (moved / filename).read_bytes()
    assert BODY.encode() in linked_bytes
    pending, = client.get(QUEUE).json()["proposals"]
    assert pending["status"] == "approved_unapplied"
    assert pending["application_title"] == action["title"]
    assert client.post(QUEUE, json=action).status_code == 409
    assert (moved / filename).read_bytes() == linked_bytes
    assert (vault / filename).read_bytes() == b"Unrelated note in the replacement vault."
    assert client.get("/api/stats?workspace=work&range=7").json()["managed_notes"] == {"user": 0}
    changes = client.get("/api/memory/changes?workspace=work").json()
    assert all(row["kind"] != "note-created" for day in changes["groups"] for row in day["entries"])


@pytest.mark.parametrize("published", [False, True], ids=["before-link", "after-link"])
def test_process_exit_never_republishes_an_uncertain_note(queue, published: bool):
    client, config, _, proposed, vault = queue
    action = create_action(approve(client, proposed))
    process = subprocess.run(
        [sys.executable, "-c", """
import os
import sys
from pathlib import Path
from ciao.config import CiaoConfig, _parse_workspaces_json
from ciao.memory_queue_apply import create_managed_note
from ciao.memory_queue_intake import registered_queue

root = Path(sys.argv[1])
runtime = root / ".runtime"
registry = (runtime / "workspaces.json").read_bytes()
config = CiaoConfig(
    workspace_root=root, state_path=runtime / "state.json", media_root=runtime / "media",
    pwa_auth_token="test",
    workspaces=_parse_workspaces_json(registry.decode()), _workspace_registry_bytes=registry,
)
real_link = os.link

def publish_then_exit(source, destination, **kwargs):
    if source.startswith(".pending-note-"):
        if sys.argv[6] == "True":
            real_link(source, destination, **kwargs)
        os._exit(73)
    return real_link(source, destination, **kwargs)

os.link = publish_then_exit
workspace = config.workspace("work")
with registered_queue(config, workspace) as store:
    create_managed_note(config, "work", store, sys.argv[2], revision=int(sys.argv[3]),
                        title=sys.argv[4], body=sys.argv[5], allowed=lambda: True)
""", str(config.workspace_root), action["proposal_id"], str(action["revision"]), action["title"], BODY,
         str(published)],
        check=False, timeout=10,
    )
    assert process.returncode == 73
    if not published:
        assert client.post(QUEUE, json=action).status_code == 409
        assert list(vault.glob("Memory - *.md")) == []
        assert client.get("/api/stats?workspace=work&range=7").json()["managed_notes"] == {"user": 0}
        return
    note, = list(vault.glob("Memory - *.md"))
    inode = note.stat().st_ino
    assert note.stat().st_nlink == 2
    recovered = client.post(QUEUE, json=action)
    assert recovered.status_code == 200, recovered.text
    assert note.stat().st_nlink == 1 and note.stat().st_ino == inode
    assert recovered.json()["operation_id"] in note.read_text()
    assert client.post(QUEUE, json=action).json() == recovered.json()


def test_reopening_or_excluding_a_target_prevents_publication(queue):
    client, _, _, proposed, vault = queue
    approved = approve(client, proposed)
    action = create_action(approved)
    ignore = vault / ".ciaoignore"
    ignore.write_text("Memory - *\n")
    response = client.post(QUEUE, json=action)
    assert response.status_code == 409 and "excluded" in response.json()["error"]
    ignore.unlink()
    assert client.post(QUEUE, json={
        "action": "reopen", "proposal_id": approved["id"], "revision": approved["revision"],
    }).status_code == 200
    assert client.post(QUEUE, json=action).status_code == 409
    assert list(vault.glob("Memory - *.md")) == []
