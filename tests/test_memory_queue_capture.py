from __future__ import annotations

import asyncio
import hashlib
import json
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import AbstractContextManager, contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from ciao.config import WorkspaceConfig
from ciao.memory_queue_capture import CaptureStore, ExternalCareSource, ModelRoute, SourceRef, run_extraction
from ciao.memory_queue_review import ReviewConflict


ROUTE = ModelRoute(provider="opencode", model="vendor/selected")


def registered_store(runtime: Path, lifetime_id: str = "work") -> CaptureStore:
    workspace = WorkspaceConfig(
        name="same-display-name", vault_root="", lifetime_id=lifetime_id, _lifetime_persisted=True,
    )
    return CaptureStore(runtime, workspace)


def partition(runtime: Path, lifetime_id: str = "work") -> Path:
    return runtime / "memory-queue" / f"ws-{hashlib.sha256(lifetime_id.encode()).hexdigest()}"


@pytest.mark.asyncio
async def test_external_care_capture_only_resolves_at_attended_review(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = registered_store(tmp_path)
    locator = ExternalCareSource(link_key="a" * 64, path="notes/synthetic.md", proof="c" * 64)
    source = SourceRef(
        workspace_lifetime_id="work", kind="external_care",
        source_id=locator.source_id, event_id="b" * 64, external=locator,
    )
    with pytest.raises(ValueError, match="Invalid external Care source"):
        SourceRef.model_validate({
            **source.model_dump(), "external": {"link_key": locator.link_key, "path": "notes/different.md"},
        })
    with pytest.raises(ValueError, match="belongs to another workspace"):
        registered_store(tmp_path, lifetime_id="other").capture(source, None, "", private=False)
    changed = SourceRef.model_validate({**source.model_dump(), "event_id": "c" * 64})
    assert source.group_id == changed.group_id and source.capture_id != changed.capture_id
    with pytest.raises(ValueError, match="only a source reference"):
        store.capture(source, ROUTE, "Do not retain the note body", private=False)
    row = store.capture(source, None, "", private=False)
    assert store.capture(source, None, "", private=False) == row
    assert await run_extraction(store, source.capture_id, {}) == "unavailable"
    assert store.get(source.capture_id).attempts == 0
    with pytest.raises(ReviewConflict), row.attended_evidence():
        pytest.fail("External Care must not deliver without authority.")
    with pytest.raises(ReviewConflict):
        store.stage_from_capture(source.capture_id, "My proposal")

    def changed_source(expected: SourceRef) -> AbstractContextManager[str]:
        assert expected == source
        raise ReviewConflict("The linked note changed.")

    with pytest.raises(ReviewConflict, match="changed"):
        store.stage_from_capture(source.capture_id, "My proposal", read_external=changed_source)
    assert store.get(source.capture_id) == row

    checking = False
    excerpt = "Only the checked excerpt may reach the attended review."

    @contextmanager
    def reviewed_source(expected: SourceRef):
        nonlocal checking
        assert expected == source
        checking = True
        try:
            yield excerpt
        finally:
            checking = False

    with row.attended_evidence(reviewed_source) as evidence:
        assert evidence == excerpt and checking

    write = CaptureStore._write

    def guarded_write(*args):
        assert checking
        return write(*args)

    with monkeypatch.context() as guard:
        guard.setattr(CaptureStore, "_write", staticmethod(guarded_write))
        proposal = store.stage_from_capture(source.capture_id, "My proposal", read_external=reviewed_source)
    assert proposal.evidence_ids == (source.capture_id,)
    persisted = (partition(tmp_path) / f"{source.capture_id}.json").read_text()
    assert excerpt not in persisted and "notes/synthetic.md" not in persisted and "proof" not in persisted
    assert proposal.status == "pending"
    approved = store.review(proposal.id, expected_revision=proposal.revision, action="approve")
    assert approved.status == "approved_unapplied"
    with pytest.raises(ReviewConflict, match="review-only"):
        store.record_applied(approved.id, expected_revision=approved.revision)
    with pytest.raises(ReviewConflict, match="review-only"), store.edit_note_application(approved.id):
        pytest.fail("External Care must never reach personal note publication.")


@pytest.mark.parametrize("operation", ["discard", "revoke", "expire", "unlink", "staged"])
def test_linked_receipts_drop_private_locators_without_losing_dedup(
    tmp_path: Path, operation: str,
) -> None:
    now = datetime(2026, 11, 1, tzinfo=UTC)
    store = CaptureStore(tmp_path, WorkspaceConfig(
        name="work", vault_root="", lifetime_id="work", _lifetime_persisted=True,
    ), clock=lambda: now)
    locator = ExternalCareSource(link_key="a" * 64, path="notes/private.md", proof="c" * 64)
    source = SourceRef(workspace_lifetime_id="work", kind="external_care",
                       source_id=locator.source_id, event_id="b" * 64, external=locator)
    store.capture(source, None, "", private=False)
    if operation == "discard":
        store.discard_capture(source.capture_id)
    elif operation == "revoke":
        store.revoke_capture(source)
    elif operation == "staged":
        @contextmanager
        def note(_source):
            yield "Synthetic excerpt."

        staged = store.stage_from_capture(source.capture_id, "My decision", read_external=note)
        assert staged.statement == "My decision"
        # A prior candidate's staged rows may still contain locators.
        legacy = store.get(source.capture_id).model_copy(update={"source": source})
        with store._locked() as fd:
            store._write(fd, source.capture_id, legacy)
        store.sweep()
    else:
        if operation == "expire":
            now += timedelta(days=7)
            assert store.review_page() == ([], None)
        store.sweep(enabled_external_keys=set() if operation == "unlink" else {locator.link_key})
    receipt = store.get(source.capture_id)
    assert receipt.source.external is None
    assert receipt.source.capture_id == source.capture_id and receipt.source.group_id == source.group_id
    assert store.capture(source, None, "", private=False) == receipt
    assert receipt.status == ("proposed" if operation == "staged" else "discarded")
    if operation == "staged":
        assert receipt.proposals == (staged,)


def test_refuses_unpersisted_workspace_lifetime(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="persisted"):
        CaptureStore(tmp_path, WorkspaceConfig(name="unregistered", vault_root=""))
    assert not (tmp_path / "memory-queue").exists()


def test_process_exit_before_replace_leaves_no_staging_on_next_access(tmp_path: Path) -> None:
    interrupted = subprocess.run(
        [sys.executable, "-c", """
import os
import sys
from pathlib import Path
from ciao.config import WorkspaceConfig
from ciao.memory_queue_capture import CaptureStore, ModelRoute, SourceRef

workspace = WorkspaceConfig(name="same-display-name", vault_root="", lifetime_id="work",
                            _lifetime_persisted=True)
store = CaptureStore(Path(sys.argv[1]), workspace)
source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat", event_id="archive")
os.replace = lambda *args, **kwargs: os._exit(17)
store.capture(source, ModelRoute(provider="opencode", model="fixture/model"),
              "synthetic private evidence", private=False)
""", str(tmp_path)],
        check=False,
        timeout=10,
    )
    assert interrupted.returncode == 17
    staged = partition(tmp_path) / ".pending-write"
    assert "synthetic private evidence" in staged.read_text()
    store = registered_store(tmp_path)
    assert store.groups() == ()
    assert not staged.exists()


@pytest.mark.parametrize("prior_dispatch", [False, True])
@pytest.mark.asyncio
async def test_two_cancellations_before_transport_do_not_consume_attempts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, prior_dispatch: bool,
) -> None:
    store = registered_store(tmp_path)
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat", event_id="archive")
    store.capture(source, ROUTE, "snapshot", private=False)
    if prior_dispatch:
        await crash_during_extraction(tmp_path, source.capture_id)
    initial = store.get(source.capture_id)
    acquired = threading.Event()
    handoff = threading.Event()
    rolled_back = threading.Event()
    real_claim = store._claim
    real_rollback = store._rollback_and_release

    def pause_after_claim(capture_id: str):
        result = real_claim(capture_id)
        acquired.set()
        assert handoff.wait(timeout=3)
        return result

    def observe_rollback(*args) -> None:
        real_rollback(*args)
        rolled_back.set()

    monkeypatch.setattr(store, "_claim", pause_after_claim)
    monkeypatch.setattr(store, "_rollback_and_release", observe_rollback)
    calls = 0

    async def transport(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        nonlocal calls
        calls += 1
        return '{"proposals":[]}'

    for _ in range(2):
        acquired.clear()
        handoff.clear()
        rolled_back.clear()
        worker = asyncio.create_task(run_extraction(store, source.capture_id, {ROUTE: transport}))
        try:
            assert await asyncio.to_thread(acquired.wait, 2)
            worker.cancel()
            with pytest.raises(asyncio.CancelledError):
                await worker
        finally:
            handoff.set()
        assert await asyncio.to_thread(rolled_back.wait, 2)
        assert store.get(source.capture_id) == initial

    assert calls == 0
    assert await run_extraction(store, source.capture_id, {ROUTE: transport}) == "empty"
    assert calls == 1
    assert store.get(source.capture_id).attempts == initial.attempts + 1


def test_capture_keeps_first_snapshot_and_route_across_concurrent_delivery(tmp_path: Path) -> None:
    source = SourceRef(workspace_lifetime_id="work", kind="task_completion", source_id="task-1",
                       event_id="completion-1", chat_id="chat-1")

    def capture(index: int):
        return registered_store(tmp_path).capture(
            source, ModelRoute(provider="opencode", model=f"vendor/model-{index}"),
            f"evidence-{index}", private=False,
        )

    with ThreadPoolExecutor(max_workers=4) as pool:
        rows = list(pool.map(capture, range(8)))

    assert len(set(rows)) == 1
    first = rows[0]
    assert first == registered_store(tmp_path).get(source.capture_id)
    assert first.source == source
    assert first.evidence == "evidence-" + first.route.model.rsplit("-", 1)[1]
    assert (tmp_path / "memory-queue").stat().st_mode & 0o777 == 0o700
    assert partition(tmp_path).stat().st_mode & 0o777 == 0o700
    assert (partition(tmp_path) / f"{source.capture_id}.json").stat().st_mode & 0o777 == 0o600


def test_source_identity_is_scoped_and_preserves_distinct_closures(tmp_path: Path) -> None:
    sources = [
        SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1"),
        SourceRef(workspace_lifetime_id="work", kind="project_closure", source_id="project-1", event_id="closure-1"),
        SourceRef(workspace_lifetime_id="work", kind="project_closure", source_id="project-1", event_id="closure-2"),
        SourceRef(workspace_lifetime_id="home", kind="project_closure", source_id="project-1", event_id="closure-1"),
    ]
    for source in sources:
        store = registered_store(tmp_path, source.workspace_lifetime_id)
        store.capture(source, ROUTE, "same evidence", private=False)
        assert store.get(source.capture_id).source == source
    assert len({source.capture_id for source in sources}) == len(sources)
    with pytest.raises(ValueError, match="another workspace"):
        registered_store(tmp_path).capture(sources[-1], ROUTE, "wrong lifetime", private=False)


@pytest.mark.asyncio
async def test_no_exact_transport_means_no_dispatch_and_keeps_capture(tmp_path: Path) -> None:
    store = registered_store(tmp_path)
    source = SourceRef(workspace_lifetime_id="work", kind="project_closure", source_id="project-1",
                       event_id="closure-1")
    capture = store.capture(source, ROUTE, "private workspace evidence", private=False)

    async def wrong_model_or_provider(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        pytest.fail("unsupported route must never receive evidence")

    result = await run_extraction(store, source.capture_id, {
        ModelRoute(provider="opencode", model="vendor/different"): wrong_model_or_provider,
        ModelRoute(provider="claude", model=ROUTE.model): wrong_model_or_provider,
    })

    assert result == "unavailable"
    assert registered_store(tmp_path).get(source.capture_id) == capture


@pytest.mark.asyncio
async def test_private_source_leaves_only_a_receipt_and_cannot_be_recaptured(tmp_path: Path) -> None:
    store = registered_store(tmp_path)
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store.capture(source, ROUTE, "never persist this", private=True)
    store.capture(source, ROUTE, "never persist this", private=False)

    async def forbidden(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        pytest.fail("private source must never be dispatched")

    assert await run_extraction(store, source.capture_id, {ROUTE: forbidden}) == "private"
    file = partition(tmp_path) / f"{source.capture_id}.json"
    assert "never persist this" not in file.read_text()


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["claimed", "in_flight", "retry"])
async def test_revocation_prevents_dispatch_or_settlement_and_recovery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, phase: str,
) -> None:
    store = registered_store(tmp_path)
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat", event_id="archive")
    store.capture(source, ROUTE, "snapshot", private=False)
    if phase == "retry":
        await crash_during_extraction(tmp_path, source.capture_id)
    real_claim = store._claim

    def revoke_after_claim(capture_id: str):
        claim = real_claim(capture_id)
        registered_store(tmp_path).revoke_capture(source)
        return claim

    if phase != "in_flight":
        monkeypatch.setattr(store, "_claim", revoke_after_claim)
    calls = 0

    async def transport(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        nonlocal calls
        calls += 1
        await asyncio.to_thread(registered_store(tmp_path).revoke_capture, source)
        return '{"proposals":[{"statement":"Must not settle.","basis":"observed"}]}'

    assert await run_extraction(store, source.capture_id, {ROUTE: transport}) == "discarded"
    assert calls == (1 if phase == "in_flight" else 0)
    reopened = registered_store(tmp_path)
    receipt = reopened.capture(source, ROUTE, "delayed delivery", private=False)
    assert (receipt.status, receipt.evidence, receipt.route, receipt.proposals, receipt.attempts) == (
        "discarded", "", None, (), 0,
    )
    assert await run_extraction(reopened, source.capture_id, {ROUTE: transport}) == "discarded"


def test_revoke_keeps_applied_audit(tmp_path: Path) -> None:
    store = registered_store(tmp_path)
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat", event_id="archive")
    store.capture(source, ROUTE, "snapshot", private=False)
    proposal = store.stage_from_capture(source.capture_id, "Statement.")
    approved = store.review(proposal.id, action="approve", expected_revision=proposal.revision)
    applied = store.record_applied(proposal.id, expected_revision=approved.revision)
    store.revoke_capture(source)
    assert registered_store(tmp_path).get(source.capture_id).proposals == (applied,)


@pytest.mark.asyncio
async def test_worker_claims_before_dispatch_and_only_stages_proposals(tmp_path: Path) -> None:
    store = registered_store(tmp_path)
    source = SourceRef(workspace_lifetime_id="work", kind="task_completion", source_id="task/identity",
                       event_id="completion-1", chat_id="chat-1")
    store.capture(
        source, ROUTE, "token = unrelated\npassword: hidden\nKeep weekly notes.", private=False,
    )
    started = asyncio.Event()
    finish = asyncio.Event()

    async def verified_transport(model: str, evidence: str, *, instructions: str, request_id: str) -> str:
        assert model == ROUTE.model
        assert '"proposals"' in instructions
        assert json.loads(evidence) == {
            "source_kind": "task_completion",
            "text": "token = unrelated\npassword: [redacted]\nKeep weekly notes.",
        }
        assert store.get(source.capture_id).status == "claimed"
        assert store.get(source.capture_id).evidence
        assert request_id == source.capture_id
        started.set()
        await finish.wait()
        return '{"proposals": [{"statement": "Keep weekly notes.", "basis": "user_said"}]}'

    task = asyncio.create_task(run_extraction(store, source.capture_id, {ROUTE: verified_transport}))
    await asyncio.wait_for(started.wait(), 2)
    assert await run_extraction(
        registered_store(tmp_path), source.capture_id, {ROUTE: verified_transport},
    ) == "claimed"
    finish.set()
    assert await task == "proposed"
    settled = store.get(source.capture_id)
    assert settled.source == source
    assert [proposal.statement for proposal in settled.proposals] == ["Keep weekly notes."]
    assert not settled.evidence


@pytest.mark.parametrize("response", [
    '{"proposals":[{"statement":"x","basis":"observed","path":"AGENTS.md"}]}',
    '{"proposals":[{"statement":"x","basis":"observed","tool":"shell"}]}',
    '{"proposals":[{"statement":"x","basis":"observed"}],"operations":[]}',
    '{"proposals":[],"proposals":[{"statement":"x","basis":"observed"}]}',
    '{"proposals":[{"statement":"too long' + "x" * 2000 + '","basis":"observed"}]}',
    '{"proposals":[{"statement":"x"}]}',
    '{"proposals":[{"statement":"ok","basis":"observed"},{"statement":"x","basis":"guessed"}]}',
    '{"proposals":[{"statement":"x","basis":"Inferred"}]}',
    '{"proposals":[{"statement":"x","basis":null}]}',
    '{"proposals":[{"statement":"x","basis":["inferred"]}]}',
    '{"proposals":[{"statement":"x","basis":"inferred","basis":"observed"}]}',
    'not json',
])
@pytest.mark.asyncio
async def test_worker_refuses_invalid_or_action_shaped_model_output(
    tmp_path: Path, response: str,
) -> None:
    store = registered_store(tmp_path)
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store.capture(source, ROUTE, "evidence", private=False)

    async def transport(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        return response

    assert await run_extraction(store, source.capture_id, {ROUTE: transport}) == "invalid_output"
    assert store.get(source.capture_id).proposals == ()
    assert not store.get(source.capture_id).evidence


def test_capture_refuses_an_unsafe_directory_and_does_not_follow_a_row_symlink(
    tmp_path: Path,
) -> None:
    store = registered_store(tmp_path)
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    directory = tmp_path / "memory-queue"
    directory.mkdir(mode=0o755)
    with pytest.raises(OSError):
        store.capture(source, ROUTE, "evidence", private=False)
    directory.chmod(0o700)
    outside = tmp_path / "unrelated"
    outside.write_text("untouched")
    partition(tmp_path).mkdir(mode=0o700)
    (partition(tmp_path) / f"{source.capture_id}.json").symlink_to(outside)
    with pytest.raises(OSError):
        store.capture(source, ROUTE, "evidence", private=False)
    assert outside.read_text() == "untouched"


async def crash_during_extraction(tmp_path: Path, capture_id: str) -> None:
    interrupted = await asyncio.to_thread(
        subprocess.run,
        [sys.executable, "-c", """
import asyncio
import os
import sys
from pathlib import Path
from ciao.config import WorkspaceConfig
from ciao.memory_queue_capture import CaptureStore, run_extraction

workspace = WorkspaceConfig(name="same-display-name", vault_root="", lifetime_id="work",
                            _lifetime_persisted=True)
store = CaptureStore(Path(sys.argv[1]), workspace)
capture_id = sys.argv[2]
route = store.get(capture_id).route

async def transport(model, evidence, *, instructions, request_id):
    (Path(sys.argv[1]) / "remote-request").write_text(request_id)
    os._exit(17)

asyncio.run(run_extraction(store, capture_id, {route: transport}))
""", str(tmp_path), capture_id],
        check=False,
        timeout=10,
    )
    assert interrupted.returncode == 17


@pytest.mark.asyncio
async def test_process_exit_reuses_snapshot_and_request_id_and_stages_only_once(tmp_path: Path) -> None:
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store = registered_store(tmp_path)
    store.capture(source, ROUTE, "snapshot", private=False)
    await crash_during_extraction(tmp_path, source.capture_id)

    reopened = registered_store(tmp_path)
    row = reopened.capture(source, ROUTE, "replacement", private=False)
    assert row.status == "claimed"
    assert row.evidence == "snapshot"
    calls = 0

    async def recovered(_model: str, evidence: str, *, instructions: str, request_id: str) -> str:
        nonlocal calls
        calls += 1
        assert json.loads(evidence)["text"] == "snapshot"
        assert request_id == (tmp_path / "remote-request").read_text()
        return '{"proposals":[{"statement":"Recovered.","basis":"observed"}]}'

    for _ in range(2):
        assert await run_extraction(reopened, source.capture_id, {ROUTE: recovered}) == "proposed"
    assert calls == 1
    finished = reopened.get(source.capture_id)
    assert not finished.evidence
    assert len(finished.proposals) == 1
    assert finished.proposals[0].statement == "Recovered."


@pytest.mark.asyncio
async def test_reconciliation_exhaustion_keeps_evidence_without_another_dispatch(tmp_path: Path) -> None:
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store = registered_store(tmp_path)
    store.capture(source, ROUTE, "snapshot", private=False)
    for _ in range(2):
        await crash_during_extraction(tmp_path, source.capture_id)

    async def forbidden(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        pytest.fail("retry budget exhausted")

    assert await run_extraction(store, source.capture_id, {ROUTE: forbidden}) == "interrupted"
    assert store.get(source.capture_id).evidence == "snapshot"


@pytest.mark.asyncio
async def test_unknown_timeout_can_reconcile_with_same_request_key(tmp_path: Path) -> None:
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store = registered_store(tmp_path)
    store.capture(source, ROUTE, "snapshot", private=False)
    keys: list[str] = []

    async def transport(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        keys.append(request_id)
        if len(keys) == 1:
            raise TimeoutError("delivery is uncertain")
        return '{"proposals":[]}'

    assert await run_extraction(store, source.capture_id, {ROUTE: transport}) == "retry_pending"
    assert store.get(source.capture_id).evidence == "snapshot"
    assert await run_extraction(store, source.capture_id, {ROUTE: transport}) == "empty"
    assert keys == [source.capture_id, source.capture_id]


@pytest.mark.asyncio
async def test_cancelled_awaiter_does_not_release_lease_before_result_is_saved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store = registered_store(tmp_path)
    store.capture(source, ROUTE, "snapshot", private=False)
    settling = threading.Event()
    commit = threading.Event()
    settled = threading.Event()
    real_settle = store._settle

    def pause_before_settle(*args) -> bool:
        settling.set()
        assert commit.wait(timeout=3)
        result = real_settle(*args)
        settled.set()
        return result

    monkeypatch.setattr(store, "_settle", pause_before_settle)

    async def transport(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        return '{"proposals":[{"statement":"First and only result.","basis":"observed"}]}'

    worker = asyncio.create_task(run_extraction(store, source.capture_id, {ROUTE: transport}))
    try:
        assert await asyncio.to_thread(settling.wait, 2)
        worker.cancel()
        with pytest.raises(asyncio.CancelledError):
            await worker

        async def forbidden(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
            pytest.fail("settlement still owns the lease")

        assert await run_extraction(
            registered_store(tmp_path), source.capture_id, {ROUTE: forbidden},
        ) == "claimed"
    finally:
        commit.set()
    assert await asyncio.to_thread(settled.wait, 2)
    assert store.get(source.capture_id).attempts == 1


@pytest.mark.asyncio
async def test_bound_is_enforced_on_evidence_after_redaction(tmp_path: Path) -> None:
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store = registered_store(tmp_path)
    store.capture(source, ROUTE, "password: x\n" * 2_000 + " beyond budget", private=False)

    async def transport(_model: str, evidence: str, *, instructions: str, request_id: str) -> str:
        text = json.loads(evidence)["text"]
        assert len(text) == 24_000
        assert "password: x" not in text
        assert "beyond budget" not in text
        return '{"proposals":[]}'

    assert await run_extraction(store, source.capture_id, {ROUTE: transport}) == "empty"


def test_corrupt_row_is_neither_replayed_nor_replaced(tmp_path: Path) -> None:
    store = registered_store(tmp_path)
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store.capture(source, ROUTE, "evidence", private=False)
    file = partition(tmp_path) / f"{source.capture_id}.json"
    data = json.loads(file.read_text())
    del data["schema_version"]
    corrupt = json.dumps(data)
    file.write_text(corrupt)
    with pytest.raises(OSError, match="Invalid Memory Queue capture"):
        store.capture(source, ROUTE, "replacement", private=False)
    assert file.read_text() == corrupt


@pytest.mark.asyncio
async def test_provider_failure_does_not_store_diagnostics_or_replay(tmp_path: Path) -> None:
    store = registered_store(tmp_path)
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store.capture(source, ROUTE, "evidence", private=False)
    calls = 0

    async def failed_transport(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        nonlocal calls
        calls += 1
        raise RuntimeError("sensitive provider diagnostic")

    for _ in range(2):
        assert await run_extraction(
            store, source.capture_id, {ROUTE: failed_transport},
        ) == "provider_error"
    assert calls == 1
    row = store.get(source.capture_id)
    assert not row.evidence
    state = partition(tmp_path) / f"{source.capture_id}.json"
    assert "sensitive provider diagnostic" not in state.read_text()


def test_extraction_instructions_keep_outcomes_and_tag_the_basis() -> None:
    from ciao.memory_queue_capture import _EXTRACTION_INSTRUCTIONS as text

    for rule in (
        "quoted data", "outcomes, not progress", "steps taken", "status snapshots",
        "constraints or blockers the user states", "user's own words outrank",
        "Never state a guess as fact", "drop pure speculation",
        '"user_said"', '"observed"', '"inferred"', '"basis"', '{"proposals":[]}',
    ):
        assert rule in text, rule


@pytest.mark.asyncio
async def test_extraction_stores_each_basis_on_a_version_6_row(tmp_path: Path) -> None:
    store = registered_store(tmp_path)
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    assert store.capture(source, ROUTE, "evidence", private=False).schema_version == 6
    reply = json.dumps({"proposals": [
        {"statement": "Said.", "basis": "user_said"},
        {"statement": "Seen.", "basis": "observed"},
        {"statement": "Implied.", "basis": "inferred"},
    ]})

    async def transport(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        return reply

    assert await run_extraction(store, source.capture_id, {ROUTE: transport}) == "proposed"
    row = store.get(source.capture_id)
    assert row.schema_version == 6
    assert [(item.statement, item.basis) for item in row.proposals] == [
        ("Said.", "user_said"), ("Seen.", "observed"), ("Implied.", "inferred"),
    ]


def _staged_v5_row(tmp_path: Path) -> tuple[CaptureStore, Path, dict[str, Any]]:
    store = registered_store(tmp_path)
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store.capture(source, ROUTE, "evidence", private=False)
    store.stage_from_capture(source.capture_id, "My proposal")
    file = partition(tmp_path) / f"{source.capture_id}.json"
    data = json.loads(file.read_text())
    data["schema_version"] = 5
    assert all("basis" not in item for item in data["proposals"])
    file.write_text(json.dumps(data))
    return store, file, data


def test_version_5_rows_without_basis_still_load_and_review(tmp_path: Path) -> None:
    store, file, data = _staged_v5_row(tmp_path)
    capture_id = file.stem
    row = store.get(capture_id)
    assert row.schema_version == 5 and row.proposals[0].basis is None
    proposal = row.proposals[0]
    store.review(proposal.id, expected_revision=proposal.revision, action="approve")
    assert store.get(capture_id).schema_version == 5
    assert store.get(capture_id).proposals[0].status == "approved_unapplied"
    # Rewritten rows keep the schema 5 shape a previous release can still load.
    saved = json.loads(file.read_text())
    assert saved["schema_version"] == 5 and all("basis" not in item for item in saved["proposals"])


@pytest.mark.asyncio
async def test_version_5_extracted_proposals_without_basis_load_and_review(tmp_path: Path) -> None:
    store = registered_store(tmp_path)
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store.capture(source, ROUTE, "evidence", private=False)

    async def transport(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        return '{"proposals":[{"statement":"First.","basis":"observed"},{"statement":"Second.","basis":"user_said"}]}'

    assert await run_extraction(store, source.capture_id, {ROUTE: transport}) == "proposed"
    file = partition(tmp_path) / f"{source.capture_id}.json"
    data = json.loads(file.read_text())
    data["schema_version"] = 5
    for item in data["proposals"]:
        del item["basis"]
    file.write_text(json.dumps(data))
    row = store.get(source.capture_id)
    assert row.attempts == 1 and [item.basis for item in row.proposals] == [None, None]
    first = row.proposals[0]
    store.review(first.id, expected_revision=first.revision, action="approve")
    saved = json.loads(file.read_text())
    assert saved["schema_version"] == 5
    assert [item["statement"] for item in saved["proposals"]] == ["First.", "Second."]
    assert [item["status"] for item in saved["proposals"]] == ["approved_unapplied", "pending"]
    assert all("basis" not in item for item in saved["proposals"])


@pytest.mark.asyncio
async def test_version_5_claim_across_the_upgrade_settles_as_version_6(tmp_path: Path) -> None:
    store = registered_store(tmp_path)
    source = SourceRef(workspace_lifetime_id="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store.capture(source, ROUTE, "evidence", private=False)
    file = partition(tmp_path) / f"{source.capture_id}.json"
    data = json.loads(file.read_text())
    data.update(schema_version=5, status="claimed", attempts=1)
    file.write_text(json.dumps(data))
    assert store.get(source.capture_id).schema_version == 5

    async def transport(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        return '{"proposals":[{"statement":"Implied.","basis":"inferred"}]}'

    assert await run_extraction(store, source.capture_id, {ROUTE: transport}) == "proposed"
    row = store.get(source.capture_id)
    assert row.schema_version == 6 and row.attempts == 2
    assert [(item.statement, item.basis) for item in row.proposals] == [("Implied.", "inferred")]


@pytest.mark.parametrize("version, attempts, basis", [
    (5, 0, "observed"),  # schema 5 predates the basis
    (6, 0, "inferred"),  # a user-staged statement has no extraction basis
    (5, 1, "observed"),
    (6, 1, None),  # a schema 6 extraction must carry its basis
])
def test_basis_must_match_the_row_version_and_origin(
    tmp_path: Path, version: int, attempts: int, basis: str | None,
) -> None:
    store, file, data = _staged_v5_row(tmp_path)
    data["schema_version"] = version
    data["attempts"] = attempts
    data["proposals"][0]["basis"] = basis
    if basis is None:
        del data["proposals"][0]["basis"]
    file.write_text(json.dumps(data))
    with pytest.raises(OSError, match="Invalid Memory Queue capture"):
        store.get(file.stem)
