"""Offline chat archive split. The caller stops the service and owns rollback."""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import stat
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ciao import legacy_backup, legacy_layout
from ciao.os_support.folder_io import DirectoryIdentity, open_chain, revalidate_chain, stat_entry

_CHANGED = "Chat archive verification failed. Check for changes and restore the backup before retrying."
_UNSAFE = "Remove symbolic links and special files from the log migration paths and retry."
_CONFLICT = "Resolve conflicting shared and workspace chat archives, preserving both copies, then retry."
_READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


def _check(info: os.stat_result | None, expected: os.stat_result, *, content: bool = False) -> None:
    if info is None or not os.path.samestat(info, expected):
        raise ValueError(_CHANGED)
    if content and (info.st_size, info.st_mtime_ns, info.st_ctime_ns) != (
        expected.st_size, expected.st_mtime_ns, expected.st_ctime_ns
    ):
        raise ValueError(_CHANGED)


def _entry(parent: int, name: str) -> os.stat_result | None:
    info: os.stat_result | None = stat_entry(parent, name)
    if info and not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
        raise ValueError(_UNSAFE)
    return info


def _seal(fd: int, info: os.stat_result, data: bytes = b"") -> bytes:
    """Include native file and directory metadata, ignoring copy-specific timestamps."""
    seal = hashlib.sha256(data)
    try:
        attributes = legacy_backup._attributes(fd)
    except ValueError:
        raise ValueError("Check chat archive attributes and resource forks before retrying.") from None
    seal.update(json.dumps([
        info.st_mode, info.st_uid, info.st_gid, getattr(info, "st_flags", 0), attributes,
    ]).encode())
    if sys.platform == "linux":
        # The backup helper is Darwin-only. Linux exposes POSIX ACLs as xattrs.
        for key in sorted(os.listxattr(fd)):
            value = os.getxattr(fd, key)
            seal.update(os.fsencode(key) + b"\0" + len(value).to_bytes(8))
            seal.update(value)
    _check(os.fstat(fd), info, content=True)
    return seal.digest()


def _digest(parent: int, name: str, expected: os.stat_result) -> bytes:
    with os.fdopen(os.open(name, _READ, dir_fd=parent), "rb") as stream:
        fd = stream.fileno()
        info = os.fstat(fd)
        _check(info, expected, content=True)
        digest = _seal(fd, info, hashlib.file_digest(stream, "sha256").digest())
    _check(_entry(parent, name), expected, content=True)
    return digest


@dataclass(frozen=True)
class _Item:
    info: os.stat_result
    digest: bytes | None

    @property
    def directory(self) -> bool:
        return stat.S_ISDIR(self.info.st_mode)


_Tree = dict[Path, _Item]


class _Folders:
    """Remember inspected directory identities without holding one fd per chat."""

    def __init__(self) -> None:
        self.seen: dict[Path, DirectoryIdentity] = {}

    @contextmanager
    def open(self, path: Path) -> Iterator[int]:
        parts = (*path.parts[1:], ".")
        fd, chain = open_chain("/", parts)
        try:
            for p, identity in zip((*reversed(path.parents), path), chain, strict=True):
                if self.seen.setdefault(p, identity) != identity:
                    raise ValueError(_CHANGED)
            yield fd
            revalidate_chain("/", parts, chain)
        finally:
            os.close(fd)

    def directory(self, path: Path, *, create: bool = False) -> bool:
        with self.open(path.parent) as parent:
            info = _entry(parent, path.name)
            if info is None and path in self.seen:
                raise ValueError(_CHANGED)
            if info is None and create:
                os.mkdir(path.name, 0o700, dir_fd=parent)
                info = _entry(parent, path.name)
            if info is None:
                return False
            if not stat.S_ISDIR(info.st_mode):
                raise ValueError(_CONFLICT)
            if not self.seen.setdefault(path, DirectoryIdentity.from_stat(info)).matches(info):
                raise ValueError(_CHANGED)
            return True

    def read(self, path: Path, *, optional: bool = False) -> Any:
        message = f"Repair or restore {path.name} before splitting chat logs."
        with self.open(path.parent) as parent:
            info = _entry(parent, path.name)
            if info is None and optional:
                return None
            if info is None or not stat.S_ISREG(info.st_mode):
                raise ValueError(message)
            with os.fdopen(os.open(path.name, _READ, dir_fd=parent), "rb") as stream:
                _check(os.fstat(stream.fileno()), info, content=True)
                try:
                    data = json.loads(stream.read().decode("utf-8"), object_pairs_hook=legacy_layout._unique)
                except (ValueError, RecursionError):
                    raise ValueError(message) from None
                _check(_entry(parent, path.name), info, content=True)
                if data is None:
                    raise ValueError(message)
                return data

    def tree(self, path: Path, *, hash_files: bool) -> _Tree:
        """Inspect every entry, including ignored files. Preflight normally needs only metadata."""
        entries: _Tree = {}

        def scan(fd: int, rel: Path) -> None:
            info = os.fstat(fd)
            directory = path / rel
            if not self.seen.setdefault(directory, DirectoryIdentity.from_stat(info)).matches(info):
                raise ValueError(_CHANGED)
            entries[rel] = _Item(info, _seal(fd, info) if hash_files else None)
            for name in sorted(os.listdir(fd)):
                child = _entry(fd, name)
                if child is None:
                    raise ValueError(_CHANGED)
                if stat.S_ISDIR(child.st_mode):
                    sub = os.open(name, _READ | os.O_DIRECTORY, dir_fd=fd)
                    try:
                        _check(os.fstat(sub), child)
                        scan(sub, rel / name)
                    finally:
                        os.close(sub)
                    _check(_entry(fd, name), child)
                else:
                    digest = _digest(fd, name, child) if hash_files else None
                    entries[rel / name] = _Item(child, digest)

        with self.open(path) as parent:
            scan(parent, Path("."))
        return entries


def _owners(fs: _Folders, runtime: Path, *, apply: bool) -> dict[str, str]:
    # For pre-registry installs the layout step creates workspaces.json. Never
    # derive a destination from an unchecked project field during preflight.
    registry = fs.read(runtime / "workspaces.json", optional=not apply)
    if registry is None:
        vault = runtime.parent / "memory-vault"
        if not fs.directory(vault):
            raise ValueError("Restore workspaces.json before splitting chat logs.")
        marker = runtime / "migration/workspace-rooting.json"
        receipt = fs.read(marker, optional=True) if fs.directory(marker.parent) else None
        if receipt is not None and not isinstance(receipt, dict):
            raise ValueError("Repair workspace-rooting.json before splitting chat logs.")
        registry = legacy_layout._infer(vault, receipt or {})
    names = legacy_layout._rows(registry)
    store = fs.read(runtime / "web_projects.json")
    if (not isinstance(store, dict) or not isinstance(store.get("projects"), dict)
            or not isinstance(store.get("chats"), dict)):
        raise ValueError("Repair the project and chat registry in web_projects.json and retry.")
    owners = {}
    for cid, chat in store["chats"].items():
        pid = chat.get("project_id") if isinstance(chat, dict) else None
        project = store["projects"].get(pid) if isinstance(pid, str) and pid else None
        name = project.get("workspace") if isinstance(project, dict) else None
        if isinstance(name, str) and name in names:
            owners[cid] = name
    return owners


def _verify(expected: _Tree, actual: _Tree) -> None:
    if expected.keys() != actual.keys():
        raise ValueError(_CHANGED)
    for rel, item in expected.items():
        found = actual.get(rel)
        if found is None or item.digest != found.digest or item.directory != found.directory:
            raise ValueError(_CHANGED)
        _check(found.info, item.info)


def _move(fs: _Folders, source: Path, target: Path, item: _Item, duplicate: _Item | None) -> None:
    with fs.open(source.parent) as src, fs.open(target.parent) as dst:
        _check(_entry(src, source.name), item.info, content=not item.directory)
        if duplicate is None and _entry(dst, target.name) is not None:
            raise ValueError(_CONFLICT)
        if item.directory:
            os.rename(source.name, target.name, src_dir_fd=src, dst_dir_fd=dst)
            _check(_entry(dst, target.name), item.info)
        else:
            if duplicate is None:
                # linkat is exclusive: a newly appeared destination cannot be overwritten.
                os.link(source.name, target.name, src_dir_fd=src, dst_dir_fd=dst, follow_symlinks=False)
                linked = _entry(dst, target.name)
                if linked is None or not os.path.samestat(linked, item.info):
                    raise ValueError(_CHANGED)
                # Creating the second name changes ctime.
                original = copy = linked
            else:
                original, copy = item.info, duplicate.info
            if (_digest(dst, target.name, copy) != item.digest
                    or _digest(src, source.name, original) != item.digest):
                raise ValueError(_CHANGED)
            _check(_entry(dst, target.name), copy, content=True)
            _check(_entry(src, source.name), original, content=True)
            os.unlink(source.name, dir_fd=src)
        if _entry(src, source.name) is not None:
            raise ValueError(_CHANGED)


def _merge(fs: _Folders, source: Path, target: Path, files: _Tree, existing: _Tree) -> _Tree:
    for folder in (target.parent.parent, target.parent):
        fs.directory(folder, create=True)
    if not existing:
        _move(fs, source, target, files[Path(".")], None)
        return files

    # Rename each new subtree intact, including empty folders and their ACLs.
    # Descendants whose parent wasn't in the destination travel with that rename.
    for rel, item in files.items():
        if rel.parent in existing and not (item.directory and rel in existing):
            _move(fs, source / rel, target / rel, item, existing.get(rel))
    for rel, item in reversed(files.items()):
        if not item.directory or rel not in existing:
            continue
        directory = source / rel
        with fs.open(directory.parent) as parent, fs.open(target / rel) as dst:
            # Moving children changes directory timestamps. Compare fresh metadata
            # against both original seals before discarding the empty source.
            with fs.open(directory) as src:
                info = os.fstat(src)
                if _seal(dst, os.fstat(dst)) != item.digest or _seal(src, info) != item.digest:
                    raise ValueError(_CHANGED)
            _check(_entry(parent, directory.name), info, content=True)
            os.rmdir(directory.name, dir_fd=parent)
    return files | existing


def _write_receipt(fs: _Folders, path: Path, result: dict[str, Any]) -> None:
    fs.directory(path.parent, create=True)
    with fs.open(path.parent) as parent:
        tmp = f".logs-split-{secrets.token_hex(12)}"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write((json.dumps(result, indent=2, sort_keys=True) + "\n").encode())
                stream.flush()
                os.fsync(fd)
                _check(_entry(parent, tmp), os.fstat(fd), content=True)
                os.replace(tmp, path.name, src_dir_fd=parent, dst_dir_fd=parent)
                _check(_entry(parent, path.name), os.fstat(fd))
        except BaseException:
            try:
                os.unlink(tmp, dir_fd=parent)
            except FileNotFoundError:
                pass
            raise


def _split(root: Path, runtime: Path, *, apply: bool) -> None:
    fs = _Folders()
    if (not root.is_absolute() or root == root.parent or ".." in root.parts
            or runtime != root / ".runtime" or not fs.directory(runtime)):
        raise ValueError("Select the original workspace with its .runtime folder and retry.")
    receipt = runtime / "migration/logs-split.json"
    previous = fs.read(receipt, optional=True) if fs.directory(receipt.parent) else None
    if previous is not None and (
        not isinstance(previous, dict) or previous.get("status") not in ("partial", "migrated")
    ):
        raise ValueError("Repair logs-split.json before retrying the upgrade.")

    shared = root / "Logs"
    sources = [shared]
    legacy = root / "memory-vault/Logs"
    if fs.directory(legacy.parent) and fs.directory(legacy):
        if apply:
            raise ValueError("Finish moving memory-vault/Logs to Logs before splitting chat logs.")
        sources.append(legacy)

    plans: list[tuple[Path, Path, _Tree, _Tree]] = []
    owners = None
    result: dict[str, Any] = {
        "schema_version": 1, "moved": 0, "merged": 0, "unresolved": 0,
        "busy": [], "failed": [], "conflicts": [], "registry_unreadable": False,
    }
    retained: _Tree = {}
    for logs in sources:
        if not fs.directory(logs):
            continue
        archives: dict[str, _Tree] = {}
        retained = fs.tree(logs, hash_files=apply)
        for path, item in retained.items():
            parts = path.parts
            if len(parts) >= 2 and parts[0] == "Chats" and parts[1].startswith("chat-"):
                archives.setdefault(parts[1], {})[Path(*parts[2:])] = item
        chats = logs / "Chats"
        if not fs.directory(chats):
            continue
        for cid, files in archives.items():
            source = chats / cid
            if not files[Path(".")].directory:
                continue
            if owners is None:
                owners = _owners(fs, runtime, apply=apply)
            owner = owners.get(cid)
            if not owner:
                result["unresolved"] += 1
                continue
            journal = runtime / "transcripts" / cid / "journal"
            if (all(fs.directory(p) for p in (journal.parent.parent, journal.parent, journal))
                    and any(not i.directory for i in fs.tree(journal, hash_files=False).values())):
                raise ValueError("Recover pending chat turns in the old app, stop it and retry.")
            target = root / owner / "Logs" / "Chats" / cid
            if not fs.directory(root / owner) and apply:
                raise ValueError("Finish workspace re-rooting before splitting chat logs.")
            existing: _Tree = {}
            if all(fs.directory(p) for p in (root / owner, target.parent.parent, target.parent, target)):
                existing = fs.tree(target, hash_files=apply)
                for rel in files.keys() & existing.keys():
                    a, b = files[rel], existing[rel]
                    if a.directory != b.directory or a.digest != b.digest:
                        raise ValueError(_CONFLICT)
                    if not apply and a.directory:
                        with fs.open(source / rel) as src, fs.open(target / rel) as dst:
                            if _seal(src, a.info) != _seal(dst, b.info):
                                raise ValueError(_CONFLICT)
                    elif not apply:
                        with fs.open((source / rel).parent) as src, fs.open((target / rel).parent) as dst:
                            if _digest(src, rel.name, a.info) != _digest(dst, rel.name, b.info):
                                raise ValueError(_CONFLICT)
            plans.append((source, target, files, existing))
            for rel in files:
                del retained[source.relative_to(logs) / rel]
    if not apply:
        return
    destinations = {}
    for source, target, files, existing in plans:
        destinations[target] = _merge(fs, source, target, files, existing)
        result["merged" if existing else "moved"] += 1
    for target, expected in destinations.items():
        _verify(expected, fs.tree(target, hash_files=True))
    if fs.directory(shared):
        _verify(retained, fs.tree(shared, hash_files=True))
    # A receipt cannot prove there was no later promotion or interrupted move.
    if not plans and previous and previous.get("status") == "migrated":
        return
    result["status"] = "migrated"
    result["recorded_at"] = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    _write_receipt(fs, receipt, result)


def _run(root: Path, runtime: Path, *, apply: bool) -> None:
    try:
        _split(root, runtime, apply=apply)
    except OSError:
        raise ValueError("Check log and runtime permissions, symbolic links and disk space, then retry.") from None


def validate(root: Path, runtime: Path) -> None:
    """Check both pre-rooting shared archive locations without writing."""
    _run(root, runtime, apply=False)


def migrate(root: Path, runtime: Path) -> None:
    """Split the promoted shared archive after workspace re-rooting."""
    _run(root, runtime, apply=True)
