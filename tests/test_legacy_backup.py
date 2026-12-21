"""Disposable offline workspaces only. No engine, git, launchd or live state."""

import errno
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from ciao import legacy_backup as backup

pytestmark = pytest.mark.skipif(os.name != "posix", reason="Mac takeover")


@pytest.fixture
def workspace(tmp_path: Path) -> tuple[Path, Path]:
    root = tmp_path / "workspace"
    entry = tmp_path / "engine/takeover/id"
    entry.mkdir(mode=0o700, parents=True)
    for name, data in {
        ".env": b"TOKEN=fixture\n",
        ".git/config": b"[core]\n",
        ".gitignore": b".env\n.runtime/\n",
        ".runtime/workspaces.json": b"[]",
        ".runtime/transcripts/chat-a/provider.json": b"live",
        "Logs/Chats/chat-a/old.md": b"archived",
        "untracked": b"\0\xff",
        "CLAUDE.md": b"guide",
        "skills/mine/SKILL.md": b"skill",
    }.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    (root / ".env").chmod(0o600)
    (root / "AGENTS.md").symlink_to("CLAUDE.md")
    (root / ".claude/skills").mkdir(parents=True)
    (root / ".claude/skills/mine").symlink_to(root / "skills/mine")
    (root / "empty").mkdir(mode=0o700)
    return root, entry


def test_read_only_plan_and_early_rollback(workspace):
    root, entry = workspace
    entry.rmdir()
    backup.validate(root, entry)
    backup.restore(root, entry)
    assert not entry.exists()
    with pytest.raises(ValueError):
        backup.verify(root, entry)


def test_resume_and_rollback_preserve_every_tree(workspace):
    root, entry = workspace
    backup.prepare(root, entry)
    backup.prepare(root, entry)
    checkpoint = entry / "workspace-backup"
    assert checkpoint.stat().st_mode & 0o777 == 0o700
    original = checkpoint / "original"
    assert not (original / ".env").samefile(root / ".env")
    assert (original / ".git/config").read_bytes() == b"[core]\n"
    assert (original / "empty").is_dir()
    (root / ".git/config").unlink()
    (root / "untracked").write_bytes(b"extra")
    backup.prepare(root, entry)
    assert (root / ".git/config").is_file()
    assert (root / "untracked").read_bytes() == b"\0\xff"
    (root / ".env").unlink()
    (root / "other").write_text("new")
    backup.restore(root, entry)
    backup.restore(root, entry)
    failed = list(root.parent.glob(".ciaobot-rollback-*/failed"))
    assert len(failed) == 2
    assert all(p.parent.stat().st_mode & 0o777 == 0o700 for p in failed)
    assert any((p / "other").is_file() for p in failed)
    assert any((p / "untracked").read_bytes() == b"extra" for p in failed)
    assert (root / ".env").read_bytes() == b"TOKEN=fixture\n"
    assert (root / ".env").stat().st_mode & 0o777 == 0o600
    assert (root / "AGENTS.md").readlink() == Path("CLAUDE.md")
    assert (root / ".claude/skills/mine").readlink() == root / "skills/mine"
    backup.verify(root, entry)


@pytest.mark.parametrize("name", [".env", ".git/config", "untracked", "personal/Logs/Chats/chat-a/old.md",
                                  ".runtime/transcripts/chat-a/provider.json"])
def test_verify_relocated_archive_and_reject_corruption(workspace, name):
    root, entry = workspace
    backup.prepare(root, entry)
    (root / "personal").mkdir()
    (root / "Logs").rename(root / "personal/Logs")
    retired = root / ".runtime/migration/reroot-regenerated"
    retired.mkdir(parents=True)
    (root / "AGENTS.md").rename(retired / "AGENTS.md")
    backup.verify(root, entry)
    (root / name).write_bytes(b"changed")
    with pytest.raises(ValueError):
        backup.verify(root, entry)


@pytest.mark.parametrize("name", [".env", ".runtime", "untracked", "empty"])
def test_symlink_refused_without_touching_target(workspace, name):
    root, entry = workspace
    victim = root / name
    outside = root.parent / "outside"
    victim.rename(outside)
    victim.symlink_to(outside)
    with pytest.raises(ValueError):
        backup.validate(root, entry)
    with pytest.raises(ValueError):
        backup.prepare(root, entry)
    assert outside.exists()
    assert not (entry / "workspace-backup").exists()


def test_refuse_unsafe_roots_and_special_files(workspace):
    root, entry = workspace
    alias = root.parent / "alias"
    alias.symlink_to(root)
    for path, state in [(alias, entry), (root, alias / "child"), (root, root / "nested"),
                        (root.parent / "x/../workspace", entry), (Path("."), entry)]:
        with pytest.raises(ValueError):
            backup.validate(path, state)
    entry.chmod(0o755)
    with pytest.raises(ValueError):
        backup.prepare(root, entry)
    entry.chmod(0o700)
    os.mkfifo(root / "pipe")
    with pytest.raises(ValueError):
        backup.validate(root, entry)
    (root / "pipe").unlink()
    os.link(root / ".env", root / "alias")
    with pytest.raises(ValueError):
        backup.validate(root, entry)


@pytest.mark.parametrize("item", ["workspace-backup", "workspace-backup/seal.json",
                                  "workspace-backup/original/.env", "workspace-seal.json"])
def test_tampered_or_missing_backup_never_replaced(workspace, item):
    root, entry = workspace
    backup.prepare(root, entry)
    (root / "other").write_text("after")
    path = entry / item
    if path.is_dir():
        path.rename(entry / "lost")
    else:
        path.write_bytes(b"{}")
    for operation in (backup.restore, backup.prepare, backup.verify):
        with pytest.raises((OSError, ValueError)):
            operation(root, entry)
        assert (root / "other").read_text() == "after"


def test_backup_bound_to_root_and_journal(workspace):
    root, entry = workspace
    backup.prepare(root, entry)
    other = root.parent / "other"
    root.rename(other)
    with pytest.raises(ValueError):
        backup.restore(other, entry)
    root = other.rename(root)
    moved = entry.rename(entry.with_name("different"))
    with pytest.raises(ValueError):
        backup.restore(root, moved)


@pytest.mark.parametrize("boundary", ["workspace-backup", "failed", "workspace"])
def test_interruption_after_rename(workspace, monkeypatch, boundary):
    root, entry = workspace
    rename = Path.rename

    def interrupted(source, target):
        result = rename(source, target)
        if target.name == boundary:
            raise InterruptedError
        return result

    with monkeypatch.context() as patch:
        patch.setattr(Path, "rename", interrupted)
        with pytest.raises(InterruptedError):
            backup.prepare(root, entry)
            (root / ".env").write_text("failed")
            backup.restore(root, entry)
    backup.prepare(root, entry)
    backup.verify(root, entry)
    assert (root / ".env").read_bytes() == b"TOKEN=fixture\n"
    if boundary != "workspace-backup":
        failed = list(root.parent.glob(".ciaobot-rollback-*/failed/.env"))
        assert [path.read_text() for path in failed] == ["failed"]


def test_incomplete_copy_not_published(workspace, monkeypatch):
    root, entry = workspace
    with monkeypatch.context() as patch:
        def no_space(fd):
            raise OSError("disk full")

        patch.setattr(os, "fsync", no_space)
        with pytest.raises(OSError):
            backup.prepare(root, entry)
    assert not (entry / "workspace-backup").exists()
    backup.restore(root, entry)
    backup.prepare(root, entry)
    backup.verify(root, entry)


def test_corrupt_copy_not_published(workspace, monkeypatch):
    root, entry = workspace
    walk = backup._walk

    def corrupt(*args, copy=None, **kwargs):
        tree = walk(*args, copy=copy, **kwargs)
        if copy:
            (copy / ".env").write_text("bad copy")
        return tree

    monkeypatch.setattr(backup, "_walk", corrupt)
    with pytest.raises(ValueError, match="verification"):
        backup.prepare(root, entry)
    assert not (entry / "workspace-backup").exists()
    assert (root / ".env").read_bytes() == b"TOKEN=fixture\n"


def test_cannot_swap_transcripts_between_chats(workspace):
    root, entry = workspace
    a = root / "Logs/Chats/chat-a/old.md"
    b = root / "Logs/Chats/chat-b/old.md"
    b.parent.mkdir()
    b.write_bytes(b"other archive")
    backup.prepare(root, entry)
    a.write_bytes(b"other archive")
    b.write_bytes(b"archived")
    with pytest.raises(ValueError, match="transcripts"):
        backup.verify(root, entry)


def test_foreign_owner_refused(workspace, monkeypatch):
    root, entry = workspace
    uid = os.geteuid()
    monkeypatch.setattr(os, "geteuid", lambda: uid + 1)
    with pytest.raises(ValueError):
        backup.validate(root, entry)


def test_linked_backup_cannot_redirect_restore(workspace):
    root, entry = workspace
    backup.prepare(root, entry)
    original = entry / "workspace-backup/original"
    private = original.rename(entry / "moved")
    original.symlink_to(private)
    (root / "untracked").write_bytes(b"changed")
    with pytest.raises((ValueError, OSError)):
        backup.restore(root, entry)
    assert (root / "untracked").read_bytes() == b"changed"


def test_real_offline_layout_and_logs_can_be_rolled_back(workspace):
    from ciao import legacy_upgrade

    root, entry = workspace
    runtime = root / ".runtime"
    (runtime / "workspaces.json").write_text('[{"name":"personal","vault_root":"personal"}]')
    registry = runtime / "web_projects.json"
    before = {
        "projects": {"p": {"workspace": "personal"}},
        "chats": {
            "chat-a": {"project_id": "p", "session_id": "one", "extra": [True]},
            "chat-b": {"session_id": "two", "handover_messages": ["old"], "context_digest": "abc"},
            "chat-c": {"session_id": "three", "archived": True},
            "chat-d": {"session_id": "four", "handover_context_pending": True},
        },
    }
    registry.write_text(json.dumps(before))
    (runtime / "migration").mkdir()
    receipt = runtime / "migration/workspace-rooting.json"
    receipt.write_text('{"status":"refused"}')
    vault = root / "memory-vault/personal"
    vault.mkdir(parents=True)
    (vault / "note.md").write_text("vault")
    (root / "Logs").rename(root / "memory-vault/Logs")
    with backup.exclusive(root):
        backup.prepare(root, entry)
        legacy_upgrade.migrate(root, runtime, entry)
    assert (root / "personal/memory-vault/note.md").read_text() == "vault"
    assert (root / "personal/Logs/Chats/chat-a/old.md").read_bytes() == b"archived"
    migrated = registry.read_bytes()
    chats = json.loads(migrated)["chats"]
    assert chats["chat-a"]["handover_context_pending"] is True
    assert chats["chat-b"]["context_digest"] == chats["chat-b"]["context_session_id"] == ""
    for cid in ("chat-c", "chat-d"):
        assert chats[cid] == before["chats"][cid]
    for key in ("chat-a", "chat-c", "chat-d"):
        changed = json.loads(migrated)
        if key == "chat-a":
            changed["chats"][key]["session_id"] = "replaced"
        elif key == "chat-c":
            changed["chats"][key]["handover_context_pending"] = True
        else:
            del changed["chats"][key]
        registry.write_text(json.dumps(changed, indent=2) + "\n")
        with pytest.raises(ValueError, match="Chat registry"):
            backup.verify(root, entry)
    backup.restore(root, entry)
    assert json.loads(registry.read_bytes()) == before
    assert receipt.read_text() == '{"status":"refused"}'
    assert (vault / "note.md").read_text() == "vault"
    assert (root / "memory-vault/Logs/Chats/chat-a/old.md").read_bytes() == b"archived"


@pytest.mark.parametrize("missing", ["both", "workspace-seal.json", "workspace-backup"])
def test_required_restore_needs_both_artifacts(workspace, missing):
    root, entry = workspace
    if missing != "both":
        backup.prepare(root, entry)
        (entry / missing).rename(entry / "lost")
    with pytest.raises(ValueError):
        backup.restore(root, entry, required=True)
    assert not list(root.parent.glob(".ciaobot-rollback-*"))


def _assert_locked(path):
    from ciao.os_support.locks import lock_exclusive

    with path.open("rb") as stream, pytest.raises(BlockingIOError):
        lock_exclusive(stream.fileno(), blocking=False)


@pytest.mark.parametrize("existing", [False, True])
def test_locks_cover_both_renames_and_verification(workspace, monkeypatch, existing):
    root, entry = workspace
    lock = Path(".runtime/server.lock")
    if existing:
        (root / lock).write_bytes(b"original lock contents")
    with backup.exclusive(root):
        _assert_locked(root / lock)
        backup.prepare(root, entry)
        backup.verify(root, entry)
        assert (entry / "workspace-backup/original" / lock).exists() == existing
    assert (root / lock).exists() == existing
    (root / "untracked").write_text("failed")
    if existing:
        (root / lock).write_bytes(b"other lock contents")
    rename = Path.rename

    def checked_rename(src, target):
        if src.name == "ready":
            _assert_locked(src / lock)
            _assert_locked(src.parent / "failed" / lock)
        return rename(src, target)

    monkeypatch.setattr(Path, "rename", checked_rename)
    with backup.exclusive(root):
        backup.restore(root, entry, required=True)
        failed, = root.parent.glob(".ciaobot-rollback-*/failed")
        _assert_locked(root / lock)
        _assert_locked(failed / lock)
        backup.verify(root, entry)
    assert (root / lock).exists() == (failed / lock).exists() == existing
    if existing:
        assert (root / lock).read_bytes() == b"original lock contents"
        assert (failed / lock).read_bytes() == b"other lock contents"


def test_missing_root_recovery_locks_installed_tree(workspace):
    root, entry = workspace
    backup.prepare(root, entry)
    root.rename(root.parent / "parked")
    with backup.exclusive(root):
        assert not root.exists()
        backup.restore(root, entry, required=True)
        _assert_locked(root / ".runtime/server.lock")
    assert not (root / ".runtime/server.lock").exists()


def test_busy_or_unsafe_lock_refuses(workspace):
    root, _ = workspace
    lock = root / ".runtime/server.lock"
    lock.write_bytes(b"preserve")
    with backup.exclusive(root), pytest.raises(BlockingIOError), backup.exclusive(root):
        pytest.fail("double lock")
    assert lock.read_bytes() == b"preserve"
    lock.unlink()
    lock.symlink_to(root / ".env")
    with pytest.raises(OSError), backup.exclusive(root):
        pytest.fail("linked lock")


def test_no_runtime_and_shared_skills_mirror(workspace):
    root, entry = workspace
    (root / ".runtime").rename(root / "old-runtime")
    target = root / "skills-src/mine"
    target.mkdir(parents=True)
    mirror = root / "personal/.claude/skills/mine"
    mirror.parent.mkdir(parents=True)
    mirror.symlink_to("../../../skills-src/mine")
    with backup.exclusive(root):
        backup.prepare(root, entry)
        mirror.unlink()
        backup.restore(root, entry, required=True)
    assert mirror.samefile(target)
    assert not (root / ".runtime").exists()


def test_group_writable_file_is_not_a_safe_checkpoint(workspace):
    root, entry = workspace
    (root / "untracked").chmod(0o660)
    with pytest.raises(ValueError):
        backup.prepare(root, entry)
    assert not list(entry.iterdir())


@pytest.mark.parametrize("on_checkpoint_volume", [True, False])
def test_capacity_on_separate_volumes(workspace, monkeypatch, on_checkpoint_volume):
    root, entry = workspace
    usage = shutil.disk_usage(root)
    original = Path.stat

    def separate_volume(path, **kwargs):
        info = original(path, **kwargs)
        if path != entry:
            return info
        raw = list(info)
        raw[2] = info.st_dev + 1
        return os.stat_result(raw)

    low = entry if on_checkpoint_volume else root.parent
    monkeypatch.setattr(Path, "stat", separate_volume)
    monkeypatch.setattr(shutil, "disk_usage", lambda path: usage._replace(free=0) if path == low else usage)
    with pytest.raises(OSError) as caught:
        backup.prepare(root, entry)
    assert caught.value.errno == errno.ENOSPC
    assert not list(entry.iterdir())


def test_capacity_before_copy_or_rollback(workspace, monkeypatch):
    root, entry = workspace
    low = shutil.disk_usage(root)._replace(free=5 * 1024 * 1024)
    with monkeypatch.context() as patch:
        patch.setattr(shutil, "disk_usage", lambda _: low)
        for operation in (backup.validate, backup.prepare):
            with pytest.raises(OSError) as caught:
                operation(root, entry)
            assert caught.value.errno == errno.ENOSPC
    assert not list(entry.iterdir())
    backup.prepare(root, entry)
    (root / "untracked").write_text("failed")
    monkeypatch.setattr(shutil, "disk_usage", lambda _: low._replace(free=0))
    with pytest.raises(OSError) as caught:
        backup.restore(root, entry)
    assert caught.value.errno == errno.ENOSPC
    assert (root / "untracked").read_text() == "failed"
    assert not list(root.parent.glob(".ciaobot-rollback-*"))


def test_enospc_mid_copy(workspace, monkeypatch):
    root, entry = workspace

    def full(*args):
        raise OSError(errno.ENOSPC, "disk full")

    monkeypatch.setattr(backup, "_metadata", full)
    with pytest.raises(OSError) as caught:
        backup.prepare(root, entry)
    assert caught.value.errno == errno.ENOSPC
    assert not list(entry.iterdir())
    assert (root / "untracked").read_bytes() == b"\0\xff"


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS metadata")
def test_mac_metadata_survives_both_copies(workspace):
    root, entry = workspace
    data = root / "untracked"
    fork = data / "..namedfork/rsrc"
    fork.write_bytes(b"resource fork")
    for path in (data, root / "empty"):
        subprocess.run(["/usr/bin/xattr", "-w", "com.example.test", "original", path], check=True)
        subprocess.run(["/bin/chmod", "+a", "everyone deny writeattr", path], check=True)
    backup.prepare(root, entry)
    (root / "extra").touch()
    backup.restore(root, entry, required=True)
    for base in (entry / "workspace-backup/original", root):
        assert (base / "untracked/..namedfork/rsrc").read_bytes() == b"resource fork"
        for path in (base / "untracked", base / "empty"):
            assert subprocess.check_output(
                ["/usr/bin/xattr", "-p", "com.example.test", path]
            ).strip() == b"original"
            assert b"deny writeattr" in subprocess.check_output(["/bin/ls", "-led", path])


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS metadata")
def test_resource_fork_tampering_invalidates_seal(workspace):
    root, entry = workspace
    fork = "untracked/..namedfork/rsrc"
    data = b"x" * (1024 * 1024 + 1)
    (root / fork).write_bytes(data)
    backup.prepare(root, entry)
    (entry / "workspace-backup/original" / fork).write_bytes(data[:-1] + b"y")
    with pytest.raises(ValueError, match="seal"):
        backup.restore(root, entry, required=True)
    assert (root / fork).read_bytes() == data
