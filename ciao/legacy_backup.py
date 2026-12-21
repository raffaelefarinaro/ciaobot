"""Offline workspace checkpoint for the Mac takeover, under its journal lock.

Only a verified directory is published. A separate seal detects loss of the
whole directory. Rollback never consumes the checkpoint or deletes a tree:
stage on the workspace volume, park the failed tree there, then install the
verified copy. A crash between renames leaves a missing root, recoverable by
the same algorithm. Never take a pathname to rename from a marker.
"""

from __future__ import annotations

import ctypes
import errno
import hashlib
import json
import os
import shutil
import stat
import sys
import tempfile
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from functools import cache
from pathlib import Path

from ciao import app_engine
from ciao.os_support.definition import DefinitionReadError, read_bounded_file
from ciao.os_support.folder_io import is_dataless, open_directory_nofollow
from ciao.os_support.private import descriptor_acl_grants_another_account, is_private_descriptor_strict

_BACKUP = "workspace-backup"
_SEAL = "workspace-seal.json"
_Tree = dict[str, tuple[int, str, str]]
_LOCK = "server.lock"
_held: ContextVar[ExitStack | None] = ContextVar("legacy_workspace_locks", default=None)
_temporary: ContextVar[tuple[os.stat_result, ...]] = ContextVar("legacy_temp_locks", default=())


def _exists(path: Path) -> bool:
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    return True


def _directory(path: Path, *, private: bool = False, sync: bool = False) -> None:
    fd = open_directory_nofollow(str(path))
    try:
        info = os.fstat(fd)
        if (info.st_uid != os.geteuid() or info.st_mode & 0o022
                or descriptor_acl_grants_another_account(fd)):
            raise ValueError("Workspace or journal directory is not safely owned")
        if private and not is_private_descriptor_strict(fd):
            raise ValueError("Backup storage is not private")
        if sync:
            os.fsync(fd)
    finally:
        os.close(fd)


def _check_path(path: Path) -> None:
    if not path.is_absolute() or ".." in path.parts or len(path.parts) < 3:
        raise ValueError("Unsafe workspace or journal path")
    for part in (*reversed(path.parents), path):
        if part.is_symlink():
            raise ValueError("Linked workspace or journal path")


@contextmanager
def _lock(root: Path) -> Iterator[None]:
    from ciao.os_support.locks import lock_exclusive

    _check_path(root)
    if Path.home().is_relative_to(root):
        raise ValueError("Cannot lock home as a workspace")
    runtime = root / ".runtime"
    if not _exists(root):
        # Interrupted after parking the old tree. Never recreate the root.
        yield
        return
    _directory(root)
    if not _exists(runtime):
        # Minimal standalone workspaces have no engine runtime to lock.
        yield
        return
    _directory(runtime)
    with ExitStack() as stack:
        parent = open_directory_nofollow(str(runtime))
        stack.callback(os.close, parent)
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        try:
            fd = os.open(_LOCK, flags | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=parent)
            created = True
        except FileExistsError:
            fd = os.open(_LOCK, flags, dir_fd=parent)
            created = False
        stack.callback(os.close, fd)
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                or info.st_nlink != 1 or info.st_mode & 0o022
                or descriptor_acl_grants_another_account(fd)):
            raise ValueError("Unsafe workspace server lock")
        lock_exclusive(fd, blocking=False)
        if not os.path.samestat(info, os.stat(_LOCK, dir_fd=parent, follow_symlinks=False)):
            raise ValueError("Workspace server lock replaced")
        if created:
            token = _temporary.set((*_temporary.get(), info))
            stack.callback(_temporary.reset, token)
        try:
            yield
        finally:
            # The runtime may now live in the parked tree. Never unlink a
            # replacement or discard newly written metadata.
            named = os.stat(_LOCK, dir_fd=parent, follow_symlinks=False)
            if not os.path.samestat(info, named) or named.st_nlink != 1:
                raise ValueError("Workspace server lock replaced")
            if created:
                if named.st_size:
                    raise ValueError("Temporary server lock changed")
                os.unlink(_LOCK, dir_fd=parent)


@contextmanager
def exclusive(root: Path) -> Iterator[None]:
    """Pin both engine locks through migration, including a resumed reset."""
    with ExitStack() as locks:
        token = _held.set(locks)
        locks.callback(_held.reset, token)
        locks.enter_context(_lock(root))
        yield


def _guard(root: Path, entry: Path) -> None:
    _check_path(root)
    _check_path(entry)
    state = entry.parent.parent if entry.parent.name.casefold() == "takeover" else entry
    # Lexical ancestry alone misses aliases on case-insensitive APFS volumes.
    def contains(parent: Path, path: Path) -> bool:
        return path.is_relative_to(parent) or (
            _exists(parent) and any(
                _exists(p) and parent.samefile(p) for p in (path, *path.parents)
            )
        )

    if contains(state, root) or contains(root, state) or contains(root, Path.home()):
        raise ValueError("The workspace overlaps home or engine state")
    _directory(root.parent)
    if _exists(root):
        _directory(root)
        if root.is_mount():
            raise ValueError("Cannot replace a mounted workspace")
    if _exists(entry):
        _directory(entry, private=True)


def _safe_link(root: Path, rel: Path, target: str) -> bool:
    # A retired guide alias moves unchanged into the migration receipt area.
    sibling = {"AGENTS.md": "CLAUDE.md", "CLAUDE.md": "AGENTS.md"}.get(rel.name)
    if sibling and rel.parent in (Path("."), Path(".runtime/migration/reroot-regenerated")):
        return target in (sibling, str(root / sibling))
    mirrors = {(".claude", "skills"), (".agents", "skills"),
               (".claude", "agents"), (".claude", "commands")}
    if rel.parts[-3:-1] not in mirrors:
        return False
    # Only leading .. in a relative mirror can be folded lexically without
    # accidentally walking through another link.
    parts = Path(target).parts
    while parts and parts[0] == "..":
        parts = parts[1:]
    if ".." in parts:
        return False
    destination = Path(os.path.abspath(root / rel.parent / target))
    return destination.is_relative_to(root) and destination.parent.name in {
        "skills", "skills-src", "commands", "subagents", "agents",
    }


@cache
def _darwin() -> ctypes.CDLL:
    libc = ctypes.CDLL(None, use_errno=True)
    libc.fcopyfile.argtypes = (ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32)
    libc.fcopyfile.restype = ctypes.c_int
    pointer = ctypes.c_void_p
    libc.acl_get_fd_np.restype = pointer
    libc.acl_get_fd_np.argtypes = (ctypes.c_int, ctypes.c_int)
    libc.acl_free.argtypes = (pointer,)
    libc.acl_size.argtypes = (pointer,)
    libc.acl_size.restype = ctypes.c_ssize_t
    libc.acl_copy_ext.argtypes = (pointer, pointer, ctypes.c_ssize_t)
    libc.acl_copy_ext.restype = ctypes.c_ssize_t
    libc.flistxattr.argtypes = (ctypes.c_int, pointer, ctypes.c_size_t, ctypes.c_int)
    libc.flistxattr.restype = ctypes.c_ssize_t
    libc.fgetxattr.argtypes = (
        ctypes.c_int, ctypes.c_char_p, pointer, ctypes.c_size_t, ctypes.c_uint32, ctypes.c_int,
    )
    libc.fgetxattr.restype = ctypes.c_ssize_t
    return libc


def _checked(result: int) -> int:
    if result < 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))
    return result


def _attributes(fd: int) -> str:
    """Seal native metadata too. Avoid name-service lookups and CLI tools."""
    if sys.platform != "darwin":
        return ""
    libc = _darwin()
    digest = hashlib.sha256()
    acl = libc.acl_get_fd_np(fd, 0x100)  # ACL_TYPE_EXTENDED
    if acl:
        try:
            length = _checked(libc.acl_size(acl))
            blob = ctypes.create_string_buffer(length)
            _checked(libc.acl_copy_ext(blob, acl, length))
            digest.update(blob)
        finally:
            libc.acl_free(acl)
    elif ctypes.get_errno() != errno.ENOENT:
        _checked(-1)
    size = _checked(libc.flistxattr(fd, None, 0, 0))
    if size:
        names = ctypes.create_string_buffer(size)
        if _checked(libc.flistxattr(fd, names, size, 0)) != size:
            raise ValueError("Workspace attributes changed")
        for name in sorted(names.raw.rstrip(b"\0").split(b"\0")):
            length = _checked(libc.fgetxattr(fd, name, None, 0, 0, 0))
            digest.update(name + b"\0" + length.to_bytes(8))
            # Only resource forks support a nonzero read position.
            if length > 2**32 or (length > 16 * 1024 * 1024 and name != b"com.apple.ResourceFork"):
                raise ValueError("Unsupported large workspace attribute")
            block = 1024 * 1024 if name == b"com.apple.ResourceFork" else max(1, length)
            for offset in range(0, length, block):
                buf = ctypes.create_string_buffer(min(block, length - offset))
                if _checked(libc.fgetxattr(fd, name, buf, len(buf), offset, 0)) != len(buf):
                    raise ValueError("Workspace attribute changed")
                digest.update(buf)
    return digest.hexdigest()


def _metadata(source: int, dest: int, info: os.stat_result) -> None:
    if sys.platform == "darwin":
        # <copyfile.h> COPYFILE_METADATA = ACL | STAT | XATTR, including
        # com.apple.ResourceFork. Both endpoints are already open inodes.
        _checked(_darwin().fcopyfile(source, dest, None, 0x7))
    else:
        os.fchmod(dest, stat.S_IMODE(info.st_mode))
        os.utime(dest, ns=(info.st_atime_ns, info.st_mtime_ns))
    os.fsync(dest)


def _space(root: Path, entry: Path, size: int, *, checkpoint: bool) -> None:
    # Include allocation rounding, tree/receipt overhead and space to stage
    # rollback *before* any old file is displaced. Shared disks need both.
    volume = entry
    while not _exists(volume):
        volume = volume.parent
    needed = size + 4 * 1024 * 1024
    shared = root.parent.stat().st_dev == volume.stat().st_dev
    if (shutil.disk_usage(root.parent).free < needed * (2 if shared and checkpoint else 1)
            or (checkpoint and not shared and shutil.disk_usage(volume).free < needed)):
        raise OSError(errno.ENOSPC, "Insufficient space for workspace backup and rollback")


def _walk(
    source: Path, root: Path, *, copy: Path | None = None, probe: bool = False,
    capacity: Path | None = None,
) -> _Tree:
    """No exclusions, including ignored files. Never open a link target."""
    tree: _Tree = {}
    device = source.lstat().st_dev
    size = 0

    def visit(parent: int, name: str, rel: Path) -> None:
        nonlocal size
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        mode = info.st_mode
        dest = copy / rel if copy else None
        if info.st_uid != os.geteuid() or info.st_dev != device or is_dataless(info):
            raise ValueError("Foreign, mounted or cloud-only workspace item")
        if rel.parts == (".runtime", _LOCK) and any(
            os.path.samestat(info, temporary) for temporary in _temporary.get()
        ):
            if info.st_size or info.st_nlink != 1:
                raise ValueError("Temporary server lock changed")
            return
        size += 4096 + max(info.st_size, info.st_blocks * 512)
        if stat.S_ISLNK(mode):
            # Legacy provider mirrors can be absolute or relative. Only allow
            # leaf links back into the install, never data or control paths.
            target = os.readlink(name, dir_fd=parent)
            if not _safe_link(root, rel, target):
                raise ValueError("Unsupported workspace symlink")
            attrs = ""
            if dest:
                dest.symlink_to(target)
            if sys.platform == "darwin" and not probe:
                with ExitStack() as stack:
                    flags = os.O_RDONLY | os.O_SYMLINK
                    link = os.open(name, flags, dir_fd=parent)
                    stack.callback(os.close, link)
                    if not os.path.samestat(info, os.fstat(link)):
                        raise ValueError("Workspace link changed")
                    attrs = _attributes(link)
                    if dest:
                        out_link = os.open(dest, flags)
                        stack.callback(os.close, out_link)
                        _metadata(link, out_link, info)
            tree[str(rel)] = (mode, target, attrs)
            return
        directory = stat.S_ISDIR(mode)
        if not directory and (not stat.S_ISREG(mode) or info.st_nlink != 1):
            raise ValueError("Special or multiply linked workspace item")
        if mode & 0o6022:
            raise ValueError("Privileged or shared writable workspace item")
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        fd = os.open(name, flags | (os.O_DIRECTORY if directory else 0), dir_fd=parent)
        try:
            if not os.path.samestat(info, os.fstat(fd)):
                raise ValueError("Workspace changed during backup")
            if descriptor_acl_grants_another_account(fd):
                raise ValueError("Workspace item grants another account access")
            digest = hashlib.sha256()
            if directory:
                if dest:
                    dest.mkdir(mode=0o700)
                for child in os.listdir(fd):
                    visit(fd, child, rel / child)
                if dest:
                    directory_fd = open_directory_nofollow(str(dest))
                    try:
                        _metadata(fd, directory_fd, info)
                    finally:
                        os.close(directory_fd)
            elif not probe:
                with os.fdopen(fd, "rb", closefd=False) as stream:
                    if dest:
                        out_fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                        with os.fdopen(out_fd, "wb") as out:
                            while chunk := stream.read(1024 * 1024):
                                digest.update(chunk)
                                out.write(chunk)
                            out.flush()
                            _metadata(fd, out.fileno(), info)
                    else:
                        digest = hashlib.file_digest(stream, "sha256")
            tree[str(rel)] = (mode, digest.hexdigest(), "" if probe else _attributes(fd))
        finally:
            os.close(fd)

    parent_fd = open_directory_nofollow(str(source.parent))
    try:
        visit(parent_fd, source.name, Path("."))
    except RecursionError as exc:
        raise ValueError("Workspace nesting too deep") from exc
    finally:
        os.close(parent_fd)
    if not any(stat.S_ISREG(tree.get(key, (0, "", ""))[0])
               for key in (".env", ".runtime/workspaces.json")):
        raise ValueError("Missing workspace configuration")
    if capacity is not None:
        _space(root, capacity, size, checkpoint=source == root)
    return tree


def validate(root: Path, entry: Path) -> None:
    """Read-only preflight. The journal need not exist yet."""
    _guard(root, entry)
    _walk(root, root, probe=True, capacity=entry)


def _seal(root: Path, entry: Path, tree: _Tree) -> dict[str, str]:
    data = json.dumps([str(root), str(entry), tree], sort_keys=True).encode()
    return {"workspace_sha256": hashlib.sha256(data).hexdigest()}


def _check_marker(path: Path, expected: dict[str, str]) -> None:
    # Compare the complete canonical record; never interpret arbitrary JSON
    # (including duplicate keys) or take instructions from checkpoint data.
    try:
        record = read_bounded_file(
            path, max_bytes=256, label="workspace backup seal", require_private_owner=True
        )
    except DefinitionReadError as exc:
        raise ValueError("Unreadable workspace backup seal") from exc
    encoded = (json.dumps(expected, indent=2, sort_keys=True) + "\n").encode()
    if path.lstat().st_nlink != 1 or record.data != encoded:
        raise ValueError("Invalid workspace backup seal")


def _load(root: Path, entry: Path, *, required: bool = False) -> _Tree | None:
    _guard(root, entry)
    backup, seal = entry / _BACKUP, entry / _SEAL
    if not _exists(backup):
        if required or _exists(seal) or not _exists(root):
            raise ValueError("Missing workspace backup")
        return None
    _directory(backup, private=True)
    tree = _walk(backup / "original", root)
    expected = _seal(root, entry, tree)
    _check_marker(backup / "seal.json", expected)
    if not _exists(seal):
        # Crash after publication but before sealing: migration could not
        # have begun. Never bless a changed tree in this window.
        if required or _walk(root, root) != tree:
            raise ValueError("Missing workspace backup seal")
        app_engine.write_private_json(seal, expected)
        _directory(entry, private=True, sync=True)
    _check_marker(seal, expected)
    return tree


def verify_checkpoint(root: Path, entry: Path) -> None:
    """Re-read the entire published backup and verify both seals before disposal."""
    _load(root, entry, required=True)


def prepare(root: Path, entry: Path) -> None:
    """Called with both engines stopped, including on a resumed apply."""
    saved = _load(root, entry)
    if saved is not None:
        _reset(root, entry, saved)
        return
    validate(root, entry)
    stage = Path(tempfile.mkdtemp(prefix=".workspace-", dir=entry))
    _directory(stage, private=True)
    try:
        original = stage / "original"
        tree = _walk(root, root, copy=original)
        if tree != _walk(original, root) or tree != _walk(root, root):
            raise ValueError("Workspace backup verification failed")
        expected = _seal(root, entry, tree)
        app_engine.write_private_json(stage / "seal.json", expected)
        _directory(stage, private=True, sync=True)
        stage.rename(entry / _BACKUP)
    except OSError as exc:
        if exc.errno == errno.ENOSPC:
            shutil.rmtree(stage, ignore_errors=True)
        raise
    _directory(entry, private=True, sync=True)
    app_engine.write_private_json(entry / _SEAL, expected)
    _directory(entry, private=True, sync=True)
    _check_marker(entry / _BACKUP / "seal.json", expected)
    _check_marker(entry / _SEAL, expected)


def _reset(root: Path, entry: Path, saved: _Tree) -> None:
    if _exists(root):
        try:
            if _walk(root, root) == saved:
                return
        except (ValueError, OSError):
            # Even an unreadable failed migration can be parked intact.
            pass
    original = entry / _BACKUP / "original"
    _walk(original, root, probe=True, capacity=entry)
    stage = Path(tempfile.mkdtemp(prefix=".ciaobot-rollback-", dir=root.parent))
    _directory(stage, private=True)
    ready = stage / "ready"
    try:
        if (_walk(original, root, copy=ready) != saved or _walk(ready, root) != saved):
            raise ValueError("Restored workspace verification failed")
    except OSError as exc:
        if exc.errno == errno.ENOSPC:
            shutil.rmtree(stage, ignore_errors=True)
        raise
    with ExitStack() as local:
        # Retain the replacement lock through the caller's whole transaction,
        # even if prepare() resumes and then immediately migrates this tree.
        locks = _held.get()
        (local if locks is None else locks).enter_context(_lock(ready))
        _guard(root, entry)
        if _exists(root):
            root.rename(stage / "failed")
            _directory(stage, private=True, sync=True)
            _directory(root.parent, sync=True)
        ready.rename(root)
        _directory(root.parent, sync=True)
        if _walk(root, root) != saved:
            raise ValueError("Installed workspace verification failed")


def restore(root: Path, entry: Path, *, required: bool = False) -> None:
    """Safe before prepare, during a failed migration and after either rename."""
    saved = _load(root, entry, required=required)
    if saved is not None:
        _reset(root, entry, saved)


def _transcripts(tree: _Tree) -> set[tuple[tuple[str, ...], str]]:
    # Preserve chat identity, including nested journals. An identical archive
    # already at its destination can legitimately merge into a single copy.
    result = set()
    for path, (mode, digest, _) in tree.items():
        parts = Path(path).parts
        if stat.S_ISREG(mode):
            for index, part in enumerate(parts[:-1]):
                if part in ("transcripts", "Chats"):
                    result.add((parts[index:], digest))
                    break
    return result


def _verify_chats(root: Path, entry: Path, saved: _Tree, current: _Tree) -> None:
    """Replay just the read-only session plan against the sealed original.

    Compare bytes of the entire expected registry, including all chat ids,
    projects, provider history and unknown fields. A logs-only upgrade never
    re-roots sessions and must leave the file alone.
    """
    from ciao import legacy_layout

    name = ".runtime/web_projects.json"
    receipt = ".runtime/migration/workspace-rooting.json"
    expected = saved.get(name)
    if expected is not None and saved.get(receipt) != current.get(receipt):
        original = entry / _BACKUP / "original"
        plan = legacy_layout._Plan(original, [])
        legacy_layout._sessions(plan)
        planned = plan.writes.get(original / name)
        if planned is not None:
            record = legacy_layout._read(root / receipt, "Invalid session migration receipt")
            if (not isinstance(record, dict) or record.get("status") != "migrated"
                    or record.get("stranded_sessions") != {"flagged": plan.flagged}):
                raise ValueError("Session migration does not match the original chats")
            actual = current.get(name)
            if actual is None or actual[:2] != (stat.S_IFREG | 0o600, hashlib.sha256(planned).hexdigest()):
                raise ValueError("Chat registry changed unexpectedly during upgrade")
            return
    if current.get(name) != expected:
        raise ValueError("Chat registry changed unexpectedly during upgrade")


def verify(root: Path, entry: Path) -> None:
    """Check the immutable checkpoint and migration invariants before boot."""
    saved = _load(root, entry, required=True)
    if saved is None:
        raise ValueError("No verified workspace backup")
    current = _walk(root, root)
    if saved.get(".env") != current.get(".env"):
        raise ValueError("Workspace .env changed")
    if _transcripts(saved) - _transcripts(current):
        raise ValueError("Workspace transcripts changed or missing")
    _verify_chats(root, entry, saved, current)
    # Layout migration may move arbitrary vault files and coalesce identical
    # archives. Only registry, schedules and migration receipts are rewritten.
    rewritten = {
        ".runtime/workspaces.json", ".runtime/schedules.json", ".runtime/web_projects.json",
        ".runtime/migration/workspace-rooting.json", ".runtime/migration/logs-split.json",
    }
    for name in saved.keys() | current.keys():
        if (name == ".git" or name.startswith(".git/")) and current.get(name) != saved.get(name):
            raise ValueError("Workspace Git data changed")
    contents = {digest for mode, digest, _ in current.values() if stat.S_ISREG(mode)}
    for name, item in saved.items():
        if name not in rewritten and stat.S_ISREG(item[0]) and item[1] not in contents:
            raise ValueError("Workspace file contents lost during upgrade")
