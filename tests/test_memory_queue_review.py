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

    async def fake(_model: str, _evidence: str, *, instructions: str) -> str:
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
    reviewed = store.review(first.id, workspace="work", expected_revision=1, action="dismiss")
    assert reviewed.outcome == "dismissed"

    clock.advance(days=7, seconds=-1)
    assert store.sweep("work") == (0, 0, 0)
    clock.advance(seconds=1)
    assert store.sweep("work") == (0, 1, 0)
    archived = store.get(source.capture_id).proposals[0]
    assert (archived.id, archived.revision, archived.statement) == (first.id, 3, first.statement)
    assert archived.archived_at == clock.now
    assert store.sweep("work") == (0, 0, 0)

    clock.advance(days=30, seconds=-1)
    assert store.sweep("work") == (0, 0, 0)
    clock.advance(seconds=1)
    assert store.sweep("work") == (0, 0, 1)
    row = store.capture(source, ROUTE, "new evidence", private=False)
    purged = row.proposals[0]
    assert (row.source, purged.id, purged.status, purged.revision) == (source, first.id, "purged", 4)
    assert purged.statement is None
    assert purged.outcome == "dismissed"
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
        store.review(item.id, workspace=source.workspace, expected_revision=1, action="dismiss")
    pending, to_snooze = store.get(ordinary.capture_id).proposals
    until = clock.now + timedelta(days=100)
    snoozed = store.review(
        to_snooze.id, workspace="work", expected_revision=1, action="snooze", snoozed_until=until,
    )

    clock.advance(days=99)
    assert store.sweep("work") == (0, 0, 0)
    assert store.get(ordinary.capture_id).proposals == (pending, snoozed)
    for source in (explicit, conflicting, other_workspace):
        assert store.get(source.capture_id).proposals[0].status == "reviewed"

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
    store.review(proposal.id, workspace="work", expected_revision=1, action="dismiss")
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
