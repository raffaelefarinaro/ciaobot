"""Engine-only retention for registered and positively retired Memory Queues."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import ExitStack, asynccontextmanager, contextmanager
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
from ciao.memory_queue_intake import registered_queue
from ciao.memory_queue_review import utc_time
from ciao.os_support.files import acl_blob_names_other_principals, descriptor_posix_acl_blob
from ciao.os_support.folder_io import fsync_directory, open_directory_nofollow, read_all
from ciao.os_support.locks import lock_exclusive
from ciao.os_support.private import is_private_descriptor_strict
from ciao.workspaces import QUEUE_RETIREMENT_WITNESS, WorkspaceRegistryConflict, acquire_registry_at

if TYPE_CHECKING:
    from ciao.config import CiaoConfig, WorkspaceConfig
    from ciao.workspaces import WorkspaceRegistryOwnership

_MAX_REGISTRY_BYTES = 2 * 1024 * 1024
_MAX_RECEIPT_BYTES = 1024
_LIFETIME = re.compile(r"[A-Za-z0-9_-]{1,512}")
_RETIRED = re.compile(r"\.retired-[0-9a-f]{64}")
_INTENT = re.compile(r"\.retirement-intent-[0-9a-f]{64}")
_TRANSACTION = re.compile(r"[0-9a-f]{32}")
_REGISTRY_DIGEST = re.compile(r"[0-9a-f]{64}")
_SWEEP_INTERVAL_SECONDS = 60 * 60
logger = logging.getLogger(__name__)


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
class _RetirementRecord:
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
        if QUEUE_RETIREMENT_WITNESS in row:
            witness = row[QUEUE_RETIREMENT_WITNESS]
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


def _read_record(root: int, name: str, *, retired: bool = False) -> _RetirementRecord:
    data = _read_private(root, name, _MAX_RECEIPT_BYTES)
    row = json.loads(data, object_pairs_hook=_unique_object)
    if not isinstance(row, dict) or set(row) != {
        "schema_version", "lifetime_id", "transaction", "committed_registry_digest",
    }:
        raise ValueError("Invalid Memory Queue retirement record.")
    version, lifetime = row["schema_version"], row["lifetime_id"]
    transaction, digest = row["transaction"], row["committed_registry_digest"]
    if (
        type(version) is not int or version != (2 if retired else 1)
        or not isinstance(lifetime, str) or _LIFETIME.fullmatch(lifetime) is None
        or (_receipt_name(lifetime) if retired else _intent_name(lifetime)) != name
        or not isinstance(transaction, str) or _TRANSACTION.fullmatch(transaction) is None
        or (retired and digest is None)
        or (digest is not None and (
            not isinstance(digest, str) or _REGISTRY_DIGEST.fullmatch(digest) is None
        ))
    ):
        raise ValueError("Invalid Memory Queue retirement record identity.")
    return _RetirementRecord(lifetime, transaction, digest)


def _write_record(root: int, record: _RetirementRecord, *, retired: bool = False) -> None:
    data = json.dumps({
        "schema_version": 2 if retired else 1,
        "lifetime_id": record.lifetime_id,
        "transaction": record.transaction,
        "committed_registry_digest": record.committed_registry_digest,
    }).encode()
    name = _receipt_name(record.lifetime_id) if retired else _intent_name(record.lifetime_id)
    _atomic_replace(root, name, data)


@dataclass(frozen=True, slots=True, repr=False)
class PreparedQueueRetirement:
    _owner: WorkspaceRegistryOwnership
    _before: bytes
    _intent: _RetirementRecord

    def commit_registry(
        self, payload: bytes, *, owner: WorkspaceRegistryOwnership, expected: bytes | None,
    ) -> bytes:
        """Commit the final unregister replacement with its unique durable witness."""
        if owner is not self._owner or expected != self._before:
            raise WorkspaceRegistryConflict("Registry no longer matches the prepared retirement.")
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
            after.rows[0][QUEUE_RETIREMENT_WITNESS] = self._intent.transaction
            witnessed = (json.dumps(after.rows, indent=2) + "\n").encode()
            if len(witnessed) > _MAX_REGISTRY_BYTES:
                raise ValueError("Witnessed workspace registry exceeds the maintenance limit.")
            self._owner.preserve_queue_retirements(expected=before.raw)
            with _locked_root(runtime) as root:
                intent = self._intent
                with _private_dir_at(root, _partition_name(intent.lifetime_id)):
                    pass
                if _read_record(root, _intent_name(intent.lifetime_id)) != intent:
                    raise WorkspaceRegistryConflict("Prepared Memory Queue retirement changed.")
                _write_record(root, _RetirementRecord(
                    intent.lifetime_id, intent.transaction, hashlib.sha256(witnessed).hexdigest(),
                ))
                self._owner._replace(witnessed, expected=before.raw)
                try:
                    fsync_directory(runtime)
                except OSError:
                    # The rename already committed the archive in the running
                    # engine. Recovery will flush it before publishing proof.
                    logger.warning("Memory Queue retirement registry flush deferred", exc_info=True)
            return witnessed


def prepare_queue_retirement(
    owner: WorkspaceRegistryOwnership, workspace: WorkspaceConfig,
) -> PreparedQueueRetirement | None:
    """Persist an intent for a live queue before the archive transaction unregisters it."""
    if not workspace._lifetime_persisted:
        return None
    if owner.closed:
        raise WorkspaceRegistryConflict("Workspace registry ownership has ended.")
    lifetime = workspace.lifetime_id
    with _runtime_dir(Path(owner.key)) as runtime, ExitStack() as opened:
        try:
            root = opened.enter_context(_private_dir_at(runtime, _DIR))
            lock_exclusive(root)
            opened.enter_context(_private_dir_at(root, _partition_name(lifetime)))
        except FileNotFoundError:
            return None
        _discard_staging(root)
        before = _registry_under_claim(owner, runtime)
        if before.active.get(workspace.name.casefold()) != lifetime:
            raise WorkspaceRegistryConflict("Cannot establish Memory Queue retirement identity.")
        intent = _RetirementRecord(lifetime, uuid4().hex)
        _write_record(root, intent)
    return PreparedQueueRetirement(owner, before.raw, intent)


def _reconcile_intents(
    runtime: int, root: int, registry: _Registry, *, discard_active: bool = True,
) -> tuple[int, int]:
    confirmed = deferred = 0
    active = frozenset(registry.active.values())
    digest = hashlib.sha256(registry.raw).hexdigest()
    for name in sorted(os.listdir(root)):
        if _INTENT.fullmatch(name) is None:
            continue
        try:
            intent = _read_record(root, name)
            lifetime = intent.lifetime_id
            if lifetime in active and not discard_active:
                continue
            if lifetime not in active:
                witnessed = intent.transaction in registry.witnesses and intent.committed_registry_digest == digest
                if not witnessed:
                    deferred += 1
                    continue
                with _private_dir_at(root, _partition_name(lifetime)):
                    pass
                receipt = _receipt_name(lifetime)
                try:
                    prior = _read_record(root, receipt, retired=True)
                except FileNotFoundError:
                    # A crashed owner may have replaced workspaces.json but
                    # not flushed its directory yet. Publish proof only once
                    # that observed, still-locked registry commit is durable.
                    fsync_directory(runtime)
                    _write_record(root, intent, retired=True)
                    confirmed += 1
                else:
                    if prior != intent:
                        raise ValueError("Retirement intent and receipt name different transactions.")
            # A fresh registry claim sees the lifetime still active only if
            # unregistration was not committed or was compensated. Neither
            # case may leave an intent available for a later transaction.
            os.unlink(name, dir_fd=root)
            fsync_directory(root)
        except (OSError, ValueError, RecursionError):
            deferred += 1
    return confirmed, deferred


def _unaccounted_witnesses(root: int, registry: _Registry) -> frozenset[str]:
    if not registry.witnesses:
        return frozenset()
    active = frozenset(registry.active.values())
    digest = hashlib.sha256(registry.raw).hexdigest()
    accounted: set[str] = set()
    ambiguous: set[str] = set()
    for name in os.listdir(root):
        if _RETIRED.fullmatch(name) is None:
            continue
        try:
            receipt = _read_record(root, name, retired=True)
        except (OSError, ValueError, RecursionError):
            continue
        if (
            receipt.lifetime_id in active or receipt.transaction not in registry.witnesses
            or receipt.committed_registry_digest != digest
        ):
            continue
        if receipt.transaction in accounted:
            ambiguous.add(receipt.transaction)
        accounted.add(receipt.transaction)
    return (registry.witnesses - accounted) | ambiguous


def _require_accounted_witnesses(root: int, registry: _Registry) -> None:
    if _unaccounted_witnesses(root, registry):
        raise WorkspaceRegistryConflict("Could not preserve a witnessed Memory Queue retirement.")
    if registry.witnesses:
        # A prior receipt rename may be visible before its own directory
        # flush. Seal it before allowing a writer to remove the witness.
        fsync_directory(root)


def preserve_retirement_witnesses(owner: WorkspaceRegistryOwnership, *, reconcile: bool) -> None:
    """Guard a registry replacement without reacquiring its caller's claim."""
    try:
        with _runtime_dir(Path(owner.key)) as runtime:
            registry = _registry_under_claim(owner, runtime)
            if not registry.witnesses:
                return
            with _locked_root(runtime) as root:
                if reconcile:
                    _reconcile_intents(runtime, root, registry, discard_active=False)
                _require_accounted_witnesses(root, registry)
    except (OSError, ValueError, RecursionError) as exc:
        raise WorkspaceRegistryConflict("Could not preserve a witnessed Memory Queue retirement.") from exc


def reconcile_queue_retirements(runtime: Path) -> RetirementReconciliation:
    """Finalize only witnessed commits under a fresh registry claim."""
    try:
        with _verified_registry(runtime) as (directory, _, registry):
            try:
                with _locked_root(directory) as root:
                    confirmed, deferred = _reconcile_intents(directory, root, registry)
                    deferred = max(deferred, len(_unaccounted_witnesses(root, registry)))
            except FileNotFoundError:
                return RetirementReconciliation(deferred=len(registry.witnesses), registry_verified=True)
            return RetirementReconciliation(confirmed, deferred, registry_verified=True)
    except (OSError, ValueError, WorkspaceRegistryConflict, RecursionError):
        return RetirementReconciliation(deferred=1)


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


@asynccontextmanager
async def queue_maintenance(
    runtime: Path, *, enabled: bool, active_config: CiaoConfig | None = None,
) -> AsyncIterator[None]:
    """Run retention at serving startup and periodically until engine shutdown."""
    if not enabled:
        yield
        return
    stop = asyncio.Event()

    async def run() -> None:
        while not stop.is_set():
            if active_config is not None:
                try:
                    await asyncio.to_thread(sweep_active_queues, active_config)
                except Exception:
                    logger.exception("Active Memory Queue sweep failed")
            try:
                result = await asyncio.to_thread(sweep_retired_queues, runtime)
                if result.archived or result.purged or result.deferred:
                    logger.info(
                        "Retired Memory Queue sweep: archived=%d purged=%d deferred=%d",
                        result.archived, result.purged, result.deferred,
                    )
            except Exception:
                logger.exception("Retired Memory Queue sweep failed")
            try:
                await asyncio.wait_for(stop.wait(), timeout=_SWEEP_INTERVAL_SECONDS)
            except TimeoutError:
                pass

    worker = asyncio.create_task(run())
    try:
        yield
    finally:
        stop.set()
        await worker


def sweep_active_queues(config: CiaoConfig) -> None:
    from ciao.file_kernel import QueueLockError
    from ciao.fts_search import ConnectedWorkspaceChanged
    from ciao.memory_queue_external_care import prune_care_checkpoint
    from ciao.shared_brain_review import enabled_links, rotation_key

    for workspace in tuple(config.workspaces.values()):
        if not workspace._lifetime_persisted:
            continue
        try:
            with registered_queue(config, workspace) as store:
                current = config.workspace(workspace.name)
                assert current is not None
                keep = {
                    rotation_key(current.name, link) for link in enabled_links(current)
                }
                try:
                    prune_care_checkpoint(config, current, keep)
                except (OSError, ValueError, ConnectedWorkspaceChanged, QueueLockError) as exc:
                    logger.warning("Care checkpoint cleanup unavailable (%s)", type(exc).__name__)
                store.sweep(enabled_external_keys=keep)
        except (OSError, ValueError, RecursionError, WorkspaceRegistryConflict) as exc:
            logger.warning("Active Memory Queue sweep unavailable (%s)", type(exc).__name__)


def _sweep_retired_partitions(runtime: int, registry: _Registry, now: datetime) -> RetiredQueueSweep:
    archived = purged = deferred = 0
    active = frozenset(registry.active.values())
    try:
        with _locked_root(runtime) as root:
            _, deferred = _reconcile_intents(runtime, root, registry)
            unresolved = _unaccounted_witnesses(root, registry)
            if unresolved:
                return RetiredQueueSweep(deferred=max(deferred, len(unresolved)), registry_verified=True)
            if registry.witnesses:
                fsync_directory(root)
            for name in sorted(os.listdir(root)):
                if _RETIRED.fullmatch(name) is None:
                    continue
                try:
                    lifetime = _read_record(root, name, retired=True).lifetime_id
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
        deferred = max(deferred, len(registry.witnesses))
    except OSError:
        deferred += 1
    return RetiredQueueSweep(archived, purged, deferred, registry_verified=True)
