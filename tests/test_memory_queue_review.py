from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from ciao.memory_queue_capture import CaptureStore, ModelRoute, SourceRef, run_extraction
from ciao.memory_queue_review import ReviewConflict


ROUTE = ModelRoute(provider="opencode", model="fixture/model")


@dataclass
class Clock:
    now: datetime = datetime(2026, 1, 1, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.now

    def advance(self, **kwargs: int) -> None:
        self.now += timedelta(**kwargs)


async def proposals(
    store: CaptureStore, event: str, *, workspace: str = "work", explicit: bool = False,
    conflicting: bool = False,
) -> SourceRef:
    source = SourceRef(
        workspace=workspace, kind="project_closure", source_id="project-1", event_id=event,
    )
    store.capture(source, ROUTE, "synthetic evidence", private=False,
                  explicit=explicit, conflicting=conflicting)

    async def fake(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        return '{"proposals":[{"statement":"First statement."},{"statement":"Second statement."}]}'

    assert await run_extraction(store, source.capture_id, {ROUTE: fake}) == "proposed"
    return source


@pytest.mark.asyncio
async def test_groups_keep_source_identity_and_stable_item_ids(tmp_path: Path) -> None:
    store = CaptureStore(tmp_path, clock=Clock())
    first = await proposals(store, "closure-1")
    second = await proposals(store, "closure-2")
    await proposals(store, "closure-1", workspace="home")

    (group,) = store.groups("work")
    assert group.source_id == "project-1"
    assert group.kind == "project_closure"
    assert {entry.source for entry in group.entries} == {first, second}
    assert len({entry.proposal.id for entry in group.entries}) == 4
    assert all(entry.proposal.revision == 1 for entry in group.entries)
    assert store.groups("home")[0].id != group.id

    reopened = CaptureStore(tmp_path, clock=Clock())
    assert reopened.groups("work") == (group,)


@pytest.mark.asyncio
async def test_review_revisions_and_idempotency_do_not_apply_anything(tmp_path: Path) -> None:
    clock = Clock()
    store = CaptureStore(tmp_path, clock=clock)
    source = await proposals(store, "closure-1")
    first, second = store.get(source.capture_id).proposals
    approved = store.review(first.id, workspace="work", expected_revision=1, action="approve")
    assert approved.status == "approved_unapplied"
    assert approved.revision == 2
    assert approved.reviewed_at is None
    assert store.review(first.id, workspace="work", expected_revision=1, action="approve") == approved
    with pytest.raises(ReviewConflict):
        store.review(first.id, workspace="work", expected_revision=1, action="dismiss")
    with pytest.raises(FileNotFoundError):
        store.review(first.id, workspace="home", expected_revision=2, action="dismiss")
    with pytest.raises(ValueError, match="apply path"):
        store.review(first.id, workspace="work", expected_revision=2, action="confirm_applied")
    assert store.get(source.capture_id).proposals[1] == second

    clock.advance(days=100)
    assert store.sweep("work") == (0, 0, 0)
    assert store.get(source.capture_id).proposals[0] == approved

    reviewed = store.record_applied(first.id, workspace="work", expected_revision=2)
    assert reviewed.status == "reviewed"
    assert reviewed.outcome == "applied"
    assert reviewed.reviewed_at == clock.now


@pytest.mark.asyncio
async def test_archive_and_purge_at_exact_boundaries_keep_tombstone(tmp_path: Path) -> None:
    clock = Clock()
    store = CaptureStore(tmp_path, clock=clock)
    source = await proposals(store, "closure-1")
    first, second = store.get(source.capture_id).proposals
    group_id = store.groups("work")[0].id
    store.record_care_review(first.id, workspace="work", expected_revision=1,
                             run_id="care-1", result="low_value", finished_at=clock.now)

    clock.advance(days=7, seconds=-1)
    assert store.sweep("work") == (0, 0, 0)
    clock.advance(seconds=1)
    assert store.sweep("work") == (0, 1, 0)
    archived = store.get(source.capture_id).proposals[0]
    assert (archived.id, archived.revision, archived.statement) == (first.id, 2, first.statement)
    assert archived.archived_at == clock.now
    assert store.sweep("work") == (0, 0, 0)

    clock.advance(days=30, seconds=-1)
    assert store.sweep("work") == (0, 0, 0)
    clock.advance(seconds=1)
    assert store.sweep("work") == (0, 0, 1)
    row = store.capture(source, ROUTE, "new evidence", private=False)
    purged = row.proposals[0]
    assert (row.source, purged.id, purged.status, purged.revision) == (source, first.id, "purged", 3)
    assert purged.statement is None
    assert purged.outcome is None
    assert row.proposals[1] == second
    assert store.groups("work")[0].id == group_id
    assert store.sweep("work") == (0, 0, 0)


@pytest.mark.asyncio
async def test_sweep_exempts_explicit_conflicting_pending_and_snoozed_items(tmp_path: Path) -> None:
    clock = Clock()
    store = CaptureStore(tmp_path, clock=clock)
    explicit = await proposals(store, "closure-1", explicit=True)
    conflicting = await proposals(store, "closure-2", conflicting=True)
    ordinary = await proposals(store, "closure-3")
    other_workspace = await proposals(store, "closure-3", workspace="home")
    for source in (explicit, conflicting, other_workspace):
        item = store.get(source.capture_id).proposals[0]
        store.record_care_review(item.id, workspace=source.workspace, expected_revision=1,
                                 run_id="care-1", result="low_value", finished_at=clock.now)
    pending, to_snooze = store.get(ordinary.capture_id).proposals
    until = clock.now + timedelta(days=100)
    snoozed = store.review(
        to_snooze.id, workspace="work", expected_revision=1, action="snooze", snoozed_until=until,
    )

    clock.advance(days=99)
    assert store.sweep("work") == (0, 0, 0)
    assert store.get(ordinary.capture_id).proposals == (pending, snoozed)
    for source in (explicit, conflicting, other_workspace):
        assert store.get(source.capture_id).proposals[0].status == "pending"

    clock.advance(days=1)
    assert store.sweep("work") == (1, 0, 0)
    awakened = store.get(ordinary.capture_id).proposals[1]
    assert awakened.status == "pending"
    assert awakened.reviewed_at is None
    assert awakened.revision == 3
    assert store.sweep("work") == (0, 0, 0)


@pytest.mark.asyncio
async def test_late_sweep_starts_detail_retention_at_actual_archive(tmp_path: Path) -> None:
    clock = Clock()
    store = CaptureStore(tmp_path, clock=clock)
    source = await proposals(store, "closure-1")
    proposal = store.get(source.capture_id).proposals[0]
    store.record_care_review(proposal.id, workspace="work", expected_revision=1,
                             run_id="care-1", result="low_value", finished_at=clock.now)
    clock.advance(days=90)
    assert store.sweep("work") == (0, 1, 0)
    assert store.sweep("work") == (0, 0, 0)
    assert store.get(source.capture_id).proposals[0].statement == proposal.statement


@pytest.mark.asyncio
async def test_different_decisions_cannot_both_commit_the_same_revision(tmp_path: Path) -> None:
    store = CaptureStore(tmp_path, clock=Clock())
    source = await proposals(store, "closure-1")
    item = store.get(source.capture_id).proposals[0]
    outcomes = await asyncio.gather(
        asyncio.to_thread(store.review, item.id, workspace="work", expected_revision=1, action="approve"),
        asyncio.to_thread(store.review, item.id, workspace="work", expected_revision=1, action="dismiss"),
        return_exceptions=True,
    )
    assert sum(isinstance(outcome, ReviewConflict) for outcome in outcomes) == 1
    current = store.get(source.capture_id).proposals[0]
    assert current in outcomes
    assert current.revision == 2


@pytest.mark.asyncio
async def test_failed_unavailable_and_stale_care_do_not_enable_archive(tmp_path: Path) -> None:
    clock = Clock()
    store = CaptureStore(tmp_path, clock=clock)
    source = await proposals(store, "closure-1")
    first = store.get(source.capture_id).proposals[0]
    clock.advance(days=20)
    assert store.sweep("work") == (0, 0, 0)
    for result in ("failed", "unavailable"):
        assert store.record_care_review(
            first.id, workspace="work", expected_revision=1, run_id=result,
            result=result, finished_at=clock.now,
        ) == first
    snoozed = store.review(first.id, workspace="work", expected_revision=1, action="snooze",
                           snoozed_until=clock.now + timedelta(days=2))
    with pytest.raises(ReviewConflict):
        store.record_care_review(first.id, workspace="work", expected_revision=1, run_id="stale",
                                 result="low_value", finished_at=clock.now)
    assert store.get(source.capture_id).proposals[0] == snoozed
    assert store.sweep("work") == (0, 0, 0)


@pytest.mark.asyncio
async def test_fresh_qualifying_evidence_resets_age_and_invalidates_prior_care(tmp_path: Path) -> None:
    clock = Clock()
    store = CaptureStore(tmp_path, clock=clock)
    source = await proposals(store, "closure-1")
    first = store.get(source.capture_id).proposals[0]
    store.record_care_review(first.id, workspace="work", expected_revision=1,
                             run_id="care-1", result="low_value", finished_at=clock.now)
    clock.advance(days=6)
    newer = SourceRef(workspace="work", kind="chat_archive", source_id="chat", event_id="archive")
    store.capture(newer, ROUTE, "new qualifying confirmation", private=False)
    updated = store.record_qualifying_evidence(first.id, workspace="work", expected_revision=1,
                                               source_capture_id=newer.capture_id)
    assert updated.revision == 2 and updated.last_evidence_at == clock.now
    assert updated.care_review is None
    assert store.record_qualifying_evidence(first.id, workspace="work", expected_revision=1,
                                             source_capture_id=newer.capture_id) == updated
    clock.advance(days=1)
    assert store.sweep("work") == (0, 0, 0)
    store.record_care_review(first.id, workspace="work", expected_revision=2,
                             run_id="care-2", result="low_value", finished_at=clock.now)
    clock.advance(days=6)
    assert store.sweep("work") == (0, 1, 0)


@pytest.mark.parametrize("protection", ["explicit", "conflicting"])
@pytest.mark.asyncio
async def test_linked_evidence_preserves_protection_from_retention(tmp_path: Path, protection: str) -> None:
    clock = Clock()
    store = CaptureStore(tmp_path, clock=clock)
    source = await proposals(store, "closure-1")
    first = store.get(source.capture_id).proposals[0]
    evidence = SourceRef(workspace="work", kind="chat_archive", source_id="chat", event_id="archive")
    store.capture(evidence, ROUTE, "new evidence", private=False, **{protection: True})
    updated = store.record_qualifying_evidence(first.id, workspace="work", expected_revision=1,
                                               source_capture_id=evidence.capture_id)
    assert getattr(updated, protection)
    store.record_care_review(first.id, workspace="work", expected_revision=2,
                             run_id="care", result="low_value", finished_at=clock.now)
    clock.advance(days=100)
    assert store.sweep("work") == (0, 0, 0)
    assert store.get(source.capture_id).proposals[0].status == "pending"


@pytest.mark.asyncio
async def test_newer_successful_keep_and_reviewed_audit_detail_survive(tmp_path: Path) -> None:
    clock = Clock()
    store = CaptureStore(tmp_path, clock=clock)
    source = await proposals(store, "closure-1")
    kept, to_apply = store.get(source.capture_id).proposals
    initial = clock.now
    store.record_care_review(kept.id, workspace="work", expected_revision=1,
                             run_id="old", result="low_value", finished_at=initial)
    clock.advance(days=1)
    store.record_care_review(kept.id, workspace="work", expected_revision=1,
                             run_id="new", result="keep", finished_at=clock.now)
    store.record_care_review(kept.id, workspace="work", expected_revision=1,
                             run_id="old", result="low_value", finished_at=initial)
    store.review(to_apply.id, workspace="work", expected_revision=1, action="approve")
    applied = store.record_applied(to_apply.id, workspace="work", expected_revision=2)
    dismissed_source = await proposals(store, "closure-2")
    to_dismiss = store.get(dismissed_source.capture_id).proposals[0]
    dismissed = store.review(to_dismiss.id, workspace="work", expected_revision=1, action="dismiss")
    clock.advance(days=100)
    assert store.sweep("work") == (0, 0, 0)
    assert store.get(source.capture_id).proposals[1] == applied
    assert store.get(dismissed_source.capture_id).proposals[0] == dismissed
    assert store.get(source.capture_id).proposals[0].status == "pending"
