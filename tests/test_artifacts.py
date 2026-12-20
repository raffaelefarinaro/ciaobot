import json
import os
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from ciao import artifacts
from ciao.artifacts import ArtifactConflict, ArtifactStore


def test_registry_lifecycle_and_workspace_scope(tmp_path: Path):
    vault = tmp_path / "vault"
    store = ArtifactStore(vault)
    assert store.list() == []
    assert not vault.exists()
    item = store.create("Weekly", "<h1>Report</h1>", project_id="p", origin_chat_id="c", saved=False)
    key = item["id"]
    assert item["folder"] == f"Artifacts/active/{key}"
    assert item["files"] == ["README.md", "data.json", "index.html"]
    assert item["origin_chat_id"] == "c" and item["project_id"] == "p"
    assert not item["archived"] and not item["saved"] and not item["chat_id"]
    assert ArtifactStore(vault).list() == [item]
    with pytest.raises(FileNotFoundError):
        ArtifactStore(tmp_path / "other").get(key)
    with pytest.raises(ValueError, match="Archive"):
        store.delete(key)
    moved = store.update(key, title="Final", saved=True, project_id="q", chat_id="chat", archived=True)
    assert moved["folder"] == f"Artifacts/archived/{key}"
    assert moved["title"] == "Final" and moved["project_id"] == "q"
    assert moved["origin_chat_id"] == "c" and moved["chat_id"] == "chat"
    assert moved["archived"] and moved["saved"]
    with pytest.raises(ValueError, match="Restore"):
        store.publish(key, data={}, expected_revision=moved["revision"])
    assert not (vault / item["folder"]).exists()
    assert store.get(key) == moved
    assert store.update(key, archived=False)["folder"] == item["folder"]
    store.update(key, archived=True)
    store.delete(key)
    assert not (vault / moved["folder"]).exists()
    assert store.list() == []
    with pytest.raises(FileNotFoundError):
        store.render(key)


def test_publish_history_external_edit_and_restore(tmp_path: Path):
    store = ArtifactStore(tmp_path)
    first = store.create("Weekly", "original")
    key = first["id"]
    assert store.history(key) == []
    folder = tmp_path / first["folder"]
    second = store.publish(
        key, html="new", data=[42], summary="Refresh", expected_revision=first["revision"]
    )
    assert second["summary"] == "Refresh"
    assert store.history(key) == [{k: first[k] for k in ("revision", "summary", "updated_at")}]
    assert (folder / "index.html").read_text() == "new"
    assert json.loads((folder / "data.json").read_text()) == [42]
    (folder / "index.html").write_text("external")
    edited = store.get(key)
    assert edited["revision"] != second["revision"]
    with pytest.raises(ArtifactConflict, match="conflict"):
        store.publish(key, data=[], expected_revision=second["revision"])
    with pytest.raises(ArtifactConflict):
        store.restore(key, first["revision"], expected_revision=second["revision"])
    assert store.get(key) == edited
    assert store.render(key).endswith("external")
    third = store.publish(key, data=False, expected_revision=edited["revision"])
    assert store.render(key).endswith("external")
    assert json.loads((folder / "data.json").read_text()) is False
    restored = store.restore(key, first["revision"], expected_revision=third["revision"])
    assert restored["revision"] not in {third["revision"], first["revision"]}
    assert store.render(key).endswith("original")
    assert json.loads((folder / "data.json").read_text()) == {}
    assert store.history(key)[0]["revision"] == third["revision"]
    store.restore(key, edited["revision"], expected_revision=restored["revision"])
    assert store.render(key).endswith("external")
    assert json.loads((folder / "data.json").read_text()) == [42]


def test_preview_injects_safe_json_before_script_and_inlines_only_local_images(tmp_path: Path):
    store = ArtifactStore(tmp_path)
    html = """<!DOCTYPE html><html lang="en"><head><script>readData()</script></head>
    <body><img src="./assets/test.png"><img src="../secret.png"><img src="/etc/passwd">
    <img src="assets/../../secret.png"><img src="assets/secret.txt"></body></html>"""
    item = store.create("Preview", html)
    folder = tmp_path / item["folder"]
    assets = folder / "assets"
    assets.mkdir()
    (assets / "test.png").write_bytes(b"image")
    (assets / "secret.txt").write_bytes(b"secret")
    (folder.parent / "secret.png").write_bytes(b"secret")
    data = {"label": "</ScRiPt><script>alert(0)</script>&🚀"}
    (folder / "data.json").write_text(json.dumps(data))
    result = store.render(item["id"])
    assert result.lower().startswith("<!doctype html>")
    assert result.lower().count("<!doctype html>") == 1
    assert (
        result.index("default-src 'none'") < result.index("artifact-data") < result.index("readData()")
    )
    script = re.search(
        r'<script type="application/json" id="artifact-data">(.*?)</script>', result, re.S
    )
    assert script and json.loads(script[1]) == data and "<" not in script[1]
    assert 'src="data:image/png;base64,aW1hZ2U="' in result
    assert "c2VjcmV0" not in result
    assert "assets/test.png" in store.get(item["id"])["files"]
    assert (folder / "index.html").read_text() == html


@pytest.mark.parametrize(
    "target",
    [
        "Artifacts",
        "active",
        "folder",
        "index.html",
        "data.json",
        ".artifact.json",
        "assets",
        "image",
        ".history",
    ],
)
def test_no_symlink_reads_or_writes(tmp_path: Path, target: str):
    store = ArtifactStore(tmp_path)
    item = store.create("Example", '<img src="assets/test.png">')
    folder = tmp_path / item["folder"]
    (folder / "assets").mkdir()
    (folder / "assets/test.png").write_bytes(b"secret")
    (folder / ".history").mkdir()
    revision = store.get(item["id"])["revision"]
    path = {
        "Artifacts": folder.parent.parent,
        "active": folder.parent,
        "folder": folder,
        "image": folder / "assets/test.png",
    }.get(target, folder / target)
    outside = tmp_path / "outside"
    path.rename(outside)
    path.symlink_to(outside)
    if target != ".history":
        with pytest.raises(ValueError):
            store.render(item["id"])
    else:
        with pytest.raises(ValueError):
            store.history(item["id"])
    with pytest.raises(ValueError):
        store.publish(item["id"], html="unsafe", expected_revision=revision)
    assert path.is_symlink()
    if target == ".history":
        assert not list(outside.iterdir())


def test_hard_links_fifos_and_bad_data(tmp_path: Path):
    store = ArtifactStore(tmp_path)
    item = store.create("Example", "ok")
    folder = tmp_path / item["folder"]
    file = folder / "data.json"
    file.write_text("{")
    with pytest.raises(ValueError):
        store.render(item["id"])
    file.unlink()
    os.mkfifo(file)
    with pytest.raises(ValueError):
        store.render(item["id"])
    file.unlink()
    file.hardlink_to(folder / "index.html")
    with pytest.raises(ValueError):
        store.get(item["id"])
    assert store.list() == []


def test_invalid_fields_and_traversal(tmp_path: Path):
    store = ArtifactStore(tmp_path)
    item = store.create("Example", "ok")
    key = item["id"]
    for bad in ("", "..", "../abc", "/tmp/abc", "a\\b", "a\0b"):
        with pytest.raises(ValueError):
            store.get(bad)
        with pytest.raises(ValueError):
            store.restore(key, bad, expected_revision=item["revision"])
    for changes in ({"title": " "}, {"saved": 1}, {"archived": "false"}, {"folder": "other"}):
        with pytest.raises(ValueError):
            store.update(key, **changes)
    for data in (float("nan"), {1, 2}):
        with pytest.raises(ValueError):
            store.publish(key, data=data, expected_revision=item["revision"])
    with pytest.raises(ValueError):
        store.publish(key, html="x" * (artifacts._MAX_FILE + 1), expected_revision=item["revision"])
    assert store.get(key) == item
    assert not store.history(key)


def test_failed_publish_rolls_back(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    store = ArtifactStore(tmp_path)
    item = store.create("Example", "old")
    write = artifacts._write

    def fail_manifest(folder, name, text):
        if name == ".artifact.json":
            raise OSError("commit failed")
        write(folder, name, text)

    monkeypatch.setattr(artifacts, "_write", fail_manifest)
    with pytest.raises(OSError, match="commit failed"):
        store.publish(item["id"], html="new", data=123, expected_revision=item["revision"])
    folder = tmp_path / item["folder"]
    assert (folder / "index.html").read_text() == "old"
    assert json.loads((folder / "data.json").read_text()) == {}
    assert store.get(item["id"])["revision"] == item["revision"]
    assert store.history(item["id"]) == []


@pytest.mark.parametrize("external", [None, "index.html", "data.json", "both"])
def test_interrupted_publish_recovers_on_open(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, external
):
    store = ArtifactStore(tmp_path)
    item = store.create("Example", "old")
    folder = tmp_path / item["folder"]
    write = artifacts._write

    def interrupted(fd, name, text):
        # Both content files reached disk. The commit and immediate rollback fail.
        if name == ".artifact.json" or (name == "index.html" and text == "old"):
            raise OSError("storage unavailable")
        write(fd, name, text)

    with monkeypatch.context() as patch:
        patch.setattr(artifacts, "_write", interrupted)
        with pytest.raises(OSError):
            store.publish(item["id"], html="new", data=1, expected_revision=item["revision"])
    assert (folder / ".pending").exists()
    html_edited = external in ("index.html", "both")
    data_edited = external in ("data.json", "both")
    if html_edited:
        (folder / "index.html").write_text("external HTML")
    if data_edited:
        (folder / "data.json").write_text('{"external":true}')
    reopened = ArtifactStore(tmp_path)
    current = reopened.get(item["id"])
    assert (current["revision"] != item["revision"]) == bool(external)
    assert not (folder / ".pending").exists()
    assert (folder / "index.html").read_text() == ("external HTML" if html_edited else "old")
    assert (folder / "data.json").read_text() == ('{"external":true}' if data_edited else "{}\n")
    assert reopened.get(item["id"]) == current
    assert reopened.render(item["id"]).endswith("external HTML" if html_edited else "old")
    reopened.publish(item["id"], html="next", expected_revision=current["revision"])


def test_external_edit_during_publish_is_preserved(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    store = ArtifactStore(tmp_path)
    item = store.create("Example", "old")
    folder = tmp_path / item["folder"]
    write = artifacts._write

    def edit_after_html(fd, name, text):
        write(fd, name, text)
        if name == "index.html" and text == "new":
            (folder / "data.json").write_text("42")

    monkeypatch.setattr(artifacts, "_write", edit_after_html)
    with pytest.raises(ArtifactConflict):
        store.publish(item["id"], html="new", data=1, expected_revision=item["revision"])
    assert (folder / "data.json").read_text() == "42"
    assert store.render(item["id"]).endswith("old")
    assert not (folder / ".pending").exists()


def test_project_and_archive_invalidate_stale_revisions_without_refresh(tmp_path: Path):
    store = ArtifactStore(tmp_path)
    item = store.create("Example", "old", project_id="a")
    key = item["id"]
    renamed = store.update(key, saved=False, chat_id="c", title="Title", project_id="a", archived=False)
    assert renamed["revision"] == item["revision"]
    moved = store.update(key, project_id="b")
    with pytest.raises(ArtifactConflict):
        store.publish(key, html="stale", expected_revision=item["revision"])
    archived = store.update(key, archived=True)
    restored = store.update(key, archived=False)
    rows = [item, moved, archived, restored]
    assert len({row["revision"] for row in rows}) == len(rows)
    assert {row["updated_at"] for row in [renamed, *rows]} == {item["updated_at"]}
    with pytest.raises(ArtifactConflict):
        store.publish(key, html="stale", expected_revision=moved["revision"])
    assert store.history(key) == []


def test_identical_publish_leaves_every_file_untouched(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    store = ArtifactStore(tmp_path)
    item = store.create("Example", "old")
    key = item["id"]
    current = store.publish(key, data=[1], summary="original", expected_revision=item["revision"])
    history = store.history(key)
    monkeypatch.setattr(artifacts, "_write", lambda *args: pytest.fail("no-op wrote to disk"))
    for change in ({"html": "old"}, {"data": [1]}, {"html": "old", "data": [1]}):
        assert (
            store.publish(key, **change, summary="new", expected_revision=current["revision"])
            == current
        )
    assert store.history(key) == history
    assert store.get(key) == current


def test_render_size_preflight_precedes_history_and_commit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    store = ArtifactStore(tmp_path)
    item = store.create("Example", "old")
    key = item["id"]
    folder = tmp_path / item["folder"]
    (folder / "assets").mkdir()
    (folder / "assets/i.png").write_bytes(b"image" * 60)
    current = store.get(key)
    monkeypatch.setattr(artifacts, "_MAX_RENDER", len(store.render(key).encode()) + 600)
    image = '<img src="assets/i.png">'
    for change in ({"html": image * 2}, {"data": "<" * 120}, {"html": "🚀" * 160}):
        with pytest.raises(ValueError, match="Oversized artifact preview"):
            store.publish(key, **change, expected_revision=current["revision"])
        assert store.get(key) == current
        assert not (folder / ".history").exists()
        assert not (folder / ".pending").exists()
    store.publish(key, html=image, expected_revision=current["revision"])
    assert "data:image/png;base64," in store.render(key)


def test_only_one_publisher_wins(tmp_path: Path):
    store = ArtifactStore(tmp_path)
    item = store.create("Example", "old")

    def publish(value):
        try:
            ArtifactStore(tmp_path).publish(
                item["id"], html=value, data=value, expected_revision=item["revision"]
            )
            return value
        except ArtifactConflict as exc:
            assert "conflict" in str(exc)
            return None

    with ThreadPoolExecutor(2) as pool:
        winners = [result for result in pool.map(publish, ["one", "two"]) if result]
    assert len(winners) == 1
    folder = tmp_path / item["folder"]
    assert (folder / "index.html").read_text() == winners[0]
    assert json.loads((folder / "data.json").read_text()) == winners[0]
