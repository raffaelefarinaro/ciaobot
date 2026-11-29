"""Engine-only retention for positively retired Memory Queue partitions."""

from __future__ import annotations

import hashlib
import json
import os
import re
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any
from uuid import uuid4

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
from ciao.os_support.folder_io import fsync_directory, open_directory_nofollow, read_all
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
_INTENT = re.compile(r"\.retirement-intent-[0-9a-f]{64}")
_TRANSACTION = re.compile(r"[0-9a-f]{32}")
_REGISTRY_DIGEST = re.compile(r"[0-9a-f]{64}")
_WITNESS_FIELD = "_memory_queue_retirement"


@dataclass(frozen=True, slots=True)
class RetiredQueueSweep:
    archived: int = 0
    purged: int = 0
    deferred: int = 0
    registry_verified: bool = False


@dataclass(frozen=True, slots=True)
class RetirementReconciliation:
    confirmed: int = 0
    deferred: int = 0
    registry_verified: bool = False


@dataclass(frozen=True, slots=True, repr=False)
class _Registry:
    raw: bytes
    rows: list[dict[str, Any]]
    active: dict[str, str]
    witnesses: frozenset[str]


@dataclass(frozen=True, slots=True, repr=False)
class _RetirementIntent:
    lifetime_id: str
    transaction: str
    committed_registry_digest: str | None = None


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


def _registry_under_claim(owner: WorkspaceRegistryOwnership, runtime: int) -> _Registry:
    """Require a complete, persisted registry under the caller's stable claim."""
    if owner.closed:
        raise WorkspaceRegistryConflict("Workspace registry ownership has ended.")
    raw = _read_private(runtime, "workspaces.json", _MAX_REGISTRY_BYTES)
    if raw != owner.current:
        raise WorkspaceRegistryConflict("Workspace registry changed during queue maintenance.")
    return _parse_registry(raw)


def _parse_registry(raw: bytes) -> _Registry:
    if len(raw) > _MAX_REGISTRY_BYTES:
        raise ValueError("Workspace registry exceeds the maintenance limit.")
    parsed = json.loads(raw, object_pairs_hook=_unique_object)
    if not isinstance(parsed, list) or not parsed:
        raise ValueError("Memory Queue maintenance requires a complete workspace registry.")
    names: dict[str, str] = {}
    lifetimes: set[str] = set()
    witnesses: set[str] = set()
    for row in parsed:
        if not isinstance(row, dict):
            raise ValueError("Memory Queue maintenance requires a complete workspace registry.")
        name = row.get("name")
        lifetime = row.get("lifetime_id")
        if (
            not isinstance(name, str) or not name.strip() or name.casefold() in names
            or not isinstance(lifetime, str) or _LIFETIME.fullmatch(lifetime) is None
            or lifetime in lifetimes
        ):
            raise ValueError("Memory Queue maintenance requires unique persisted workspace identities.")
        names[name.casefold()] = lifetime
        lifetimes.add(lifetime)
        if _WITNESS_FIELD in row:
            witness = row[_WITNESS_FIELD]
            if (
                not isinstance(witness, str) or _TRANSACTION.fullmatch(witness) is None
                or witness in witnesses
            ):
                raise ValueError("Invalid Memory Queue retirement witness in the registry.")
            witnesses.add(witness)
    return _Registry(raw, parsed, names, frozenset(witnesses))


@contextmanager
def _verified_registry(runtime: Path) -> Iterator[tuple[int, WorkspaceRegistryOwnership, _Registry]]:
    with _runtime_dir(runtime) as directory:
        # The generic lock reads the registry on entry. Reject unsafe or
        # unreadable paths first, then re-read under the claim for authority.
        _read_private(directory, "workspaces.json", _MAX_REGISTRY_BYTES)
        with acquire_registry_at(runtime) as owner:
            yield directory, owner, _registry_under_claim(owner, directory)


@contextmanager
def _locked_root(runtime: int) -> Iterator[int]:
    with _private_dir_at(runtime, _DIR) as root:
        lock_exclusive(root)
        _discard_staging(root)
        yield root


def _receipt_name(lifetime_id: str) -> str:
    return f".retired-{_partition_name(lifetime_id).removeprefix('ws-')}"


def _intent_name(lifetime_id: str) -> str:
    return f".retirement-intent-{_partition_name(lifetime_id).removeprefix('ws-')}"


def _read_intent(root: int, name: str) -> _RetirementIntent:
    data = _read_private(root, name, _MAX_RECEIPT_BYTES)
    row = json.loads(data, object_pairs_hook=_unique_object)
    if not isinstance(row, dict) or set(row) != {
        "schema_version", "lifetime_id", "transaction", "committed_registry_digest",
    }:
        raise ValueError("Invalid Memory Queue retirement intent.")
    version, lifetime = row["schema_version"], row["lifetime_id"]
    transaction, digest = row["transaction"], row["committed_registry_digest"]
    if (
        type(version) is not int or version != 1
        or not isinstance(lifetime, str) or _LIFETIME.fullmatch(lifetime) is None
        or _intent_name(lifetime) != name
        or not isinstance(transaction, str) or _TRANSACTION.fullmatch(transaction) is None
        or (digest is not None and (
            not isinstance(digest, str) or _REGISTRY_DIGEST.fullmatch(digest) is None
        ))
    ):
        raise ValueError("Invalid Memory Queue retirement intent identity.")
    return _RetirementIntent(lifetime, transaction, digest)


def _write_intent(root: int, intent: _RetirementIntent) -> None:
    data = json.dumps({
        "schema_version": 1,
        "lifetime_id": intent.lifetime_id,
        "transaction": intent.transaction,
        "committed_registry_digest": intent.committed_registry_digest,
    }).encode()
    _atomic_replace(root, _intent_name(intent.lifetime_id), data)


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
    _before: bytes
    _intent: _RetirementIntent

    def commit_registry(self, payload: bytes) -> bytes:
        """Commit the final unregister replacement with its unique durable witness."""
        after = _parse_registry(payload)
        with _runtime_dir(Path(self._owner.key)) as runtime:
            before = _registry_under_claim(self._owner, runtime)
            if before.raw != self._before or after.active != {
                name: lifetime for name, lifetime in before.active.items()
                if lifetime != self._intent.lifetime_id
            } or after.witnesses:
                raise WorkspaceRegistryConflict("Registry no longer matches the prepared retirement.")
            # The opaque field is part of the same registry replacement as
            # unregister. Rewriting identical workspace rows cannot imitate it.
            after.rows[0][_WITNESS_FIELD] = self._intent.transaction
            witnessed = (json.dumps(after.rows, indent=2) + "\n").encode()
            if len(witnessed) > _MAX_REGISTRY_BYTES:
                raise ValueError("Witnessed workspace registry exceeds the maintenance limit.")
            with _locked_root(runtime) as root:
                intent = self._intent
                if _read_intent(root, _intent_name(intent.lifetime_id)) != intent:
                    raise WorkspaceRegistryConflict("Prepared Memory Queue retirement changed.")
                _write_intent(root, _RetirementIntent(
                    intent.lifetime_id, intent.transaction, hashlib.sha256(witnessed).hexdigest(),
                ))
                self._owner.replace(witnessed, expected=before.raw)
                fsync_directory(runtime)
            return witnessed


def prepare_queue_retirement(
    owner: WorkspaceRegistryOwnership, workspace: WorkspaceConfig,
) -> _PreparedQueueRetirement | None:
    """Persist an intent for a live queue before the archive transaction unregisters it."""
    with _runtime_dir(Path(owner.key)) as runtime:
        before = _registry_under_claim(owner, runtime)
        lifetime = workspace.lifetime_id
        if not workspace._lifetime_persisted or before.active.get(workspace.name.casefold()) != lifetime:
            raise WorkspaceRegistryConflict("Cannot establish Memory Queue retirement identity.")
        try:
            with _locked_root(runtime) as root:
                with _private_dir_at(root, _partition_name(lifetime)):
                    pass  # never create an absent queue on retirement
                intent = _RetirementIntent(lifetime, uuid4().hex)
                _write_intent(root, intent)
        except FileNotFoundError:
            return None
    return _PreparedQueueRetirement(owner, before.raw, intent)


def _reconcile_intents(
    root: int, registry: _Registry, *, require_current_witness: bool = False,
) -> tuple[int, int]:
    confirmed = deferred = 0
    active = frozenset(registry.active.values())
    digest = hashlib.sha256(registry.raw).hexdigest()
    for name in sorted(os.listdir(root)):
        if _INTENT.fullmatch(name) is None:
            continue
        witnessed = False
        try:
            intent = _read_intent(root, name)
            lifetime = intent.lifetime_id
            if lifetime not in active:
                witnessed = intent.transaction in registry.witnesses and intent.committed_registry_digest == digest
                if not witnessed:
                    deferred += 1
                    continue
                with _private_dir_at(root, _partition_name(lifetime)):
                    pass
                receipt = _receipt_name(lifetime)
                try:
                    _read_receipt(root, receipt)
                except FileNotFoundError:
                    data = json.dumps({"schema_version": 1, "lifetime_id": lifetime}).encode()
                    _atomic_replace(root, receipt, data)
                    confirmed += 1
            # A fresh registry claim sees the lifetime still active only if
            # unregistration was not committed or was compensated. Neither
            # case may leave an intent available for a later transaction.
            os.unlink(name, dir_fd=root)
            fsync_directory(root)
        except (OSError, ValueError, RecursionError):
            if witnessed and require_current_witness:
                raise WorkspaceRegistryConflict("Could not preserve a witnessed Memory Queue retirement.") from None
            deferred += 1
    return confirmed, deferred


def reconcile_queue_retirements(runtime: Path) -> RetirementReconciliation:
    """Finalize only witnessed commits under a fresh registry claim."""
    try:
        with _verified_registry(runtime) as (directory, _, registry):
            try:
                with _locked_root(directory) as root:
                    confirmed, deferred = _reconcile_intents(root, registry)
            except FileNotFoundError:
                return RetirementReconciliation(registry_verified=True)
            return RetirementReconciliation(confirmed, deferred, registry_verified=True)
    except (OSError, ValueError, WorkspaceRegistryConflict, RecursionError):
        return RetirementReconciliation(deferred=1)


@contextmanager
def claim_registry_after_queue_reconciliation(runtime: Path) -> Iterator[WorkspaceRegistryOwnership]:
    """Reconcile under the fresh claim that will perform the next registry edit."""
    with _verified_registry(runtime) as (directory, owner, registry):
        try:
            with _locked_root(directory) as root:
                _reconcile_intents(root, registry, require_current_witness=True)
        except FileNotFoundError:
            pass
        yield owner


def sweep_retired_queues(
    runtime: Path, *, clock: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> RetiredQueueSweep:
    """Sweep only positively identified retired partitions; return counts, never content."""
    now = utc_time(clock())
    try:
        with _verified_registry(runtime) as (directory, _, registry):
            return _sweep_retired_partitions(directory, registry, now)
    except (OSError, ValueError, WorkspaceRegistryConflict, RecursionError):
        return RetiredQueueSweep(deferred=1)


def _sweep_retired_partitions(runtime: int, registry: _Registry, now: datetime) -> RetiredQueueSweep:
    archived = purged = deferred = 0
    active = frozenset(registry.active.values())
    try:
        with _locked_root(runtime) as root:
            _, deferred = _reconcile_intents(root, registry)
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
                        for completed in CaptureStore._sweep_partition(
                            directory, lifetime, now, wake_snoozes=False,
                        ):
                            archived += completed.archived
                            purged += completed.purged
                except (OSError, ValueError, RecursionError):
                    deferred += 1
    except FileNotFoundError:
        pass
    except OSError:
        deferred += 1
    return RetiredQueueSweep(archived, purged, deferred, registry_verified=True)
