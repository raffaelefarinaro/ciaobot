from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from ciao.config import WorkspaceConfig
from ciao.memory_queue_capture import CaptureStore, ModelRoute, SourceRef, run_extraction
from ciao.memory_queue_maintenance import prepare_queue_retirement, sweep_retired_queues
from ciao.workspaces import WorkspaceRegistryConflict, acquire_registry_at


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
        return '{"proposals":[{"statement":"Review detail."}]}'

    assert await run_extraction(store, source.capture_id, {route: fake}) == "proposed"
    return source, store.get(source.capture_id).proposals[0].id


def retire(runtime: Path, before: WorkspaceConfig, retained: WorkspaceConfig) -> None:
    write_registry(runtime, registry(before, retained))
    with acquire_registry_at(runtime) as owner:
        retirement = prepare_queue_retirement(owner, before)
        owner.replace(registry(retained), expected=owner.current)
        assert retirement.confirm()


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
    with acquire_registry_at(tmp_path) as owner:
        with pytest.raises(WorkspaceRegistryConflict, match="retirement identity"):
            prepare_queue_retirement(owner, replacement)
        pending = prepare_queue_retirement(owner, old)
        assert not pending.confirm()
    with pytest.raises(WorkspaceRegistryConflict, match="ownership"):
        pending.confirm()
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
