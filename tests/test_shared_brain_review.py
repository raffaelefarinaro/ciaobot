from __future__ import annotations

import asyncio
import json
import os
import threading
import time
from contextlib import contextmanager
from dataclasses import replace
from datetime import date
from functools import partial

import pytest

from ciao import shared_brain, shared_brain_review as review
from ciao.config import CiaoConfig, SharedBrainLink, WorkspaceConfig
from ciao.fts_search import ConnectedRegistration, ConnectedWorkspaceChanged
from ciao.os_support import folder_io
from ciao.shared_brain_graph import Directory, open_registered_brain
from ciao.workspaces import (
    WorkspaceRegistryBusy,
    acquire_workspace_registry,
    active_registry_owner,
    registry_owner_scope,
    workspace_registry_claim,
)


@pytest.fixture
def registered_brains(tmp_path):
    base = tmp_path.resolve()
    roots = {key: base / key for key in ("team", "other")}
    links = []
    for key, root in roots.items():
        root.mkdir()
        fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            identity = folder_io.directory_registration_identity(fd)
        finally:
            os.close(fd)
        if identity is None:
            pytest.skip("directory registration identity unavailable")
        links.append(SharedBrainLink(key, str(root), f"folder:{root}", kind="folder",
                                     directory_identity=identity))
    install = base / "install"
    runtime = install / ".runtime"
    runtime.mkdir(parents=True)
    workspace = WorkspaceConfig("personal", "personal", shared_brains=links)
    config = CiaoConfig(
        pwa_auth_token="test-token", workspace_root=install, vault_root=install / "memory-vault",
        state_path=runtime / "state.json", media_root=runtime / "media",
        workspaces={workspace.name: workspace},
    )
    config.persist_workspace_registry()
    registration = ConnectedRegistration.capture(runtime)
    openers = {
        link.name: partial(open_registered_brain, config, workspace, registration, link)
        for link in links
    }
    return roots, openers, runtime


def _rotation(state, openers):
    config, _, registration, _ = openers["team"].args
    return review.ReviewRotation(state, config=config, registration=registration)


def test_care_empty_requires_whole_fresh_scan(registered_brains, monkeypatch):
    roots, openers, runtime = registered_brains
    rotation = _rotation(runtime / "care.json", openers)
    team = roots["team"]
    (team / ".ciaoignore").write_text("Hidden.md\n")
    (team / "Hidden.md").write_text("Private")
    page = rotation.sample("team", openers["team"], "empty")
    assert review.inspect_page(page, date.today()).counts == {"empty": 1}
    rotation.acknowledge("empty", openers, [page.page_id])
    (team / "Note.md").write_text("A note")
    monkeypatch.setattr(review, "MAX_NOTES_PER_BRAIN", 1)
    start = rotation.sample("team", openers["team"], "first")
    assert review.inspect_page(start, date.today()).counts["limited"] == 1
    rotation.acknowledge("first", openers, [start.page_id])
    tail = rotation.sample("team", openers["team"], "tail")
    assert not tail.notes and "empty" not in review.inspect_page(tail, date.today()).counts


@pytest.mark.parametrize(("first", "second", "expected"), [
    ("# Identical", "# Identical", {"duplicate": 1, "metadata": 2, "disconnected": 2}),
    ("# Aurora deployment plan", "# Aurora deployment checklist", {"link": 1, "metadata": 2, "disconnected": 2}),
    ("# Weekly project notes", "# Weekly project review", {"metadata": 2, "disconnected": 2}),
    ("# A\n```\n[example](B.md)\n```", "# B", {"metadata": 2, "disconnected": 2}),
    ("[See B](B.md)", "# B", {"metadata": 2}),
    ("---\ntype: document\nupdated: 2025-01-01\nstatus: open\n---\n# Launch\n[See B](B.md)",
     "---\ntype: document\nupdated: 2025-01-02\nstatus: closed\n---\n# Launch",
     {"conflict": 1, "same_title": 1, "stale": 1}),
    ("---\ntype: document\nupdated: 2025-01-15\nrelated: [B.md]\n---\n# Launch",
     "---\ntype: document\nupdated: 2025-01-15\n---\n# Checklist", {}),
])
def test_care_page_signals(registered_brains, first, second, expected):
    roots, openers, runtime = registered_brains
    for name, text in (("A.md", first), ("B.md", second)):
        (roots["team"] / name).write_text(text)
    page = _rotation(runtime / "care.json", openers).sample("team", openers["team"], "test")
    result = review.inspect_page(page, date(2025, 1, 31))
    assert result.counts == {"limited": 1, **expected}
    assert result.candidates == ({"A.md", "B.md"} if expected else set())


def test_care_rejects_aliases_before_loading_yaml(registered_brains, monkeypatch):
    roots, openers, runtime = registered_brains
    (roots["team"] / "Alias.md").write_text("---\nx: &x [a, b]\ny: [*x, *x]\n---\n# Example")
    page = _rotation(runtime / "care.json", openers).sample("team", openers["team"], "test")
    monkeypatch.setattr(review.vault_index, "_parse_frontmatter", lambda _: pytest.fail("alias reached loader"))
    assert review.inspect_page(page, date.today()).counts == {"limited": 1}


def test_care_recognizes_starter_without_queueing_templates(registered_brains):
    from ciao.brain_templates import PublicSetup, starter_files

    roots, openers, runtime = registered_brains
    for name, text in starter_files(PublicSetup("Team plans"), ["decision"]).items():
        path = roots["team"] / name
        path.parent.mkdir(exist_ok=True)
        path.write_text(text)
    page = _rotation(runtime / "care.json", openers).sample("team", openers["team"], "test")
    result = review.inspect_page(page, date.today())
    assert result.counts == {"starter": 1} and not result.candidates


def test_scoped_scan_limits_reads_and_repeats_selection_for_same_dispatch(registered_brains, monkeypatch):
    roots, openers, _ = registered_brains
    team = roots["team"]
    for i in range(14):
        (team / f"ignored{i}.md").write_text("Excluded")
        (team / f"allowed{i}.md").write_text(f"Content {i}")
    (team / ".ciaoignore").write_text("ignored*.md\n")
    link = replace(openers["team"].args[-1], project_ids=("project",))
    original = Directory.read
    read_paths = []

    def read(directory, name, expected, limit):
        if name.endswith(".md"):
            assert name.startswith("allowed") and limit == review.MAX_NOTE_BYTES
            read_paths.append(name)
        return original(directory, name, expected, limit)

    monkeypatch.setattr(Directory, "read", read)
    samples = []
    for run in ("first", "first", "second", "third"):
        read_paths.clear()
        with openers["team"]() as directory:
            counts = review.project_health(directory, link, run, date.today())
        assert counts["limited"] and counts["sampled"] == len(read_paths) == review.MAX_NOTES_PER_BRAIN
        samples.append(frozenset(read_paths))
    assert samples[0] == samples[1] and len(set(samples)) > 1


def test_sample_reads_only_bounded_regular_notes_and_redacts_before_delivery(registered_brains):
    roots, openers, runtime = registered_brains
    root = roots["team"]
    outside = roots["other"] / "secret.md"
    outside.write_text("Outside content")
    (root / "linked").symlink_to(outside.parent, target_is_directory=True)
    (root / "link.md").symlink_to(outside)
    os.link(outside, root / "hard.md")
    os.mkfifo(root / "pipe.md")
    (root / "oversize.md").write_bytes(b"x" * (review.MAX_NOTE_BYTES + 1))
    (root / ".git").mkdir()
    (root / ".git" / "ignored.md").write_text("Hidden metadata")
    (root / "Private").mkdir()
    (root / "Private" / "ignored.md").write_text("Ignored content")
    (root / ".ciaoignore").write_text("Private/\n")
    (root / "Notes").mkdir()
    (root / "Notes" / "Rollout.md").write_text(
        "Use gradual rollout.\napi_key: sk-live-abcdef0123456789",
    )

    state = runtime / "cursors.json"
    page = _rotation(state, openers).sample("team", openers["team"], "first")
    assert [(note.path, note.text) for note in page.notes] == [
        ("Notes/Rollout.md", "Use gradual rollout.\napi_key: [redacted]"),
    ]
    assert page.limited
    assert b"gradual rollout" not in state.read_bytes()
    with openers["team"]() as directory:
        for unsafe in ("../secret.md", "linked/secret.md", "Private/ignored.md", "hard.md"):
            with pytest.raises((OSError, ValueError)):
                review.read_note(directory, unsafe)


@pytest.mark.parametrize("change", ["rename", "remove", "ignore", "replace", "edit", "touch", "symlink", "root"])
def test_acknowledgment_requires_exact_sampled_revision(registered_brains, change):
    roots, openers, runtime = registered_brains
    root = roots["team"]
    source = root / "Note.md"
    source.write_text("Before")
    state = runtime / "cursors.json"
    rotation = _rotation(state, openers)
    page = rotation.sample("team", openers["team"], "initial")

    if change == "rename":
        source.rename(root / "Renamed.md")
    elif change == "remove":
        source.unlink()
    elif change == "ignore":
        (root / ".ciaoignore").write_text("Note.md\n")
    elif change == "replace":
        replacement = root / "replacement"
        replacement.write_text("Before")
        replacement.replace(source)
    elif change == "edit":
        source.write_text("Edited")
    elif change == "touch":
        info = source.stat()
        os.utime(source, ns=(info.st_atime_ns, info.st_mtime_ns + 1_000_000_000))
    elif change == "symlink":
        outside = roots["other"] / "Note.md"
        outside.write_text("Before")
        source.unlink()
        source.symlink_to(outside)
    else:
        root.rename(root.with_name("old-team"))
        root.mkdir()
        source.write_text("Before")

    before = state.read_bytes()
    with pytest.raises((OSError, ValueError)):
        rotation.acknowledge("initial", openers, [page.page_id])
    assert state.read_bytes() == before
    assert rotation.receipt("initial") is None
    if change == "root":
        with pytest.raises(ValueError, match="replaced"):
            rotation.sample("team", openers["team"], "retry")
    else:
        (root / "Later.md").write_text("Still eligible")
        rotation = _rotation(state, openers)
        fresh = rotation.sample("team", openers["team"], "initial")
        assert fresh.page_id != page.page_id
        with pytest.raises(ValueError, match="exactly the pages"):
            rotation.acknowledge("initial", openers, [page.page_id])
        if change in {"rename", "remove", "ignore", "symlink"}:
            assert fresh.unresolved == 0
            assert {note.path for note in fresh.notes} == (
                {"Later.md", "Renamed.md"} if change == "rename" else {"Later.md"}
            )
        rotation.acknowledge("initial", openers, [fresh.page_id])


def test_partial_ack_does_not_advance_and_complete_ack_rotates(registered_brains):
    roots, openers, runtime = registered_brains
    for root in roots.values():
        for number in range(5):
            (root / f"{number}.md").write_text(str(number))
    state = runtime / "cursors.json"
    rotation = _rotation(state, openers)
    pages = {key: rotation.sample(key, opener, "initial") for key, opener in openers.items()}
    before = state.read_bytes()
    with pytest.raises(ValueError, match="exactly the pages"):
        rotation.acknowledge("initial", openers, [pages["team"].page_id])
    assert state.read_bytes() == before

    rotation = _rotation(state, openers)
    assert {key: rotation.sample(key, opener, "retry") for key, opener in openers.items()} == pages
    page_ids = [page.page_id for page in pages.values()]
    rotation.acknowledge("retry", openers, page_ids)
    rotation = _rotation(state, openers)
    assert rotation.receipt("retry") == page_ids
    rotation.acknowledge("retry", {}, list(reversed(page_ids)))
    for key, opener in openers.items():
        first_paths = {note.path for note in pages[key].notes}
        next_page = rotation.sample(key, opener, "next")
        assert len(next_page.notes) == 2
        assert first_paths.isdisjoint(note.path for note in next_page.notes)


def test_stale_registration_cannot_publish_sample(registered_brains):
    roots, openers, runtime = registered_brains
    (roots["team"] / "Note.md").write_text("Before")
    state = runtime / "cursors.json"
    config, workspace, *_ = openers["team"].args
    workspace.shared_brains[0] = replace(workspace.shared_brains[0], enabled=False)
    config.persist_workspace_registry()
    with pytest.raises(ConnectedWorkspaceChanged):
        _rotation(state, openers).sample("team", openers["team"], "first")
    assert not state.exists()


def test_ignore_change_during_read_prevents_sample_delivery(registered_brains, monkeypatch):
    roots, openers, runtime = registered_brains
    root = roots["team"]
    (root / "Note.md").write_text("Private content")
    state = runtime / "cursors.json"
    original = Directory.read

    def change_ignore(directory, name, expected, limit):
        data = original(directory, name, expected, limit)
        if name == "Note.md":
            (root / ".ciaoignore").write_text("Note.md\n")
        return data

    monkeypatch.setattr(Directory, "read", change_ignore)
    with pytest.raises(review.ReviewUnavailable, match="exclusion rules changed"):
        _rotation(state, openers).sample("team", openers["team"], "first")
    assert not state.exists()


def test_ack_rereads_after_entering_publication_guard(registered_brains):
    roots, openers, runtime = registered_brains
    source = roots["team"] / "Note.md"
    source.write_text("Original")
    state = runtime / "cursors.json"
    rotation = _rotation(state, openers)
    page = rotation.sample("team", openers["team"], "first")
    before = state.read_bytes()

    @contextmanager
    def publish_guard():
        source.write_text("Changed during publication")
        yield

    with pytest.raises(ValueError, match="sampled source changed"):
        rotation.acknowledge("first", openers, [page.page_id], publish_guard=publish_guard)
    assert state.read_bytes() == before


def test_nested_continuation_respects_entry_limit_across_restarts(registered_brains, monkeypatch):
    roots, openers, runtime = registered_brains
    expected = {"Parent.md", *(f"Folder/Notes/{index}.md" for index in range(8))}
    for name in sorted(expected):
        path = roots["team"] / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(name)
    monkeypatch.setattr(review, "MAX_ENTRIES_PER_BRAIN", 3)
    state = runtime / "cursors.json"
    seen = set()
    for attempt in range(10):
        rotation = _rotation(state, openers)
        run = str(attempt)
        page = rotation.sample("team", openers["team"], run)
        paths = {note.path for note in page.notes}
        assert paths.isdisjoint(seen)
        seen.update(paths)
        rotation.acknowledge(run, openers, [page.page_id])
        if not page.limited:
            break
    assert seen == expected


def test_valid_remount_invalidates_old_descriptor_revision_and_resumes(registered_brains):
    roots, openers, runtime = registered_brains
    for number in range(5):
        (roots["team"] / f"{number}.md").write_text(str(number))
    state = runtime / "cursors.json"
    rotation = _rotation(state, openers)
    first = rotation.sample("team", openers["team"], "before")
    rotation.acknowledge("before", openers, [first.page_id])
    pending = rotation.sample("team", openers["team"], "first")
    assert {note.path for note in first.notes}.isdisjoint(note.path for note in pending.notes)
    payload = json.loads(state.read_text())
    assert payload["links"]["team"]["pin"] == list(openers["team"].args[-1].directory_identity)
    # Preserve the registered filesystem pin and change only the previous
    # boot's descriptor device identifier.
    payload["links"]["team"]["identity"][0] += 1
    state.write_text(json.dumps(payload))
    rotation = _rotation(state, openers)
    with pytest.raises(ValueError, match="sampled root changed"):
        rotation.acknowledge("first", openers, [pending.page_id])
    fresh = rotation.sample("team", openers["team"], "retry")
    assert fresh.page_id != pending.page_id
    assert [note.path for note in fresh.notes] == [note.path for note in first.notes]
    rotation.acknowledge("retry", openers, [fresh.page_id])


def test_directory_only_ignore_prunes_fresh_and_resumed_branches(registered_brains, monkeypatch):
    roots, openers, runtime = registered_brains
    root = roots["team"]
    folder = root / "Private"
    folder.mkdir()
    for number in range(4):
        (folder / f"{number}.md").write_text("Pending private note")
    state = runtime / "cursors.json"
    rotation = _rotation(state, openers)
    first = rotation.sample("team", openers["team"], "first")
    rotation.acknowledge("first", openers, [first.page_id])
    assert json.loads(state.read_text())["links"]["team"]["stack"][-1]["path"] == "Private"
    (root / ".ciaoignore").write_text("Private/\n")
    original = Directory.child

    def child(directory, name, expected):
        assert name != "Private", "ignored directory reached Directory.child"
        return original(directory, name, expected)

    monkeypatch.setattr(Directory, "child", child)
    for current_state in (state, runtime / "fresh.json"):
        page = _rotation(current_state, openers).sample("team", openers["team"], "after-ignore")
        assert not page.notes
    with openers["team"]() as directory, pytest.raises(ValueError, match="excluded"):
        review.read_note(directory, "Private/0.md")


@pytest.mark.parametrize("separator", ["\r", "\r\n", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"])
def test_delivered_evidence_strips_controls_before_credential_redaction(registered_brains, separator):
    roots, openers, runtime = registered_brains
    secret = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH"
    (roots["team"] / "Note.md").write_text(
        f"Safe\x00 note \u202eheading\x1b{separator}{secret}{separator}"
        "api_\x00key: sk-live-abcdef0123456789\r\nBody\ttext\n"
    )
    pages = []
    _rotation(runtime / "cursors.json", openers).sample(
        "team", openers["team"], "first", deliver=pages.append,
    )
    assert pages[0].notes[0].text == "Safe note heading\n[redacted]\napi_key: [redacted]\nBody\ttext\n"


@pytest.mark.parametrize("parent", ["Workspace/Tasks", "workspace/tasks", "Workspace/Proposals"])
def test_direct_reread_checks_builtin_ancestor_exclusions_before_child(registered_brains, monkeypatch, parent):
    roots, openers, _ = registered_brains
    root = roots["team"]
    relative = f"{parent}/Internal/Note.md"
    for path in (root / relative, root / "Other/Tasks/Note.md"):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("An ordinary note")

    original = Directory.child
    opened = []

    def child(directory, name, expected):
        opened.append(name)
        return original(directory, name, expected)

    monkeypatch.setattr(Directory, "child", child)
    with openers["team"]() as directory:
        with pytest.raises(ValueError, match="excluded"):
            review.read_note(directory, relative)
        assert not opened
        assert review.read_note(directory, "Other/Tasks/Note.md").text == "An ordinary note"


@pytest.mark.parametrize("seam", ["publish", "deliver"])
def test_revocation_at_checkpoint_handoff_never_delivers(registered_brains, monkeypatch, seam):
    roots, openers, runtime = registered_brains
    (roots["team"] / "Note.md").write_text("Original")
    config, _, registration, _ = openers["team"].args
    state = runtime / "cursors.json"
    original = review.write_queue_atomically

    def revoke():
        # A compliant second writer cannot enter while the sampler owns the
        # registry. Model an out-of-protocol atomic editor to test verification.
        with pytest.raises(WorkspaceRegistryBusy):
            acquire_workspace_registry(config)
        replacement = registration.registry.with_suffix(".replacement")
        replacement.write_text("[]")
        replacement.replace(registration.registry)

    def publish(path, text, *, publish_guard):
        @contextmanager
        def at_replace():
            if seam == "publish":
                revoke()
            with publish_guard():
                yield

        original(path, text, publish_guard=at_replace)
        if seam == "deliver":
            revoke()

    monkeypatch.setattr(review, "write_queue_atomically", publish)
    delivered = []
    with pytest.raises(ConnectedWorkspaceChanged):
        _rotation(state, openers).sample("team", openers["team"], "first", deliver=delivered.append)
    assert not delivered
    assert state.exists() is (seam == "deliver")


def test_queue_scope_reuses_owner_through_nested_delivery_and_ack(registered_brains):
    roots, openers, runtime = registered_brains
    (roots["team"] / "Note.md").write_text("Original")
    config, _, registration, _ = openers["team"].args
    rotation = _rotation(runtime / "cursors.json", openers)
    captured = runtime / "synthetic-queue-receipt"
    with workspace_registry_claim(config) as owner, registry_owner_scope(owner):
        def deliver(page):
            with review.review_registry_guard(config, registration) as verify:
                assert active_registry_owner(runtime) is owner
                verify()
                captured.write_text(page.page_id)

        @contextmanager
        def publish_guard():
            assert active_registry_owner(runtime) is owner
            assert captured.read_text() == page.page_id
            yield

        page = rotation.sample("team", openers["team"], "first", deliver=deliver)
        rotation.acknowledge("first", openers, [page.page_id], publish_guard=publish_guard)
        assert rotation.receipt("first") == [page.page_id]


def test_revocation_at_ack_publication_preserves_checkpoint(registered_brains):
    roots, openers, runtime = registered_brains
    (roots["team"] / "Note.md").write_text("Original")
    _, _, registration, _ = openers["team"].args
    state = runtime / "cursors.json"
    rotation = _rotation(state, openers)
    page = rotation.sample("team", openers["team"], "first")
    before = state.read_bytes()

    @contextmanager
    def revoke():
        replacement = registration.registry.with_suffix(".replacement")
        replacement.write_text("[]")
        replacement.replace(registration.registry)
        yield

    with pytest.raises(ConnectedWorkspaceChanged):
        rotation.acknowledge("first", openers, [page.page_id], publish_guard=revoke)
    assert state.read_bytes() == before


def test_blocked_folder_open_releases_the_registry(registered_brains, monkeypatch):
    """An open behind an unanswered macOS prompt must not keep every other chat out of the registry."""
    roots, openers, runtime = registered_brains
    (roots["team"] / "Note.md").write_text("A note")
    config, _, _, _ = openers["team"].args
    rotation = _rotation(runtime / "care.json", openers)
    release = threading.Event()
    opened: list[int] = []
    attempts: list[tuple[str, ...]] = []
    real = folder_io.open_chain

    def open_chain(root, parts):
        if parts[-2] != "team":
            return real(root, parts)
        attempts.append(parts)
        assert release.wait(30)
        result = real(root, parts)
        opened.append(result[0])
        return result

    monkeypatch.setattr(folder_io, "open_chain", open_chain)
    monkeypatch.setattr(folder_io, "FOLDER_OPEN_TIMEOUT_S", 0.05)
    try:
        for _ in range(2):
            with pytest.raises(folder_io.FolderUnresponsive):
                rotation.sample("team", openers["team"], "run")
            with acquire_workspace_registry(config):
                pass
        assert len(attempts) == 1  # a stalled folder costs one thread
    finally:
        release.set()
    deadline = time.monotonic() + 10
    while folder_io._stalled and time.monotonic() < deadline:
        time.sleep(0.01)
    monkeypatch.setattr(folder_io, "FOLDER_OPEN_TIMEOUT_S", 10)
    assert rotation.sample("team", openers["team"], "run").notes


def test_a_folder_that_opens_too_late_is_closed():
    release, closed = threading.Event(), threading.Event()

    def call():
        assert release.wait(30)
        return 7

    late: list[int] = []

    def discard(value):
        late.append(value)
        closed.set()

    with pytest.raises(folder_io.FolderUnresponsive):
        folder_io.bounded("late", call, 0.01, discard=discard)
    release.set()
    assert closed.wait(10) and late == [7]
    assert folder_io.bounded("late", lambda: 8, 10, discard=discard) == 8
    assert late == [7]


def test_bounded_passes_on_the_folders_own_error():
    def call():
        raise TimeoutError("the volume timed out")

    with pytest.raises(TimeoutError, match="the volume timed out"):
        folder_io.bounded("error", call, 10)
    assert "error" not in folder_io._stalled


def _block_listing(monkeypatch, folder):
    """Hold every listing of ``folder`` until the returned event is set."""
    release = threading.Event()
    real = os.scandir

    def scandir(path="."):
        if path == str(folder):
            assert release.wait(30)
        return real(path)

    monkeypatch.setattr(os, "scandir", scandir)
    monkeypatch.setattr(folder_io, "FOLDER_OPEN_TIMEOUT_S", 0.3)
    return release


def test_linking_a_blocked_folder_is_refused_in_time(registered_brains, tmp_path, monkeypatch):
    _, openers, _ = registered_brains
    config, _, _, _ = openers["team"].args
    folder = tmp_path.resolve() / "new"
    folder.mkdir()
    release = _block_listing(monkeypatch, folder)
    try:
        with pytest.raises(ValueError, match="not accessible"):
            shared_brain.validate_folder_path(config, str(folder))
    finally:
        release.set()


@pytest.mark.asyncio
async def test_updating_a_blocked_checkout_keeps_the_event_loop_running(registered_brains, tmp_path, monkeypatch):
    _, openers, _ = registered_brains
    config, _, _, _ = openers["team"].args
    folder = tmp_path.resolve() / "checkout"
    (folder / ".git").mkdir(parents=True)
    release = _block_listing(monkeypatch, folder)
    try:
        update = asyncio.create_task(shared_brain._update_unlocked(config, folder, []))
        ticks = 0
        while not update.done():
            await asyncio.sleep(0.01)
            ticks += 1
        with pytest.raises(folder_io.FolderUnresponsive):
            await update
        assert ticks > 3
    finally:
        release.set()
