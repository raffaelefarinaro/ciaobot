"""Guided upgrade, using only disposable workspaces and untracked files."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
from pathlib import Path

import pytest

from ciao import legacy_layout, legacy_logs
from ciao.legacy_logs import migrate, validate


def _install(root: Path, count: int = 1) -> Path:
    runtime = root / ".runtime"
    runtime.mkdir()
    names = ["personal", "work"]
    for name in names:
        (root / name).mkdir()
    (runtime / "workspaces.json").write_text(json.dumps([{"name": n} for n in names]))
    store = {
        "projects": {f"p-{n}": {"workspace": n} for n in [*names, "gone"]},
        "chats": {
            **{f"chat-{i}": {"project_id": f"p-{names[i % 2]}"} for i in range(count)},
            "chat-gone": {"project_id": "p-gone"},
            "chat-orphan": {"project_id": "unknown"},
        },
    }
    (runtime / "web_projects.json").write_text(json.dumps(store))
    return runtime


def _write(path: Path, content: bytes = b"test") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    return path


def _receipt(runtime: Path) -> Path:
    return runtime / "migration/logs-split.json"


def _snapshot(root: Path) -> dict[Path, bytes | None]:
    return {p: p.read_bytes() if p.is_file() else None for p in root.rglob("*")}


def test_promoted_untracked_logs_and_unattributed_archives(tmp_path: Path) -> None:
    runtime = _install(tmp_path, 45)
    old = tmp_path / "memory-vault/Logs"
    expected = {}
    for i in range(45):
        rel = Path(f"Chats/chat-{i}/claude/session.md")
        data = bytes([i]) * 128
        _write(old / rel, data)
        workspace = "work" if i % 2 else "personal"
        expected[tmp_path / workspace / "Logs" / rel] = data
    for name in ("Chats/chat-gone/a", "Chats/chat-orphan/a", "Chats/chat-ghost/a",
                 "Chats/summary.md", "CLI/a", "Meetings/b", "Telegram/c"):
        _write(old / name)
        expected[tmp_path / "Logs" / name] = b"test"
    before = _snapshot(tmp_path)
    validate(tmp_path, runtime)
    assert _snapshot(tmp_path) == before
    with pytest.raises(ValueError, match="memory-vault"):
        migrate(tmp_path, runtime)
    assert _snapshot(tmp_path) == before
    old.rename(tmp_path / "Logs")
    migrate(tmp_path, runtime)
    assert {p: p.read_bytes() for p in tmp_path.rglob("Logs/**/*") if p.is_file()} == expected
    receipt = json.loads(_receipt(runtime).read_text())
    assert receipt["status"] == "migrated"
    assert receipt["moved"] == 45
    assert receipt["unresolved"] == 3
    after = _snapshot(tmp_path)
    migrate(tmp_path, runtime)
    assert _snapshot(tmp_path) == after


def test_resume_partial_merge_after_resolving_conflicts(tmp_path: Path) -> None:
    runtime = _install(tmp_path, 2)
    _write(_receipt(runtime), b'{"status":"partial"}')
    shared = tmp_path / "Logs/Chats"
    target = tmp_path / "personal/Logs/Chats/chat-0"
    _write(shared / "chat-0/provider/a")
    _write(shared / "chat-0/provider/b", b"remaining")
    _write(target / "provider/a")
    _write(target / "provider/c", b"already moved")
    conflict = _write(shared / "chat-1/provider/a", b"abcd")
    existing = _write(tmp_path / "work/Logs/Chats/chat-1/provider/a", b"dcba")
    before = _snapshot(tmp_path)
    for run in (validate, migrate):
        with pytest.raises(ValueError, match="conflicting"):
            run(tmp_path, runtime)
        assert _snapshot(tmp_path) == before
    existing.rename(existing.with_name("saved"))
    migrate(tmp_path, runtime)
    assert not (shared / "chat-0").exists()
    assert (target / "provider/a").read_bytes() == b"test"
    assert (target / "provider/b").read_bytes() == b"remaining"
    assert (target / "provider/c").read_bytes() == b"already moved"
    assert not conflict.exists()
    assert existing.read_bytes() == b"abcd"
    assert existing.with_name("saved").read_bytes() == b"dcba"
    receipt = json.loads(_receipt(runtime).read_text())
    assert receipt["merged"] == 2
    assert receipt["conflicts"] == []


def test_empty_archive_needs_no_registry(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    validate(tmp_path, runtime)
    assert not _receipt(runtime).exists()
    migrate(tmp_path, runtime)
    assert json.loads(_receipt(runtime).read_text())["moved"] == 0


@pytest.mark.parametrize("metadata", ["mode", "resource", "acl", "xattr"])
def test_equal_data_with_different_metadata_preserves_both_files(tmp_path: Path, metadata: str) -> None:
    runtime = _install(tmp_path)
    source = _write(tmp_path / "Logs/Chats/chat-0/provider/session.md")
    target = _write(tmp_path / "personal/Logs/Chats/chat-0/provider/session.md")
    if metadata == "mode":
        source.chmod(0o600)
        target.chmod(0o640)
    elif metadata == "xattr" and sys.platform == "linux":
        os.setxattr(source, "user.test", b"original")
    elif sys.platform != "darwin":
        pytest.skip("macOS native metadata")
    elif metadata == "resource":
        (source / "..namedfork/rsrc").write_bytes(b"original")
        (target / "..namedfork/rsrc").write_bytes(b"modified")
    elif metadata == "acl":
        subprocess.run(["/bin/chmod", "+a", "everyone deny writeattr", source], check=True)
    else:
        subprocess.run(["/usr/bin/xattr", "-w", "com.example.test", "original", source], check=True)
        subprocess.run(["/usr/bin/xattr", "-w", "com.example.test", "modified", target], check=True)

    before = _snapshot(tmp_path)
    identities = [p.stat() for p in (source, target)]
    for run in (validate, migrate):
        with pytest.raises(ValueError, match="conflicting"):
            run(tmp_path, runtime)
        assert _snapshot(tmp_path) == before
        for path, info in zip((source, target), identities, strict=True):
            assert os.path.samestat(path.stat(), info)
            assert path.stat().st_ctime_ns == info.st_ctime_ns
        assert not _receipt(runtime).exists()


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS native metadata")
def test_identical_native_metadata_allows_deduplication(tmp_path: Path) -> None:
    runtime = _install(tmp_path)
    source = _write(tmp_path / "Logs/Chats/chat-0/a")
    target = _write(tmp_path / "personal/Logs/Chats/chat-0/a")
    for path in (source, target):
        (path / "..namedfork/rsrc").write_bytes(b"fork")
        subprocess.run(["/usr/bin/xattr", "-w", "com.example.test", "same", path], check=True)
        subprocess.run(["/bin/chmod", "+a", "everyone deny writeattr", path], check=True)
    validate(tmp_path, runtime)
    migrate(tmp_path, runtime)
    assert not source.exists()
    assert target.read_bytes() == b"test"
    assert (target / "..namedfork/rsrc").read_bytes() == b"fork"
    assert subprocess.check_output(["/usr/bin/xattr", "-p", "com.example.test", target]).strip() == b"same"
    assert b"deny writeattr" in subprocess.check_output(["/bin/ls", "-led", target])
    assert json.loads(_receipt(runtime).read_text())["merged"] == 1


@pytest.mark.parametrize("metadata", ["mode", "acl", "flags", "xattr"])
def test_directory_metadata_conflict_blocks_all_moves(tmp_path: Path, metadata: str) -> None:
    runtime = _install(tmp_path, 2)
    _write(tmp_path / "Logs/Chats/chat-0/earlier")
    shared = tmp_path / "Logs/Chats/chat-1"
    target = tmp_path / "work/Logs/Chats/chat-1"
    _write(shared / "provider/new.md")
    _write(target / "provider/existing.md")
    folder = shared / "provider"
    if metadata == "mode":
        shared.chmod(0o700)
        target.chmod(0o750)
    elif metadata == "xattr" and sys.platform == "linux":
        os.setxattr(folder, "user.test", b"original")
    elif sys.platform != "darwin":
        pytest.skip("macOS native metadata")
    elif metadata == "acl":
        subprocess.run(["/bin/chmod", "+a", "everyone deny writeattr", folder], check=True)
    elif metadata == "flags":
        os.chflags(folder, folder.stat().st_flags | stat.UF_HIDDEN)
    else:
        subprocess.run(["/usr/bin/xattr", "-w", "com.example.test", "original", folder], check=True)

    before = _snapshot(tmp_path)
    for run in (validate, migrate):
        with pytest.raises(ValueError, match="conflicting"):
            run(tmp_path, runtime)
        assert _snapshot(tmp_path) == before
        assert not _receipt(runtime).exists()


def test_merge_renames_new_subtree_with_directory_metadata(tmp_path: Path) -> None:
    runtime = _install(tmp_path)
    shared = tmp_path / "Logs/Chats/chat-0"
    target = tmp_path / "personal/Logs/Chats/chat-0"
    folder = shared / "provider/new"
    empty = folder / "empty"
    empty.mkdir(parents=True)
    _write(folder / "session.md")
    _write(target / "provider/old.md")
    folder.chmod(0o750)
    empty.chmod(0o710)
    if sys.platform == "darwin":
        for path in (shared / "provider", target / "provider", folder, empty):
            subprocess.run(["/usr/bin/xattr", "-w", "com.example.test", "keep", path], check=True)
            subprocess.run(["/bin/chmod", "+a", "everyone deny writeattr", path], check=True)
            os.chflags(path, path.stat().st_flags | stat.UF_HIDDEN)
    before = {path.relative_to(shared): path.stat() for path in (folder, empty)}
    validate(tmp_path, runtime)
    migrate(tmp_path, runtime)
    assert not shared.exists()
    assert (target / "provider/new/session.md").read_bytes() == b"test"
    assert (target / "provider/old.md").read_bytes() == b"test"
    for rel, info in before.items():
        after = (target / rel).stat()
        assert os.path.samestat(info, after)
        assert info.st_mode == after.st_mode
    if sys.platform == "darwin":
        for rel in (Path("provider"), *before):
            destination = target / rel
            assert destination.stat().st_flags & stat.UF_HIDDEN
            assert b"deny writeattr" in subprocess.check_output(["/bin/ls", "-led", destination])
            assert subprocess.check_output(
                ["/usr/bin/xattr", "-p", "com.example.test", destination]
            ).strip() == b"keep"
    assert json.loads(_receipt(runtime).read_text())["merged"] == 1


@pytest.mark.parametrize("change", ["source", "destination"])
def test_directory_metadata_change_during_merge_blocks_receipt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str,
) -> None:
    runtime = _install(tmp_path)
    shared = tmp_path / "Logs/Chats/chat-0"
    target = tmp_path / "personal/Logs/Chats/chat-0"
    (shared / "new").mkdir(parents=True)
    target.mkdir(parents=True)
    rename = os.rename

    def change_after_move(name: str, dest: str, **kwargs: int) -> None:
        rename(name, dest, **kwargs)
        path = shared if change == "source" else target / "new"
        path.chmod(stat.S_IMODE(path.stat().st_mode) ^ 0o010)

    monkeypatch.setattr(os, "rename", change_after_move)
    with pytest.raises(ValueError, match="verification"):
        migrate(tmp_path, runtime)
    assert not _receipt(runtime).exists()
    if change == "source":
        assert shared.is_dir()


def test_pre_registry_validation_matches_layout_inference(tmp_path: Path) -> None:
    runtime = _install(tmp_path)
    (runtime / "workspaces.json").unlink()
    (tmp_path / "personal").rmdir()
    (tmp_path / "work").rmdir()
    _write(tmp_path / "memory-vault/personal/MEMORY.md")
    _write(tmp_path / "memory-vault/Logs/Chats/chat-0/a")
    before = _snapshot(tmp_path)
    legacy_layout.validate(tmp_path, runtime)
    validate(tmp_path, runtime)
    assert _snapshot(tmp_path) == before
    legacy_layout.migrate(tmp_path, runtime)
    migrate(tmp_path, runtime)
    assert (tmp_path / "personal/Logs/Chats/chat-0/a").read_bytes() == b"test"


@pytest.mark.parametrize("bad", [
    None, b"invalid private data", b"{}", b'{"chats":[],"projects":{}}',
    b'{"chats":{"chat-0":{},"chat-0":{}},"projects":{}}',
])
def test_unusable_registry_never_marks_split_done(tmp_path: Path, bad: bytes | None) -> None:
    runtime = _install(tmp_path)
    store = runtime / "web_projects.json"
    store.unlink()
    if bad is not None:
        store.write_bytes(bad)
    _write(tmp_path / "Logs/Chats/chat-0/a")
    before = _snapshot(tmp_path)
    for run in (validate, migrate):
        with pytest.raises(ValueError, match="web_projects.json") as exc:
            run(tmp_path, runtime)
        assert "private data" not in str(exc.value)
        assert _snapshot(tmp_path) == before


def test_journal_blocks_before_first_move(tmp_path: Path) -> None:
    runtime = _install(tmp_path, 2)
    _write(tmp_path / "Logs/Chats/chat-0/a")
    _write(tmp_path / "Logs/Chats/chat-1/a")
    journal = _write(runtime / "transcripts/chat-1/journal/turn.jsonl")
    before = _snapshot(tmp_path)
    for run in (validate, migrate):
        with pytest.raises(ValueError, match="pending"):
            run(tmp_path, runtime)
        assert _snapshot(tmp_path) == before
    journal.unlink()
    migrate(tmp_path, runtime)
    assert json.loads(_receipt(runtime).read_text())["moved"] == 2


@pytest.mark.parametrize("name", ["../escape", "/absolute", ".runtime", "Logs", "a/b"])
def test_unsafe_workspace(tmp_path: Path, name: str) -> None:
    runtime = _install(tmp_path)
    (runtime / "workspaces.json").write_text(json.dumps([{"name": name}]))
    _write(tmp_path / "Logs/Chats/chat-0/a")
    with pytest.raises(ValueError, match="workspace names"):
        migrate(tmp_path, runtime)
    assert not _receipt(runtime).exists()


@pytest.mark.parametrize("link", [
    "Logs/Chats/chat-0/provider/link", "personal/Logs", "personal/Logs/Chats/chat-0/provider",
    ".runtime/transcripts", ".runtime/migration", ".runtime/migration/logs-split.json",
    "memory-vault", "Logs/CLI/link",
])
def test_reject_links_before_any_move(tmp_path: Path, link: str) -> None:
    root = tmp_path / "root"
    root.mkdir()
    runtime = _install(root)
    outside = tmp_path / "outside"
    _write(outside / "secret")
    source = _write(root / "Logs/Chats/chat-0/provider/a")
    path = root / link
    path.parent.mkdir(parents=True, exist_ok=True)
    path.symlink_to(outside, target_is_directory=True)
    for run in (validate, migrate):
        with pytest.raises(ValueError, match="symbolic"):
            run(root, runtime)
        assert source.read_bytes() == b"test"
        assert _snapshot(outside) == {outside / "secret": b"test"}


def test_interruption_retries_without_overwrite(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    runtime = _install(tmp_path, 2)
    _write(tmp_path / "Logs/Chats/chat-0/a", b"first")
    _write(tmp_path / "Logs/Chats/chat-1/a", b"second")
    rename = os.rename

    def interrupt(path: str, target: str, **kwargs: int) -> None:
        if path == "chat-1":
            raise OSError("private data")
        rename(path, target, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(os, "rename", interrupt)
        with pytest.raises(ValueError, match="permissions") as exc:
            migrate(tmp_path, runtime)
        assert "private data" not in str(exc.value)
    assert not _receipt(runtime).exists()
    migrate(tmp_path, runtime)
    assert (tmp_path / "personal/Logs/Chats/chat-0/a").read_bytes() == b"first"
    assert (tmp_path / "work/Logs/Chats/chat-1/a").read_bytes() == b"second"
    assert json.loads(_receipt(runtime).read_text())["status"] == "migrated"


def test_same_size_corruption_prevents_receipt(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    runtime = _install(tmp_path)
    _write(tmp_path / "Logs/Chats/chat-0/a", b"good")
    rename = os.rename

    def corrupt(path: str, target: str, **kwargs: int) -> None:
        rename(path, target, **kwargs)
        (tmp_path / "personal/Logs/Chats" / target / "a").write_bytes(b"oops")

    monkeypatch.setattr(os, "rename", corrupt)
    with pytest.raises(ValueError, match="verification"):
        migrate(tmp_path, runtime)
    assert not _receipt(runtime).exists()


def test_completed_receipt_does_not_hide_newly_promoted_logs(tmp_path: Path) -> None:
    runtime = _install(tmp_path)
    _write(_receipt(runtime), b'{"status":"migrated","moved":42}')
    vault = tmp_path / "memory-vault"
    _write(vault / "Logs/Chats/chat-0/transcript.md")
    before = _snapshot(tmp_path)
    validate(tmp_path, runtime)
    assert _snapshot(tmp_path) == before
    with pytest.raises(ValueError, match="memory-vault"):
        migrate(tmp_path, runtime)
    (vault / "Logs").rename(tmp_path / "Logs")
    migrate(tmp_path, runtime)
    assert (tmp_path / "personal/Logs/Chats/chat-0/transcript.md").read_bytes() == b"test"
    assert json.loads(_receipt(runtime).read_text())["moved"] == 1


def test_previous_success_does_not_mask_conflict(tmp_path: Path) -> None:
    runtime = _install(tmp_path)
    _write(_receipt(runtime), b'{"status":"migrated","conflicts":["chat-0"]}')
    _write(tmp_path / "Logs/Chats/chat-0/transcript.md", b"shared")
    _write(tmp_path / "personal/Logs/Chats/chat-0/transcript.md", b"hidden")
    before = _snapshot(tmp_path)
    for run in (validate, migrate):
        with pytest.raises(ValueError, match="conflicting"):
            run(tmp_path, runtime)
        assert _snapshot(tmp_path) == before


def test_preflight_hashes_only_overlaps(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    runtime = _install(tmp_path)
    _write(tmp_path / "Logs/Chats/chat-0/transcript.md")
    _write(tmp_path / "Logs/Chats/chat-unknown/other")
    _write(tmp_path / "Logs/CLI/large")
    _write(tmp_path / "Logs/Chats/chat-0/duplicate")
    _write(tmp_path / "personal/Logs/Chats/chat-0/duplicate")
    calls: list[str] = []
    digest = legacy_logs._digest

    def record(parent: int, name: str, info: os.stat_result) -> bytes:
        calls.append(name)
        return digest(parent, name, info)

    monkeypatch.setattr(legacy_logs, "_digest", record)
    validate(tmp_path, runtime)
    assert calls == ["duplicate", "duplicate"]


@pytest.mark.parametrize("side", ["source", "target"])
def test_parent_swap_at_rename_never_redirects_move(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, side: str,
) -> None:
    root = tmp_path / "root"
    root.mkdir()
    runtime = _install(root)
    shared = root / "Logs/Chats"
    target = root / "personal/Logs/Chats"
    _write(shared / "chat-0/a")
    outside = tmp_path / "outside"
    outside.mkdir()
    if side == "source":
        _write(outside / "chat-0/a", b"private")
    before = _snapshot(outside)
    rename = os.rename

    def swap(name: str, dest: str, *, src_dir_fd: int, dst_dir_fd: int) -> None:
        folder = shared if side == "source" else target
        rename(folder, tmp_path / "held")
        folder.symlink_to(outside, target_is_directory=True)
        rename(name, dest, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)

    monkeypatch.setattr(os, "rename", swap)
    with pytest.raises(ValueError):
        migrate(root, runtime)
    assert _snapshot(outside) == before
    assert not _receipt(runtime).exists()


@pytest.mark.parametrize("change", ["rewrite", "replace", "link"])
def test_dedup_rechecks_source_after_destination_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str,
) -> None:
    runtime = _install(tmp_path)
    source = _write(tmp_path / "Logs/Chats/chat-0/a")
    target = _write(tmp_path / "personal/Logs/Chats/chat-0/a")
    outside = _write(tmp_path / "untouched", b"safe")
    digest = legacy_logs._digest
    reads = 0

    def change_after_read(parent: int, name: str, info: os.stat_result) -> bytes:
        nonlocal reads
        result = digest(parent, name, info)
        if os.path.samestat(info, target.stat()):
            reads += 1
            if reads == 2:
                if change == "rewrite":
                    source.write_bytes(b"edit")
                elif change == "replace":
                    _write(tmp_path / "other").replace(source)
                else:
                    source.unlink()
                    source.symlink_to(outside)
        return result

    monkeypatch.setattr(legacy_logs, "_digest", change_after_read)
    with pytest.raises(ValueError):
        migrate(tmp_path, runtime)
    assert reads == 2 and source.exists()
    assert outside.read_bytes() == b"safe"
    assert target.read_bytes() == b"test"
    assert not _receipt(runtime).exists()


def test_parent_swap_at_dedup_unlink_never_deletes_outside_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = _install(tmp_path)
    folder = tmp_path / "Logs/Chats/chat-0"
    _write(folder / "a")
    _write(tmp_path / "personal/Logs/Chats/chat-0/a")
    outside = _write(tmp_path / "outside/a", b"safe")
    unlink = os.unlink

    def swap(name: str, *, dir_fd: int) -> None:
        folder.rename(tmp_path / "held")
        folder.symlink_to(outside.parent, target_is_directory=True)
        unlink(name, dir_fd=dir_fd)

    monkeypatch.setattr(os, "unlink", swap)
    with pytest.raises(ValueError):
        migrate(tmp_path, runtime)
    assert outside.read_bytes() == b"safe"
    assert not _receipt(runtime).exists()


def test_receipt_parent_swap_never_writes_outside(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    runtime = _install(tmp_path)
    outside = _write(tmp_path / "outside/logs-split.json", b"safe")
    replace = os.replace

    def swap(name: str, dest: str, *, src_dir_fd: int, dst_dir_fd: int) -> None:
        folder = _receipt(runtime).parent
        folder.rename(tmp_path / "held")
        folder.symlink_to(outside.parent, target_is_directory=True)
        replace(name, dest, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)

    monkeypatch.setattr(os, "replace", swap)
    with pytest.raises(ValueError):
        migrate(tmp_path, runtime)
    assert outside.read_bytes() == b"safe"
