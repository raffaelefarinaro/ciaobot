"""Engine-only retention for positively retired Memory Queue partitions."""

from __future__ import annotations

import json
import os
import re
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING

from ciao.memory_queue_capture import (
    _DIR,
    CaptureStore,
    _atomic_replace,
    _discard_staging,
    _open_private_file,
    _partition_name,
    _unique_object,
)
from ciao.memory_queue_review import utc_time
from ciao.os_support.files import acl_blob_names_other_principals, descriptor_posix_acl_blob
from ciao.os_support.folder_io import open_directory_nofollow, read_all
from ciao.os_support.locks import lock_exclusive
from ciao.os_support.private import is_private_descriptor_strict
from ciao.workspaces import WorkspaceRegistryConflict, acquire_registry_at

if TYPE_CHECKING:
    from ciao.config import WorkspaceConfig
    from ciao.workspaces import WorkspaceRegistryOwnership

_MAX_REGISTRY_BYTES = 2 * 1024 * 1024
_MAX_RECEIPT_BYTES = 1024
_LIFETIME = re.compile(r"[A-Za-z0-9_-]{1,512}")
_RETIRED = re.compile(r"\.retired-[0-9a-f]{64}")


@dataclass(frozen=True, slots=True)
class RetiredQueueSweep:
    archived: int = 0
    purged: int = 0
    deferred: int = 0
    registry_verified: bool = False


@contextmanager
def _private_dir_at(parent: int, name: str) -> Iterator[int]:
    """Read only an existing private directory via its verified parent."""
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        if not is_private_descriptor_strict(fd):
            raise PermissionError("Memory Queue directory is not owner-private.")
        acl = descriptor_posix_acl_blob(fd)
        if acl is not None and acl_blob_names_other_principals(acl):
            raise PermissionError("Memory Queue directory has an external ACL.")
        yield fd
    finally:
        os.close(fd)


@contextmanager
def _runtime_dir(runtime: Path) -> Iterator[int]:
    fd = open_directory_nofollow(str(runtime))
    try:
        yield fd
    finally:
        os.close(fd)


def _read_private(directory: int, name: str, limit: int) -> bytes:
    fd = _open_private_file(directory, name, os.O_RDONLY)
    try:
        data = read_all(fd, limit + 1)
    finally:
        os.close(fd)
    if len(data) > limit:
        raise ValueError("Memory Queue maintenance input exceeds its limit.")
    return data


def _active_lifetimes(owner: WorkspaceRegistryOwnership, runtime: int) -> dict[str, str]:
    """Require a complete, persisted registry under the caller's stable claim."""
    if owner.closed:
        raise WorkspaceRegistryConflict("Workspace registry ownership has ended.")
    raw = _read_private(runtime, "workspaces.json", _MAX_REGISTRY_BYTES)
    if raw != owner.current:
        raise WorkspaceRegistryConflict("Workspace registry changed during queue maintenance.")
    parsed = json.loads(raw, object_pairs_hook=_unique_object)
    if not isinstance(parsed, list) or not parsed:
        raise ValueError("Memory Queue maintenance requires a complete workspace registry.")
    names: dict[str, str] = {}
    lifetimes: set[str] = set()
    for row in parsed:
        name = row.get("name") if isinstance(row, dict) else None
        lifetime = row.get("lifetime_id") if isinstance(row, dict) else None
        if (
            not isinstance(name, str) or not name.strip() or name.casefold() in names
            or not isinstance(lifetime, str) or _LIFETIME.fullmatch(lifetime) is None
            or lifetime in lifetimes
        ):
            raise ValueError("Memory Queue maintenance requires unique persisted workspace identities.")
        names[name.casefold()] = lifetime
        lifetimes.add(lifetime)
    return names


def _receipt_name(lifetime_id: str) -> str:
    return f".retired-{_partition_name(lifetime_id).removeprefix('ws-')}"


def _read_receipt(root: int, name: str) -> str:
    data = _read_private(root, name, _MAX_RECEIPT_BYTES)
    row = json.loads(data, object_pairs_hook=_unique_object)
    if not isinstance(row, dict) or set(row) != {"schema_version", "lifetime_id"}:
        raise ValueError("Invalid Memory Queue retirement receipt.")
    version, lifetime = row["schema_version"], row["lifetime_id"]
    if (
        type(version) is not int or version != 1
        or not isinstance(lifetime, str) or _LIFETIME.fullmatch(lifetime) is None
        or _receipt_name(lifetime) != name
    ):
        raise ValueError("Invalid Memory Queue retirement identity.")
    return lifetime


@dataclass(frozen=True, slots=True, repr=False)
class _PreparedQueueRetirement:
    _owner: WorkspaceRegistryOwnership
    _lifetime_id: str

    def confirm(self) -> bool:
        """Record proof after successful unregistration and its last compensation point."""
        with _runtime_dir(Path(self._owner.key)) as runtime:
            if self._lifetime_id in _active_lifetimes(self._owner, runtime).values():
                return False
            try:
                with _private_dir_at(runtime, _DIR) as root:
                    lock_exclusive(root)
                    _discard_staging(root)
                    # Never create a queue partition on retirement.
                    with _private_dir_at(root, _partition_name(self._lifetime_id)):
                        pass
                    name = _receipt_name(self._lifetime_id)
                    try:
                        _read_receipt(root, name)
                    except FileNotFoundError:
                        data = json.dumps({"schema_version": 1, "lifetime_id": self._lifetime_id}).encode()
                        _atomic_replace(root, name, data)
                    return True
            except FileNotFoundError:
                return False


def prepare_queue_retirement(
    owner: WorkspaceRegistryOwnership, workspace: WorkspaceConfig,
) -> _PreparedQueueRetirement:
    """Bind retirement to the live lifetime before the same transaction unregisters it."""
    with _runtime_dir(Path(owner.key)) as runtime:
        active = _active_lifetimes(owner, runtime)
    if not workspace._lifetime_persisted or active.get(workspace.name.casefold()) != workspace.lifetime_id:
        raise WorkspaceRegistryConflict("Cannot establish Memory Queue retirement identity.")
    return _PreparedQueueRetirement(owner, workspace.lifetime_id)


def sweep_retired_queues(
    runtime: Path, *, clock: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> RetiredQueueSweep:
    """Sweep only positively identified retired partitions; return counts, never content."""
    now = utc_time(clock())
    try:
        with _runtime_dir(runtime) as directory:
            # The generic lock reads the registry on entry. Reject unsafe or
            # unreadable paths first, then re-read under the claim for authority.
            _read_private(directory, "workspaces.json", _MAX_REGISTRY_BYTES)
            with acquire_registry_at(runtime) as owner:
                active = frozenset(_active_lifetimes(owner, directory).values())
                return _sweep_retired_partitions(directory, active, now)
    except (OSError, ValueError, WorkspaceRegistryConflict, RecursionError):
        return RetiredQueueSweep(deferred=1)


def _sweep_retired_partitions(runtime: int, active: frozenset[str], now: datetime) -> RetiredQueueSweep:
    archived = purged = deferred = 0
    try:
        with _private_dir_at(runtime, _DIR) as root:
            lock_exclusive(root)
            _discard_staging(root)
            for name in sorted(os.listdir(root)):
                if _RETIRED.fullmatch(name) is None:
                    continue
                try:
                    lifetime = _read_receipt(root, name)
                    if lifetime in active:
                        deferred += 1
                        continue
                    with _private_dir_at(root, _partition_name(lifetime)) as directory:
                        lock_exclusive(directory)
                        changes = CaptureStore._sweep_partition(directory, lifetime, now, wake_snoozes=False)
                    archived += changes.archived
                    purged += changes.purged
                except (OSError, ValueError, RecursionError):
                    deferred += 1
    except FileNotFoundError:
        pass
    except OSError:
        deferred += 1
    return RetiredQueueSweep(archived, purged, deferred, registry_verified=True)
