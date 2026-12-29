"""Memory · Skills: the open proposal files and `/api/memory/proposals`."""

from __future__ import annotations

import os
import hashlib
from pathlib import Path
from types import SimpleNamespace

import pytest
from starlette.testclient import TestClient

from ciao import skill_proposals as sp
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.web.app import create_app
from tests.session import signed_in




def _skill_edits(vault: Path) -> dict:
    """The bounded scanner over open skill-edit proposals only."""
    return sp._read_proposals(vault, (sp.SKILL_EDIT,))

def proposal(
    *,
    kind: str = "skill-edit",
    status: str = "draft",
    title: str = "Ask for the date range first",
    created: str = "2026-11-26",
    change: str = "Add a first step that asks which dates to cover.",
    extra: str = "",
) -> str:
    return "\n".join([
        "---",
        f"type: {kind}",
        "target: weekly-summary",
        f"title: {title}",
        "summary: The summary skill guesses the week; ask first.",
        "rationale: |",
        "  Two chats stopped the summary to correct the range.",
        "evidence:",
        "  - chat-a290cb48",
        "  - Workspace/Care-Report.md",
        f"proposed_change: {change}",
        f"created: {created}",
        f"status: {status}",
        "---",
        "",
        f"More detail.{extra}",
        "",
    ])


def _write(vault: Path, name: str, text: str) -> Path:
    folder = vault / "Workspace" / "Proposals"
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / name
    path.write_text(text, encoding="utf-8")
    return path


def test_lists_only_open_skill_edits_newest_first(tmp_path: Path) -> None:
    _write(tmp_path, "older-skill.md", proposal(title="Older", created="2026-11-20", status="ready"))
    _write(tmp_path, "newer-skill.md", proposal(title="Newer", created="2026-11-27"))
    _write(tmp_path, "applied-skill.md", proposal(status="applied"))
    _write(tmp_path, "rejected-skill.md", proposal(status="rejected"))
    _write(tmp_path, "guide.md", proposal(kind="guide-edit"))
    _write(tmp_path, "Not-A-Slug.md", proposal())
    _write(tmp_path, "no-front-matter.md", "just text\n")
    body = _skill_edits(tmp_path)
    assert body["found"] is True
    assert [i["title"] for i in body["items"]] == ["Newer", "Older"]
    assert body["counts"] == {"waiting": 2}
    first = body["items"][0]
    assert first["path"] == "Workspace/Proposals/newer-skill.md"
    assert first["target"] == "weekly-summary"
    assert first["rationale"] == "Two chats stopped the summary to correct the range."
    assert first["evidence"] == ["chat-a290cb48", "Workspace/Care-Report.md"]
    assert first["proposed_change"] == "Add a first step that asks which dates to cover."
    assert first["created"] == "2026-11-27"
    assert first["body"] == "More detail."
    assert first["withheld"] is False
    assert first["problems"] == []


def test_general_list_preserves_all_supported_open_kinds_and_withholds_secrets(tmp_path: Path) -> None:
    kinds = {"skill-edit", "upstream-issue", "guide-edit", "note-retire", "automation",
             "command-edit", "interaction-preference"}
    for kind in kinds:
        _write(tmp_path, f"{kind}.md", proposal(kind=kind))
    _write(tmp_path, "private.md", proposal(kind="guide-edit", change="'Set password: hunter2-very-secret'"))
    _write(tmp_path, "done.md", proposal(kind="note-retire", status="applied"))
    body = sp.read_proposals(tmp_path)
    assert {item["type"] for item in body["items"]} == kinds
    assert body["counts"]["waiting"] == len(kinds) + 1
    private = next(item for item in body["items"] if item["path"].endswith("private.md"))
    assert private["withheld"] is True
    assert "hunter2-very-secret" not in repr(private)
    assert len(_skill_edits(tmp_path)["items"]) == 1


def test_exact_settled_proposal_is_confined_and_withholds_credentials(tmp_path: Path) -> None:
    _write(tmp_path, "done.md", proposal(kind="guide-edit", status="applied"))
    _write(tmp_path, "private.md", proposal(status="rejected", change="'Set password: hunter2-very-secret'"))
    assert sp.read_exact_proposal(tmp_path, "Workspace/Proposals/done.md")["status"] == "applied"
    private = sp.read_exact_proposal(tmp_path, "Workspace/Proposals/private.md")
    assert private["withheld"] and "hunter2-very-secret" not in repr(private)
    assert sp.read_exact_proposal(tmp_path, "../done.md") is None
    (tmp_path / "Workspace" / "Proposals" / "link.md").symlink_to(tmp_path / "Workspace" / "Proposals" / "done.md")
    assert sp.read_exact_proposal(tmp_path, "Workspace/Proposals/link.md") is None


def test_exact_route_is_workspace_confined_and_read_only(setup: SimpleNamespace) -> None:
    vault = setup.root / "memory-vault" / "personal"
    _write(vault, "done.md", proposal(status="rejected"))
    response = setup.client.get("/api/memory/proposals", params={"workspace": "personal", "path": "Workspace/Proposals/done.md"})
    assert response.status_code == 200
    assert response.json()["item"]["status"] == "rejected"
    response = setup.client.get("/api/memory/proposals", params={"workspace": "personal", "path": "../done.md"})
    assert response.json()["item"] is None


def test_exact_route_reads_open_proposal_outside_list_cap(setup: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    vault = setup.root / "memory-vault" / "personal"
    _write(vault, "a.md", proposal())
    _write(vault, "z.md", proposal())
    monkeypatch.setattr(sp, "MAX_ITEMS", 1)
    url = "/api/memory/proposals"
    assert setup.client.get(url, params={"workspace": "personal"}).json()["truncated"]
    path = "Workspace/Proposals/z.md"
    params = {"workspace": "personal", "path": path}
    row = setup.client.get(url, params=params).json()["item"]
    info = (vault / path).stat()
    assert row["status"] == "draft" and row["path"] == path
    assert row["revision"] == hashlib.sha256((vault / path).read_bytes()).hexdigest()
    assert row["identity"] == f"{info.st_dev}:{info.st_ino}"
    assert setup.client.get(url, params={**params, "workspace": "work"}).json()["item"] is None


@pytest.mark.parametrize("kind", ["note_edit", "review"])
def test_released_pointer_respects_exact_settlement_before_bullet_removal(setup: SimpleNamespace, kind: str) -> None:
    import json
    workspace = "personal"
    root = setup.root / "memory-vault" / workspace / "Workspace"
    root.mkdir(parents=True, exist_ok=True)
    identity = "1234567890abcdef"
    text = "Review the proposed change."
    source = f"skill-draft:{identity}" if kind == "review" else "Chat"
    bullet = f"- [{kind} {identity}] {text}  _(from: {source})_\n"
    queue = root / "Memory-Proposals.md"
    queue.write_text(bullet)
    fields = [workspace, kind, text, source, identity, ""]
    key = "prv_" + hashlib.sha256(json.dumps(fields, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()

    def read():
        return setup.client.get("/api/memory/proposals", params={"workspace": workspace, "legacy_key": key}).json()["item"]

    folder = root / ("Skill-Drafts" if kind == "review" else "Memory-Note-Edit-Proposals")
    folder.mkdir()
    sidecar = folder / f"{identity}.json"
    pending = {"id": identity, "workspace": workspace}
    if kind == "note_edit":
        pending.update(settled="", accepted=False, receipt_id="")
        sidecar.write_text(json.dumps({"schema": 1, "proposal": pending}))
        assert read()["text"] == text
        sidecar.write_text(json.dumps({"schema": 1, "proposal": {**pending, "settled": "2026-01-01T00:00:00Z"}}))
        assert read() is None  # The sidecar committed, but no generic decision or removal happened yet.
    else:
        pending.update(schema=1, target="upstream_issue", lifecycle="pending")
        sidecar.write_text(json.dumps(pending))
        assert read()["text"] == text
        history = root / "Memory-Proposals.dismissed.jsonl"
        history.write_text(json.dumps({"text": source, "proposal_id": identity, "promoted_at": "2026-01-01"}) + "\n")
        assert read() is None  # Ledger is authoritative even while the sidecar still says pending.
        sidecar.unlink()
        assert read() is None
    assert queue.read_text() == bullet


def test_released_review_key_finds_only_original_workspace_bullet(setup: SimpleNamespace) -> None:
    import json
    fields = ["personal", "people", "Mo likes tea.", "Chat", "Mo", ""]
    key = "prv_" + hashlib.sha256(json.dumps(fields, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
    queue = setup.root / "memory-vault" / "personal" / "Workspace" / "Memory-Proposals.md"
    queue.parent.mkdir(parents=True, exist_ok=True)
    queue.write_text("- [people Mo] Mo likes tea.  _(from: Chat)_\n", encoding="utf-8")
    url = "/api/memory/proposals"
    response = setup.client.get(url, params={"workspace": "personal", "legacy_key": key})
    assert response.json()["item"]["text"] == "Mo likes tea."
    assert setup.client.get(url, params={"workspace": "work", "legacy_key": key}).json()["item"] is None
    assert setup.client.get(url, params={"workspace": "personal", "legacy_key": "prv_" + "0" * 64}).json()["item"] is None
    history = queue.with_suffix(".dismissed.log")
    history.write_text('{"text":"Mo likes tea","dismissed_at":"2026-01-01"}\n', encoding="utf-8")
    assert setup.client.get(url, params={"workspace": "personal", "legacy_key": key}).json()["item"] is None
    assert "Mo likes tea." in queue.read_text()
    history.unlink()
    queue.unlink()
    assert setup.client.get(url, params={"workspace": "personal", "legacy_key": key}).json()["item"] is None


def test_released_skill_key_uses_original_change_and_declines_settled_or_migrated_records(setup: SimpleNamespace) -> None:
    import json
    vault = setup.root / "memory-vault" / "personal"
    skill = "weekly-summary"
    proposal_id = hashlib.sha256(f"personal\0{skill}".encode()).hexdigest()[:16]
    change = "Demander les dates.\n\n```md\n## Keep this heading in the change\n```"
    payload = json.dumps(["personal", "skill", proposal_id, change], ensure_ascii=False, separators=(",", ":"))
    key = "prv_" + hashlib.sha256(payload.encode()).hexdigest()
    original = vault / "Workspace" / "Skill-Proposals" / f"{skill}.md"
    original.parent.mkdir(parents=True)
    raw = f"---\nschema: 1\ntype: skill-proposal\nworkspace: personal\nskill: {skill}\nlifecycle: pending\n---\n# Ask first\n\n## Proposed change\n\n{change}\n"
    original.write_text(raw, encoding="utf-8")

    def read(workspace="personal"):
        response = setup.client.get("/api/memory/proposals", params={"workspace": workspace, "legacy_key": key})
        assert response.status_code == 200
        return response.json()["item"]

    assert read()["text"] == change
    assert read("work") is None
    assert original.read_text() == raw
    history = original.parent.parent / "Memory-Proposals.dismissed.jsonl"
    finding = "change:" + hashlib.sha256(" ".join(change.split()).encode()).hexdigest()
    history.write_text(json.dumps({
        "text": f"skill:{skill}", "proposal_id": proposal_id, "finding": finding, "promoted_at": "2026-01-01",
    }) + "\n")
    assert read() is None  # Settlement can precede changing the original file.
    history.unlink()
    original.write_text(raw.replace("pending", "dismissed"), encoding="utf-8")
    assert read() is None
    original.unlink()
    _write(vault, f"{skill}.md", proposal())
    assert read() is None


def test_released_review_fails_closed_on_symlinks_and_withholds_secrets(tmp_path: Path) -> None:
    import json
    line = "- [people Mo] password: hunter2-very-secret  _(from: Chat)_"
    parts = ["work", "people", "password: hunter2-very-secret", "Chat", "Mo", ""]
    key = "prv_" + hashlib.sha256(json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
    folder = tmp_path / "Workspace"
    folder.mkdir()
    outside = tmp_path / "outside.md"
    outside.write_text(line)
    queue = folder / "Memory-Proposals.md"
    queue.symlink_to(outside)
    assert sp.read_legacy_review(tmp_path, "work", key) is None
    queue.unlink()
    queue.write_text(line)
    assert sp.read_legacy_review(tmp_path, "work", key) == {"withheld": True}


def test_general_list_preserves_skipped_and_truncated_signals(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _write(tmp_path, "a-large.md", proposal(kind="guide-edit", extra="x" * (70 * 1024)))
    _write(tmp_path, "b-guide.md", proposal(kind="guide-edit"))
    _write(tmp_path, "c-retire.md", proposal(kind="note-retire"))
    monkeypatch.setattr(sp, "MAX_ITEMS", 1)
    body = sp.read_proposals(tmp_path)
    assert body["skipped"] == 1
    assert body["truncated"] is True
    assert [item["type"] for item in body["items"]] == ["guide-edit"]


def test_general_list_distinguishes_missing_from_unreadable_and_cyclic_metadata(tmp_path: Path) -> None:
    assert sp.read_proposals(tmp_path)["folder_state"] == "missing"
    _write(tmp_path, "cycle.md", proposal().replace("evidence:\n  - chat-a290cb48\n  - Workspace/Care-Report.md", "evidence: &cycle [*cycle]"))
    result = sp.read_proposals(tmp_path)
    assert result["folder_state"] == "available"
    assert result["skipped"] == 1
    assert result["items"] == []


def test_no_folder_is_found_false(tmp_path: Path) -> None:
    assert _skill_edits(tmp_path) == {
        "found": False, "items": [], "counts": {"waiting": 0}, "skipped": 0, "truncated": False,
    }


def test_the_checker_problems_ride_along(tmp_path: Path) -> None:
    text = proposal().replace("summary: The summary skill guesses the week; ask first.\n", "")
    _write(tmp_path, "missing-summary.md", text)
    [item] = _skill_edits(tmp_path)["items"]
    assert item["summary"] == ""
    assert item["problems"] == ["missing or empty front matter fields: summary"]


def test_credential_shaped_text_is_withheld(tmp_path: Path) -> None:
    secret = "hunter2-very-secret"
    _write(tmp_path, "leaky.md", proposal(change=f"'Set password: {secret} in the config'"))
    [item] = _skill_edits(tmp_path)["items"]
    assert item["withheld"] is True
    assert secret not in repr(item)
    assert item["title"] == "" and item["proposed_change"] == "" and item["evidence"] == []
    assert any("credential-shaped" in problem for problem in item["problems"])


@pytest.mark.parametrize("change", [
    # A token behind a label redact_text does not know.
    "'Use the key ghp_" + "a" * 40 + " when calling the API'",
    # The same token spelled with YAML escapes: the raw line carries no token.
    '"Use the key \\x67hp_' + "a" * 40 + '"',
])
def test_a_token_in_a_decoded_field_is_withheld(tmp_path: Path, change: str) -> None:
    _write(tmp_path, "leaky.md", proposal(change=change))
    [item] = _skill_edits(tmp_path)["items"]
    assert item["withheld"] is True
    assert "a" * 40 not in repr(item)


def test_ordinary_prose_is_not_withheld(tmp_path: Path) -> None:
    _write(tmp_path, "plain.md", proposal(change="'Add a step: ask which dates to cover, then collect notes (see Workspace/Care-Report.md).'"))
    [item] = _skill_edits(tmp_path)["items"]
    assert item["withheld"] is False


@pytest.mark.skipif(os.name == "nt", reason="symlinks need privileges on Windows")
def test_links_are_never_followed(tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "elsewhere.md").write_text(proposal(title="Outside"), encoding="utf-8")
    vault = tmp_path / "vault"
    _write(vault, "real.md", proposal(title="Real"))
    (vault / "Workspace" / "Proposals" / "linked.md").symlink_to(outside / "elsewhere.md")
    body = _skill_edits(vault)
    assert [i["title"] for i in body["items"]] == ["Real"]
    assert body["skipped"] == 1
    general = sp.read_proposals(vault)
    assert [i["title"] for i in general["items"]] == ["Real"]
    assert general["skipped"] == 1
    # A link at the folder itself: nothing is listed.
    other = tmp_path / "other"
    (other / "Workspace").mkdir(parents=True)
    (other / "Workspace" / "Proposals").symlink_to(vault / "Workspace" / "Proposals")
    assert _skill_edits(other)["items"] == []
    assert _skill_edits(other)["found"] is False
    assert sp.read_proposals(other)["found"] is False
    assert sp.read_proposals(other)["folder_state"] == "unreadable"


def test_an_oversized_file_is_skipped(tmp_path: Path) -> None:
    _write(tmp_path, "huge.md", proposal(extra="x" * (70 * 1024)))
    body = _skill_edits(tmp_path)
    assert body["items"] == [] and body["skipped"] == 1


def test_only_open_skill_edits_count_toward_the_cap(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sp, "MAX_ITEMS", 2)
    # Decided and other-kind files sort first and must not use up the cap.
    for n in range(3):
        _write(tmp_path, f"a-done-{n}.md", proposal(status="rejected"))
        _write(tmp_path, f"b-guide-{n}.md", proposal(kind="guide-edit"))
    _write(tmp_path, "c-open.md", proposal(title="Open one"))
    body = _skill_edits(tmp_path)
    assert [i["title"] for i in body["items"]] == ["Open one"] and body["truncated"] is False
    for n in range(2):
        _write(tmp_path, f"d-open-{n}.md", proposal(title=f"More {n}"))
    body = _skill_edits(tmp_path)
    assert len(body["items"]) == 2 and body["truncated"] is True


def test_reads_are_bounded(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sp, "MAX_READS", 2)
    for n in range(3):
        _write(tmp_path, f"p-{n}.md", proposal(title=f"P{n}"))
    body = _skill_edits(tmp_path)
    assert body["truncated"] is True and len(body["items"]) == 2


@pytest.fixture
def setup(tmp_path: Path) -> SimpleNamespace:
    cfg = CiaoConfig(
        pwa_auth_token="test-secret",
        workspace_root=tmp_path,
        state_path=tmp_path / ".runtime",
        media_root=tmp_path / "media",
        vault_root=tmp_path / "memory-vault",
        workspaces={
            "personal": WorkspaceConfig(name="personal", vault_root="memory-vault/personal"),
            "work": WorkspaceConfig(name="work", vault_root="memory-vault/work"),
        },
    )
    app = create_app(cfg)
    app.state.schedule_manager = SimpleNamespace(get_with_revision=lambda _schedule_id: None)
    return SimpleNamespace(app=app, client=signed_in(TestClient(app)), root=tmp_path)


def test_route_reads_the_named_workspace(setup: SimpleNamespace) -> None:
    _write(setup.root / "memory-vault" / "personal", "ask-dates.md", proposal())
    _write(setup.root / "memory-vault" / "work", "other.md", proposal(title="Work one"))
    body = setup.client.get("/api/memory/proposals?workspace=personal").json()
    assert body["workspace"] == "personal"
    assert body["counts"] == {"waiting": 1}
    [item] = body["items"]
    assert item["open_path"] == "memory-vault/personal/Workspace/Proposals/ask-dates.md"
    assert item["title"] == "Ask for the date range first"
    work = setup.client.get("/api/memory/proposals?workspace=work").json()
    assert [i["title"] for i in work["items"]] == ["Work one"]


def test_general_route_is_authenticated_and_workspace_scoped(setup: SimpleNamespace) -> None:
    _write(setup.root / "memory-vault" / "personal", "guide.md", proposal(kind="guide-edit"))
    _write(setup.root / "memory-vault" / "work", "other.md", proposal(kind="note-retire"))
    assert TestClient(setup.app).get("/api/memory/proposals?workspace=personal").status_code == 401
    assert setup.client.get("/api/memory/proposals?workspace=nope").status_code == 400
    body = setup.client.get("/api/memory/proposals?workspace=personal").json()
    assert body["workspace"] == "personal"
    assert [item["type"] for item in body["items"]] == ["guide-edit"]
    assert body["items"][0]["open_path"] == "memory-vault/personal/Workspace/Proposals/guide.md"
    path = setup.root / body["items"][0]["open_path"]
    assert body["items"][0]["identity"] == f"{path.stat().st_dev}:{path.stat().st_ino}"
    assert body["items"][0]["revision"] == hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.mark.parametrize("kind", ["automation", "command-edit", "interaction-preference", "skill-edit"])
def test_learning_decision_only_rejects_and_undoes(setup: SimpleNamespace, kind: str) -> None:
    vault = setup.root / "memory-vault" / "personal"
    original = proposal(kind=kind, status="ready")
    path = _write(vault, "weekly.md", original)
    item = setup.client.get("/api/memory/proposals?workspace=personal").json()["items"][0]
    assert item["type"] == kind and not item["problems"]
    request = {"workspace": "personal", "path": item["path"], "kind": item["type"],
               "revision": item["revision"], "identity": item["identity"]}
    url = "/api/memory/proposal-decision"
    assert setup.client.post(url, json={**request, "op": "apply"}).status_code == 409
    assert path.read_text() == original
    rejected = setup.client.post(url, json={**request, "op": "reject"})
    assert rejected.status_code == 200
    assert path.read_text() == original.replace("status: ready", "status: rejected")
    assert sp.read_exact_proposal(vault, item["path"])["status"] == "rejected"
    assert setup.client.post(url, json={**request, "op": "undo", **rejected.json()}).status_code == 200
    assert path.read_text() == original


def test_decision_receipt_binds_undo_to_exact_rejected_content(setup: SimpleNamespace) -> None:
    path = _write(setup.root / "memory-vault" / "personal", "guide.md", proposal(kind="guide-edit", status="ready"))
    revision = hashlib.sha256(path.read_bytes()).hexdigest()
    request = {"workspace": "personal", "path": "Workspace/Proposals/guide.md", "kind": "guide-edit", "revision": revision, "identity": f"{path.stat().st_dev}:{path.stat().st_ino}", "op": "reject"}
    assert TestClient(setup.app).post("/api/memory/proposal-decision", json=request).status_code == 401
    response = setup.client.post("/api/memory/proposal-decision", json=request)
    assert response.status_code == 200
    receipt = response.json()
    assert receipt["previous_status"] == "ready"
    assert "status: rejected" in path.read_text()
    path.write_text(proposal(kind="guide-edit", status="rejected", title="replacement"))
    undo = {**request, "op": "undo", **receipt}
    assert setup.client.post("/api/memory/proposal-decision", json=undo).status_code == 409
    assert "replacement" in path.read_text()


@pytest.mark.skipif(os.name == "nt", reason="symlinks need privileges on Windows")
def test_decision_does_not_write_through_a_symlink(setup: SimpleNamespace) -> None:
    vault = setup.root / "memory-vault" / "personal"
    outside = setup.root / "outside.md"
    outside.write_text(proposal(kind="guide-edit"))
    folder = vault / "Workspace" / "Proposals"
    folder.mkdir(parents=True)
    (folder / "guide.md").symlink_to(outside)
    request = {"workspace": "personal", "path": "Workspace/Proposals/guide.md", "kind": "guide-edit",
               "revision": hashlib.sha256(outside.read_bytes()).hexdigest(), "identity": f"{outside.stat().st_dev}:{outside.stat().st_ino}", "op": "reject"}
    response = setup.client.post("/api/memory/proposal-decision", json=request)
    assert response.status_code in (409, 422)
    assert "status: draft" in outside.read_text()


def test_decision_undo_restores_actual_status_and_refuses_identical_replacement(setup: SimpleNamespace) -> None:
    path = _write(setup.root / "memory-vault" / "personal", "a.md", proposal(status="ready"))
    request = {"workspace": "personal", "path": "Workspace/Proposals/a.md", "kind": "skill-edit",
               "revision": hashlib.sha256(path.read_bytes()).hexdigest(), "identity": f"{path.stat().st_dev}:{path.stat().st_ino}", "op": "reject"}
    receipt = setup.client.post("/api/memory/proposal-decision", json=request).json()
    undo = {**request, "op": "undo", **receipt}
    assert setup.client.post("/api/memory/proposal-decision", json={**undo, "previous_status": "draft"}).status_code == 409
    assert setup.client.post("/api/memory/proposal-decision", json={**undo, "workspace": "work"}).status_code == 409
    assert setup.client.post("/api/memory/proposal-decision", json=undo).status_code == 200
    assert "status: ready" in path.read_text()
    request["identity"] = f"{path.stat().st_dev}:{path.stat().st_ino}"
    second_receipt = setup.client.post("/api/memory/proposal-decision", json=request).json()
    assert setup.client.post("/api/memory/proposal-decision", json=undo).status_code == 409
    same = path.read_bytes()
    replacement = path.with_name("replacement.tmp")
    replacement.write_bytes(same)
    replacement.replace(path)
    assert setup.client.post("/api/memory/proposal-decision", json={**request, "op": "undo", **second_receipt}).status_code == 409


def test_decision_refuses_stale_revision_and_wrong_workspace(setup: SimpleNamespace) -> None:
    personal = _write(setup.root / "memory-vault" / "personal", "a.md", proposal(status="draft"))
    work = _write(setup.root / "memory-vault" / "work", "a.md", proposal(status="ready"))
    request = {"workspace": "work", "path": "Workspace/Proposals/a.md", "kind": "skill-edit",
               "revision": hashlib.sha256(personal.read_bytes()).hexdigest(), "identity": f"{personal.stat().st_dev}:{personal.stat().st_ino}", "op": "reject"}
    assert setup.client.post("/api/memory/proposal-decision", json=request).status_code == 409
    assert "status: ready" in work.read_text()


def test_decision_refuses_unknown_or_running_care_state(setup: SimpleNamespace) -> None:
    path = _write(setup.root / "memory-vault" / "personal", "a.md", proposal())
    request = {"workspace": "personal", "path": "Workspace/Proposals/a.md", "kind": "skill-edit",
               "revision": hashlib.sha256(path.read_bytes()).hexdigest(), "identity": f"{path.stat().st_dev}:{path.stat().st_ino}", "op": "reject"}
    setup.app.state.schedule_manager = None
    assert setup.client.post("/api/memory/proposal-decision", json=request).status_code == 503
    setup.app.state.schedule_manager = SimpleNamespace(get_with_revision=lambda _id: (SimpleNamespace(last_status="running"), "revision"))
    assert setup.client.post("/api/memory/proposal-decision", json=request).status_code == 423
    assert "status: draft" in path.read_text()


def test_decision_refuses_replacement_with_identical_bytes_after_listing(setup: SimpleNamespace) -> None:
    path = _write(setup.root / "memory-vault" / "personal", "a.md", proposal())
    item = setup.client.get("/api/memory/proposals?workspace=personal").json()["items"][0]
    replacement = path.with_name("replacement.tmp")
    replacement.write_bytes(path.read_bytes())
    replacement.replace(path)
    response = setup.client.post("/api/memory/proposal-decision", json={
        "workspace": "personal", "path": item["path"], "kind": item["type"],
        "revision": item["revision"], "identity": item["identity"], "op": "reject",
    })
    assert response.status_code == 409
    assert "status: draft" in path.read_text()


def test_folded_status_rejects_without_corrupting_yaml_and_undo_restores_exact_bytes(setup: SimpleNamespace) -> None:
    original = proposal(status="ready").replace("status: ready\n", "status: >-\n  ready\n")
    path = _write(setup.root / "memory-vault" / "personal", "folded.md", original)
    item = setup.client.get("/api/memory/proposals?workspace=personal").json()["items"][0]
    request = {"workspace": "personal", "path": item["path"], "kind": item["type"],
               "revision": item["revision"], "identity": item["identity"], "op": "reject"}
    response = setup.client.post("/api/memory/proposal-decision", json=request)
    assert response.status_code == 200
    from ciao.proposal_files import read_front_matter
    parsed = read_front_matter(path.read_text())
    assert parsed is not None and parsed[0]["status"] == "rejected"
    assert setup.client.post("/api/memory/proposal-decision", json={**request, "op": "undo", **response.json()}).status_code == 200
    assert path.read_text() == original


@pytest.mark.skipif(os.name == "nt", reason="POSIX no-follow write seam")
def test_decision_refuses_link_swapped_after_staging(setup: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    path = _write(setup.root / "memory-vault" / "personal", "a.md", proposal())
    outside = setup.root / "outside.md"
    outside.write_text(proposal(title="outside"))
    request = {"workspace": "personal", "path": "Workspace/Proposals/a.md", "kind": "skill-edit",
               "revision": hashlib.sha256(path.read_bytes()).hexdigest(), "identity": f"{path.stat().st_dev}:{path.stat().st_ino}", "op": "reject"}
    real_fsync = os.fsync
    swapped = False

    def swap_at_fsync(fd: int) -> None:
        nonlocal swapped
        if not swapped:
            swapped = True
            path.rename(path.with_name("original.backup"))
            path.symlink_to(outside)
        real_fsync(fd)

    monkeypatch.setattr(os, "fsync", swap_at_fsync)
    assert setup.client.post("/api/memory/proposal-decision", json=request).status_code == 409
    assert "status: draft" in outside.read_text()
    assert "status: draft" in path.with_name("original.backup").read_text()


@pytest.mark.skipif(os.name == "nt", reason="POSIX no-follow write seam")
def test_decision_refuses_parent_swapped_after_staging(setup: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    path = _write(setup.root / "memory-vault" / "personal", "a.md", proposal())
    outside = setup.root / "outside"
    outside.mkdir()
    external = outside / "a.md"
    external.write_text(proposal(title="outside"))
    request = {"workspace": "personal", "path": "Workspace/Proposals/a.md", "kind": "skill-edit",
               "revision": hashlib.sha256(path.read_bytes()).hexdigest(), "identity": f"{path.stat().st_dev}:{path.stat().st_ino}", "op": "reject"}
    real_fsync = os.fsync
    swapped = False
    folder = path.parent
    saved = folder.with_name("old-proposals")

    def swap_at_fsync(fd: int) -> None:
        nonlocal swapped
        if not swapped:
            swapped = True
            folder.rename(saved)
            folder.symlink_to(outside, target_is_directory=True)
        real_fsync(fd)

    monkeypatch.setattr(os, "fsync", swap_at_fsync)
    assert setup.client.post("/api/memory/proposal-decision", json=request).status_code == 409
    assert "status: draft" in external.read_text()
    assert "status: draft" in (saved / "a.md").read_text()


def test_route_requires_a_session_and_a_known_workspace(setup: SimpleNamespace) -> None:
    assert TestClient(setup.app).get("/api/memory/proposals?workspace=personal").status_code == 401
    assert setup.client.get("/api/memory/proposals").status_code == 400
    assert setup.client.get("/api/memory/proposals?workspace=nope").status_code == 400
    # A path outside the proposals folder is never read.
    body = setup.client.get("/api/memory/proposals?workspace=personal&path=/etc").json()
    assert body["item"] is None
    assert setup.client.post("/api/memory/proposals", json={}).status_code == 405


def test_a_conditional_save_writes_only_over_the_text_it_read(setup: SimpleNamespace) -> None:
    setup.app.state.project_chat_manager = SimpleNamespace(get_chat=lambda _chat_id: None)
    path = _write(setup.root / "memory-vault" / "personal", "ask-dates.md", proposal())
    rel = "memory-vault/personal/Workspace/Proposals/ask-dates.md"
    read = path.read_text(encoding="utf-8")
    rejected = read.replace("status: draft", "status: rejected")
    # Someone edited the file after the page read it: nothing is written.
    edited = read.replace("More detail.", "Edited meanwhile.")
    path.write_text(edited, encoding="utf-8")
    stale = setup.client.post("/api/workspace-file", json={"path": rel, "content": rejected, "expected_content": read})
    assert stale.status_code == 409 and stale.json()["code"] == "file_changed"
    assert path.read_text(encoding="utf-8") == edited
    # The text it read is still there: the save goes through.
    path.write_text(read, encoding="utf-8")
    ok = setup.client.post("/api/workspace-file", json={"path": rel, "content": rejected, "expected_content": read})
    assert ok.status_code == 200
    assert path.read_text(encoding="utf-8") == rejected
    # A missing file never matches, and a non-text expectation is refused.
    gone = "memory-vault/personal/Workspace/Proposals/gone.md"
    assert setup.client.post("/api/workspace-file", json={"path": gone, "content": "x", "expected_content": ""}).status_code == 409
    assert setup.client.post("/api/workspace-file", json={"path": rel, "content": "x", "expected_content": 1}).status_code == 400
    # Without the field the save is unconditional, as before.
    assert setup.client.post("/api/workspace-file", json={"path": rel, "content": read}).status_code == 200
