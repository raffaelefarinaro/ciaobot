from __future__ import annotations

import asyncio
import hashlib
import json
import os
import subprocess
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from ciao import memory_queue_maintenance
from ciao.config import WorkspaceConfig
from ciao.memory_queue_capture import CaptureStore, ModelRoute, SourceRef, run_extraction
from ciao.memory_queue_maintenance import (
    prepare_queue_retirement,
    reconcile_queue_retirements,
    sweep_retired_queues,
)
from ciao.workspaces import WorkspaceRegistryConflict, acquire_registry_at
from tests.test_workspace_archive import _config as workspace_config


class Clock:
    now = datetime(2026, 1, 1, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.now


def workspace(lifetime: str, *, name: str = "same-name") -> WorkspaceConfig:
    return WorkspaceConfig(
        name=name, vault_root=name, lifetime_id=lifetime, _lifetime_persisted=True,
    )


def registry(*workspaces: WorkspaceConfig) -> bytes:
    return json.dumps([{"name": item.name, "lifetime_id": item.lifetime_id} for item in workspaces]).encode()


def write_registry(runtime: Path, payload: bytes) -> None:
    with acquire_registry_at(runtime) as owner:
        owner.replace(payload, expected=owner.current)


async def stage(
    store: CaptureStore, owner: WorkspaceConfig, event_id: str,
    *, explicit: bool = False, conflicting: bool = False,
) -> tuple[SourceRef, str]:
    route = ModelRoute(provider="opencode", model="fixture/model")
    source = SourceRef(
        workspace_lifetime_id=owner.lifetime_id, kind="chat_archive", source_id="chat", event_id=event_id,
    )
    store.capture(source, route, "synthetic evidence", private=False,
                  explicit=explicit, conflicting=conflicting)

    async def fake(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        return '{"proposals":[{"statement":"Review detail.","basis":"observed"}]}'

    assert await run_extraction(store, source.capture_id, {route: fake}) == "proposed"
    return source, store.get(source.capture_id).proposals[0].id


@pytest.mark.asyncio
async def test_maintenance_sweeps_at_start_and_repeats_until_shutdown(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = Clock()
    old = workspace("old")
    store = CaptureStore(tmp_path, old, clock=clock)
    source, proposal_id = await stage(store, old, "event")
    store.record_care_review(proposal_id, expected_revision=1, run_id="care", result="low_value",
                             finished_at=clock.now)
    retire(tmp_path, old, workspace("keep", name="primary"))
    clock.now += timedelta(days=7)
    observed = asyncio.Queue()
    loop = asyncio.get_running_loop()

    def sweep(runtime: Path):
        result = sweep_retired_queues(runtime, clock=clock)
        loop.call_soon_threadsafe(observed.put_nowait, result)
        return result

    monkeypatch.setattr(memory_queue_maintenance, "sweep_retired_queues", sweep)
    monkeypatch.setattr(memory_queue_maintenance, "_SWEEP_INTERVAL_SECONDS", 0.01)
    async with memory_queue_maintenance.queue_maintenance(tmp_path, enabled=True):
        assert (await asyncio.wait_for(observed.get(), 2)).archived == 1
        assert (await asyncio.wait_for(observed.get(), 2)).archived == 0
    assert store.get(source.capture_id).proposals[0].status == "archived"
    while not observed.empty():
        observed.get_nowait()
    async with memory_queue_maintenance.queue_maintenance(tmp_path, enabled=False):
        await asyncio.sleep(0.03)
        assert observed.empty()


@pytest.mark.asyncio
async def test_serving_maintenance_purges_active_archived_detail(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    config = workspace_config(tmp_path)
    config.persist_workspace_registry()
    owner = config.workspace("work")
    assert owner is not None
    clock = Clock()
    clock.now = datetime.now(UTC) - timedelta(days=38)
    store = CaptureStore(config.state_path.parent, owner, clock=clock)
    source, proposal_id = await stage(store, owner, "event")
    store.record_care_review(proposal_id, expected_revision=1, run_id="care", result="low_value",
                             finished_at=clock.now)
    clock.now += timedelta(days=7)
    assert store.sweep().archived == 1
    startup_swept = asyncio.Event()
    loop = asyncio.get_running_loop()

    def retired_sweep(runtime: Path):
        loop.call_soon_threadsafe(startup_swept.set)
        return memory_queue_maintenance.RetiredQueueSweep()

    monkeypatch.setattr(memory_queue_maintenance, "sweep_retired_queues", retired_sweep)
    async with memory_queue_maintenance.queue_maintenance(
        config.state_path.parent, enabled=True, active_config=config,
    ):
        await asyncio.wait_for(startup_swept.wait(), timeout=2)
    item, = store.get(source.capture_id).proposals
    assert (item.id, item.status, item.statement, item.evidence_ids) == (proposal_id, "purged", None, ())


def retire(runtime: Path, before: WorkspaceConfig, retained: WorkspaceConfig) -> None:
    write_registry(runtime, registry(before, retained))
    with acquire_registry_at(runtime) as owner:
        retirement = prepare_queue_retirement(owner, before)
        assert retirement is not None
        retirement.commit_registry(registry(retained), owner=owner, expected=owner.current)
    assert reconcile_queue_retirements(runtime).confirmed == 1


@pytest.mark.asyncio
async def test_retired_partition_ages_without_becoming_visible_to_same_name_restore(tmp_path: Path) -> None:
    clock = Clock()
    old, replacement = workspace("old"), workspace("new")
    primary = workspace("keep", name="primary")
    old_store = CaptureStore(tmp_path, old, clock=clock)
    new_store = CaptureStore(tmp_path, replacement, clock=clock)
    eligible, proposal_id = await stage(old_store, old, "event")
    old_store.record_care_review(proposal_id, expected_revision=1, run_id="care", result="low_value",
                                 finished_at=clock.now)
    retire(tmp_path, old, primary)
    write_registry(tmp_path, registry(primary, replacement))
    new, new_id = await stage(new_store, replacement, "event")
    new_store.record_care_review(new_id, expected_revision=1, run_id="new-care", result="low_value",
                                 finished_at=clock.now)
    assert new.capture_id != eligible.capture_id
    assert {entry.source for group in new_store.groups() for entry in group.entries} == {new}
    with pytest.raises(FileNotFoundError):
        new_store.get(eligible.capture_id)

    clock.now += timedelta(days=7, seconds=-1)
    assert sweep_retired_queues(tmp_path, clock=clock).archived == 0
    clock.now += timedelta(seconds=1)
    assert sweep_retired_queues(tmp_path, clock=clock).archived == 1
    clock.now += timedelta(days=30, seconds=-1)
    assert sweep_retired_queues(tmp_path, clock=clock).purged == 0
    assert old_store.get(eligible.capture_id).proposals[0].statement == "Review detail."
    clock.now += timedelta(seconds=1)
    assert sweep_retired_queues(tmp_path, clock=clock).purged == 1
    assert sweep_retired_queues(tmp_path, clock=clock).purged == 0
    assert old_store.get(eligible.capture_id).proposals[0].statement is None
    assert new_store.get(new.capture_id).proposals[0].status == "pending"


@pytest.mark.asyncio
async def test_retired_maintenance_keeps_protected_items_and_review_records(tmp_path: Path) -> None:
    clock = Clock()
    old = workspace("old")
    store = CaptureStore(tmp_path, old, clock=clock)
    explicit, explicit_id = await stage(store, old, "explicit", explicit=True)
    conflict, conflict_id = await stage(store, old, "conflict", conflicting=True)
    for proposal_id in (explicit_id, conflict_id):
        store.record_care_review(proposal_id, expected_revision=1, run_id="care", result="low_value",
                                 finished_at=clock.now)
    snooze, snooze_id = await stage(store, old, "snoozed")
    store.review(snooze_id, expected_revision=1, action="snooze",
                 snoozed_until=clock.now + timedelta(days=1))
    approved, approved_id = await stage(store, old, "approved")
    store.review(approved_id, expected_revision=1, action="approve")
    applied, applied_id = await stage(store, old, "applied")
    store.review(applied_id, expected_revision=1, action="approve")
    store.record_applied(applied_id, expected_revision=2)
    no_review, _ = await stage(store, old, "no-care")
    kept = [explicit, conflict, snooze, approved, applied, no_review]
    before = [store.get(source.capture_id) for source in kept]
    retire(tmp_path, old, workspace("keep", name="primary"))

    clock.now += timedelta(days=100)
    result = sweep_retired_queues(tmp_path, clock=clock)
    assert (result.archived, result.purged) == (0, 0)
    assert [store.get(source.capture_id) for source in kept] == before


@pytest.mark.asyncio
async def test_requires_positive_retirement_and_trustworthy_current_registry(tmp_path: Path) -> None:
    clock = Clock()
    old, replacement = workspace("old"), workspace("new")
    store = CaptureStore(tmp_path, old, clock=clock)
    source, proposal_id = await stage(store, old, "event")
    store.record_care_review(proposal_id, expected_revision=1, run_id="care", result="low_value",
                             finished_at=clock.now)
    clock.now += timedelta(days=10)
    primary = workspace("keep", name="primary")
    write_registry(tmp_path, registry(primary, replacement))
    assert sweep_retired_queues(tmp_path, clock=clock).archived == 0
    assert store.get(source.capture_id).proposals[0].status == "pending"

    write_registry(tmp_path, registry(old, primary))
    await stage(CaptureStore(tmp_path, replacement, clock=clock), replacement, "other")
    with acquire_registry_at(tmp_path) as owner:
        with pytest.raises(WorkspaceRegistryConflict, match="retirement identity"):
            prepare_queue_retirement(owner, replacement)
        pending = prepare_queue_retirement(owner, old)
        assert pending is not None
        assert reconcile_queue_retirements(tmp_path).deferred == 1  # archive still owns the registry
    with pytest.raises(WorkspaceRegistryConflict, match="ownership"):
        pending.commit_registry(registry(primary), owner=owner, expected=owner.current)
    retire(tmp_path, old, primary)
    assert sweep_retired_queues(tmp_path, clock=clock).archived == 1
    clock.now += timedelta(days=31)
    for uncertain in (b"", b"[]", b"broken", b'[{"name":"unknown"}]'):
        write_registry(tmp_path, uncertain)
        skipped = sweep_retired_queues(tmp_path, clock=clock)
        assert skipped.purged == 0 and skipped.deferred == 1 and not skipped.registry_verified
        assert store.get(source.capture_id).proposals[0].statement == "Review detail."
    write_registry(tmp_path, registry(old, primary))
    assert sweep_retired_queues(tmp_path, clock=clock).purged == 0
    assert store.get(source.capture_id).proposals[0].status == "archived"


@pytest.mark.asyncio
async def test_malformed_retired_receipt_or_partition_prevents_purge(tmp_path: Path) -> None:
    clock = Clock()
    old = workspace("old")
    store = CaptureStore(tmp_path, old, clock=clock)
    good, proposal_id = await stage(store, old, "good")
    other, _ = await stage(store, old, "corrupt")
    assert good.capture_id < other.capture_id  # validation must catch corruption after an eligible row
    store.record_care_review(proposal_id, expected_revision=1, run_id="care", result="low_value",
                             finished_at=clock.now)
    retire(tmp_path, old, workspace("keep", name="primary"))
    clock.now += timedelta(days=7)
    assert sweep_retired_queues(tmp_path, clock=clock).archived == 1
    clock.now += timedelta(days=30)

    digest = hashlib.sha256(b"old").hexdigest()
    root = tmp_path / "memory-queue"
    marker = root / f".retired-{digest}"
    receipt = marker.read_bytes()
    marker.write_bytes(receipt.replace(b'"old"', b'"new"'))
    assert sweep_retired_queues(tmp_path, clock=clock).purged == 0
    assert store.get(good.capture_id).proposals[0].statement == "Review detail."
    external = tmp_path / "unrelated"
    external.write_bytes(receipt)
    external.chmod(0o600)
    marker.unlink()
    marker.symlink_to(external)
    assert sweep_retired_queues(tmp_path, clock=clock).purged == 0
    assert external.read_bytes() == receipt
    assert store.get(good.capture_id).proposals[0].statement == "Review detail."
    marker.unlink()
    marker.write_bytes(receipt)
    marker.chmod(0o600)
    (root / f"ws-{digest}" / f"{other.capture_id}.json").write_text("corrupt")
    assert sweep_retired_queues(tmp_path, clock=clock).purged == 0
    assert store.get(good.capture_id).proposals[0].statement == "Review detail."


@pytest.mark.parametrize("interruption", ["commit", "rollback", "restore"])
@pytest.mark.asyncio
async def test_recovers_after_registry_commit_only_if_transaction_was_not_rolled_back(
    tmp_path: Path, interruption: str,
) -> None:
    clock = Clock()
    old = workspace("old")
    primary = workspace("keep", name="primary")
    store = CaptureStore(tmp_path, old, clock=clock)
    source, proposal_id = await stage(store, old, "event")
    store.record_care_review(proposal_id, expected_revision=1, run_id="care", result="low_value",
                             finished_at=clock.now)
    write_registry(tmp_path, registry(old, primary))

    child = subprocess.run([sys.executable, "-c", """
import os
import sys
from pathlib import Path
from ciao.config import WorkspaceConfig
from ciao.memory_queue_maintenance import prepare_queue_retirement, reconcile_queue_retirements
from ciao.workspaces import acquire_registry_at

runtime = Path(sys.argv[1])
workspace = WorkspaceConfig(name="same-name", vault_root="same-name", lifetime_id="old",
                            _lifetime_persisted=True)
with acquire_registry_at(runtime) as owner:
    original = owner.current
    prepared = prepare_queue_retirement(owner, workspace)
    prepared.commit_registry(sys.argv[2].encode(), owner=owner, expected=owner.current)
    if sys.argv[3] == "rollback":
        assert reconcile_queue_retirements(runtime).deferred == 1
        owner._replace(original, expected=owner.current)
    os._exit(17)
""", str(tmp_path), registry(primary).decode(), interruption],
        check=False, timeout=10,
    )
    assert child.returncode == 17
    root = tmp_path / "memory-queue"
    assert len(list(root.glob(".retirement-intent-*"))) == 1
    assert list(root.glob(".retired-*")) == []

    clock.now += timedelta(days=7)
    if interruption == "rollback":
        assert sweep_retired_queues(tmp_path, clock=clock).archived == 0
        assert list(root.glob(".retirement-intent-*")) == []
        # Even the same post-archive workspace rows, written by an unrelated
        # transaction, cannot promote the rolled-back intent.
        write_registry(tmp_path, registry(primary))
        assert sweep_retired_queues(tmp_path, clock=clock).archived == 0
        assert list(root.glob(".retired-*")) == []
        assert store.get(source.capture_id).proposals[0].statement == "Review detail."
    else:
        if interruption == "restore":
            replacement = workspace("replacement")
            # The next writer reconciles under the same claim as its edit,
            # before replacing the witnessed registry bytes.
            with acquire_registry_at(tmp_path) as owner:
                owner.replace(registry(primary, replacement), expected=owner.current)
            with pytest.raises(FileNotFoundError):
                CaptureStore(tmp_path, replacement, clock=clock).get(source.capture_id)
        assert sweep_retired_queues(tmp_path, clock=clock).archived == 1
        assert len(list(root.glob(".retired-*"))) == 1
        assert list(root.glob(".retirement-intent-*")) == []
        write_registry(tmp_path, registry(primary, workspace("replacement")))
        clock.now += timedelta(days=30)
        assert sweep_retired_queues(tmp_path, clock=clock).purged == 1
        assert store.get(source.capture_id).proposals[0].statement is None


@pytest.mark.asyncio
async def test_next_writer_preserves_witness_when_receipt_cannot_be_written(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    old = workspace("old")
    primary = workspace("keep", name="primary")
    await stage(CaptureStore(tmp_path, old, clock=Clock()), old, "event")
    write_registry(tmp_path, registry(old, primary))
    with acquire_registry_at(tmp_path) as owner:
        intent = prepare_queue_retirement(owner, old)
        assert intent is not None
        witnessed = intent.commit_registry(registry(primary), owner=owner, expected=owner.current)

    real_replace = memory_queue_maintenance._atomic_replace

    def fail_receipt(directory: int, name: str, data: bytes) -> None:
        if name.startswith(".retired-"):
            raise OSError("could not commit retirement receipt")
        real_replace(directory, name, data)

    with monkeypatch.context() as patcher:
        patcher.setattr(memory_queue_maintenance, "_atomic_replace", fail_receipt)
        with pytest.raises(WorkspaceRegistryConflict, match="preserve a witnessed"):
            write_registry(tmp_path, registry(primary, workspace("replacement")))
    assert (tmp_path / "workspaces.json").read_bytes() == witnessed
    write_registry(tmp_path, registry(primary, workspace("replacement")))


@pytest.mark.parametrize("receipt_state", ["missing", "wrong_transaction", "wrong_digest", "exact"])
@pytest.mark.asyncio
async def test_unreadable_intent_requires_an_exact_durable_receipt_before_registry_edit(
    tmp_path: Path, receipt_state: str,
) -> None:
    old, primary = workspace("old"), workspace("keep", name="primary")
    await stage(CaptureStore(tmp_path, old, clock=Clock()), old, "event")
    write_registry(tmp_path, registry(old, primary))
    with acquire_registry_at(tmp_path) as owner:
        prepared = prepare_queue_retirement(owner, old)
        assert prepared is not None
        witnessed = prepared.commit_registry(registry(primary), owner=owner, expected=owner.current)

    root = tmp_path / "memory-queue"
    digest = hashlib.sha256(b"old").hexdigest()
    intent = root / f".retirement-intent-{digest}"
    receipt = root / f".retired-{digest}"
    readable = intent.read_bytes()
    if receipt_state != "missing":
        assert reconcile_queue_retirements(tmp_path).confirmed == 1
        if receipt_state != "exact":
            record = json.loads(receipt.read_text())
            if receipt_state == "wrong_transaction":
                record["transaction"] = "0" * 32
            else:
                record["committed_registry_digest"] = "0" * 64
            receipt.write_text(json.dumps(record))
    intent.write_text("corrupt")
    intent.chmod(0o600)

    if receipt_state == "exact":
        write_registry(tmp_path, registry(primary, workspace("new")))
        assert receipt.is_file()
        return

    with pytest.raises(WorkspaceRegistryConflict, match="preserve a witnessed"):
        write_registry(tmp_path, registry(primary, workspace("new")))
    assert (tmp_path / "workspaces.json").read_bytes() == witnessed
    intent.write_bytes(readable)
    receipt.unlink(missing_ok=True)
    assert reconcile_queue_retirements(tmp_path).confirmed == 1
    write_registry(tmp_path, registry(primary, workspace("new")))


@pytest.mark.asyncio
async def test_second_retirement_cannot_replace_an_unaccounted_witness(tmp_path: Path) -> None:
    old, next_workspace = workspace("old"), workspace("next", name="next")
    primary = workspace("keep", name="primary")
    for item in (old, next_workspace):
        await stage(CaptureStore(tmp_path, item, clock=Clock()), item, "event")
    write_registry(tmp_path, registry(old, next_workspace, primary))
    with acquire_registry_at(tmp_path) as owner:
        prepared = prepare_queue_retirement(owner, old)
        assert prepared is not None
        witnessed = prepared.commit_registry(registry(next_workspace, primary), owner=owner, expected=owner.current)
    digest = hashlib.sha256(b"old").hexdigest()
    intent = tmp_path / "memory-queue" / f".retirement-intent-{digest}"
    readable = intent.read_bytes()
    intent.write_text("unreadable intent")

    with acquire_registry_at(tmp_path) as owner:
        prepared = prepare_queue_retirement(owner, next_workspace)
        assert prepared is not None
        with pytest.raises(WorkspaceRegistryConflict, match="preserve a witnessed"):
            prepared.commit_registry(registry(primary), owner=owner, expected=owner.current)
    assert (tmp_path / "workspaces.json").read_bytes() == witnessed
    intent.write_bytes(readable)
    with acquire_registry_at(tmp_path) as owner:
        prepared = prepare_queue_retirement(owner, next_workspace)
        assert prepared is not None
        prepared.commit_registry(registry(primary), owner=owner, expected=owner.current)
    assert reconcile_queue_retirements(tmp_path).confirmed == 1
    assert len(list((tmp_path / "memory-queue").glob(".retired-*"))) == 2


@pytest.mark.parametrize("position", ["before", "after"])
@pytest.mark.asyncio
async def test_registry_replace_crash_requires_observed_publication_and_durability(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, position: str,
) -> None:
    clock = Clock()
    old, primary = workspace("old"), workspace("keep", name="primary")
    store = CaptureStore(tmp_path, old, clock=clock)
    source, proposal_id = await stage(store, old, "event")
    store.record_care_review(proposal_id, expected_revision=1, run_id="care", result="low_value",
                             finished_at=clock.now)
    initial = registry(old, primary)
    write_registry(tmp_path, initial)
    child = subprocess.run([sys.executable, "-c", """
import os
import sys
from pathlib import Path
from ciao import workspaces
from ciao.config import WorkspaceConfig
from ciao.memory_queue_maintenance import prepare_queue_retirement

runtime = Path(sys.argv[1])
workspace = WorkspaceConfig(name="same-name", vault_root="same-name", lifetime_id="old",
                            _lifetime_persisted=True)
real_replace = workspaces.replace_file
def interrupt(source, target):
    if sys.argv[3] == "after":
        real_replace(source, target)
    os._exit(17)

with workspaces.acquire_registry_at(runtime) as owner:
    prepared = prepare_queue_retirement(owner, workspace)
    assert prepared is not None
    workspaces.replace_file = interrupt
    prepared.commit_registry(sys.argv[2].encode(), owner=owner, expected=owner.current)
""", str(tmp_path), registry(primary).decode(), position],
        check=False, timeout=10,
    )
    assert child.returncode == 17
    root = tmp_path / "memory-queue"
    assert list(root.glob(".retired-*")) == []
    assert len(list(root.glob(".retirement-intent-*"))) == 1
    clock.now += timedelta(days=7)
    if position == "before":
        assert (tmp_path / "workspaces.json").read_bytes() == initial
        assert sweep_retired_queues(tmp_path, clock=clock).archived == 0
        assert list(root.glob(".retired-*")) == []
        assert store.get(source.capture_id).proposals[0].status == "pending"
        return

    assert (tmp_path / "workspaces.json").read_bytes() != initial
    runtime_stat = tmp_path.stat()
    real_fsync = memory_queue_maintenance.fsync_directory
    real_replace = memory_queue_maintenance._atomic_replace
    events: list[str] = []

    def flush_runtime(fd: int) -> None:
        real_fsync(fd)
        if os.path.samestat(os.fstat(fd), runtime_stat):
            events.append("registry directory flushed")

    def fail_runtime_flush(fd: int) -> None:
        if os.path.samestat(os.fstat(fd), runtime_stat):
            raise OSError("simulated registry directory fsync error")
        real_fsync(fd)

    def check_receipt_publish(fd: int, name: str, data: bytes) -> None:
        assert events == ["registry directory flushed"]
        real_replace(fd, name, data)
        events.append("retirement receipt published")

    with monkeypatch.context() as patcher:
        patcher.setattr(memory_queue_maintenance, "fsync_directory", fail_runtime_flush)
        deferred = sweep_retired_queues(tmp_path, clock=clock)
        assert (deferred.archived, deferred.deferred) == (0, 1)
        with pytest.raises(WorkspaceRegistryConflict, match="preserve a witnessed"):
            write_registry(tmp_path, registry(primary))
    assert list(root.glob(".retired-*")) == []
    monkeypatch.setattr(memory_queue_maintenance, "fsync_directory", flush_runtime)
    monkeypatch.setattr(memory_queue_maintenance, "_atomic_replace", check_receipt_publish)
    assert sweep_retired_queues(tmp_path, clock=clock).archived == 1
    assert events == ["registry directory flushed", "retirement receipt published"]


@pytest.mark.parametrize("status", ["archived", "purged"])
@pytest.mark.asyncio
async def test_second_write_failure_preserves_first_completed_count_and_defers_remainder(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, status: str,
) -> None:
    clock = Clock()
    old = workspace("old")
    store = CaptureStore(tmp_path, old, clock=clock)
    sources = []
    for event in ("one", "two"):
        source, proposal_id = await stage(store, old, event)
        sources.append(source)
        store.record_care_review(proposal_id, expected_revision=1, run_id="care", result="low_value",
                                 finished_at=clock.now)
    retire(tmp_path, old, workspace("keep", name="primary"))
    clock.now += timedelta(days=7)
    if status == "purged":
        assert sweep_retired_queues(tmp_path, clock=clock).archived == 2
        clock.now += timedelta(days=30)

    write = CaptureStore._write
    attempted = 0

    def write_once(*args):
        nonlocal attempted
        attempted += 1
        if attempted == 2:
            raise OSError("simulated write failure")
        write(*args)

    with monkeypatch.context() as patcher:
        patcher.setattr(CaptureStore, "_write", staticmethod(write_once))
        partial = sweep_retired_queues(tmp_path, clock=clock)
    assert getattr(partial, status) == 1
    assert partial.deferred == 1
    assert sum(store.get(source.capture_id).proposals[0].status == status for source in sources) == 1
    retry = sweep_retired_queues(tmp_path, clock=clock)
    assert getattr(retry, status) == 1 and retry.deferred == 0
