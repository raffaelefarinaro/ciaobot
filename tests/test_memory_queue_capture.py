from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from ciao.memory_queue_capture import CaptureStore, ModelRoute, SourceRef, run_extraction


ROUTE = ModelRoute(provider="opencode", model="vendor/selected")


def test_capture_keeps_first_snapshot_and_route_across_concurrent_delivery(tmp_path: Path) -> None:
    source = SourceRef(workspace="work", kind="task_completion", source_id="task-1",
                       event_id="completion-1", chat_id="chat-1")

    def capture(index: int):
        return CaptureStore(tmp_path).capture(
            source, ModelRoute(provider="opencode", model=f"vendor/model-{index}"),
            f"evidence-{index}", private=False,
        )

    with ThreadPoolExecutor(max_workers=4) as pool:
        rows = list(pool.map(capture, range(8)))

    assert len(set(rows)) == 1
    first = rows[0]
    assert first == CaptureStore(tmp_path).get(source.capture_id)
    assert first.source == source
    assert first.evidence == "evidence-" + first.route.model.rsplit("-", 1)[1]
    assert (tmp_path / "memory-queue").stat().st_mode & 0o777 == 0o700
    assert (tmp_path / "memory-queue" / f"{source.capture_id}.json").stat().st_mode & 0o777 == 0o600


def test_source_identity_is_scoped_and_preserves_distinct_closures(tmp_path: Path) -> None:
    store = CaptureStore(tmp_path)
    sources = [
        SourceRef(workspace="work", kind="chat_archive", source_id="chat-1", event_id="archive-1"),
        SourceRef(workspace="work", kind="project_closure", source_id="project-1", event_id="closure-1"),
        SourceRef(workspace="work", kind="project_closure", source_id="project-1", event_id="closure-2"),
        SourceRef(workspace="home", kind="project_closure", source_id="project-1", event_id="closure-1"),
    ]
    for source in sources:
        store.capture(source, ROUTE, "same evidence", private=False)
    assert len({source.capture_id for source in sources}) == len(sources)
    assert [store.get(source.capture_id).source for source in sources] == sources


@pytest.mark.asyncio
async def test_no_exact_transport_means_no_dispatch_and_keeps_capture(tmp_path: Path) -> None:
    store = CaptureStore(tmp_path)
    source = SourceRef(workspace="work", kind="project_closure", source_id="project-1",
                       event_id="closure-1")
    capture = store.capture(source, ROUTE, "private workspace evidence", private=False)

    async def wrong_model_or_provider(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        pytest.fail("unsupported route must never receive evidence")

    result = await run_extraction(store, source.capture_id, {
        ModelRoute(provider="opencode", model="vendor/different"): wrong_model_or_provider,
        ModelRoute(provider="claude", model=ROUTE.model): wrong_model_or_provider,
    })

    assert result == "unavailable"
    assert CaptureStore(tmp_path).get(source.capture_id) == capture


@pytest.mark.asyncio
async def test_private_source_leaves_only_a_receipt_and_cannot_be_recaptured(tmp_path: Path) -> None:
    store = CaptureStore(tmp_path)
    source = SourceRef(workspace="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store.capture(source, ROUTE, "never persist this", private=True)
    store.capture(source, ROUTE, "never persist this", private=False)

    async def forbidden(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        pytest.fail("private source must never be dispatched")

    assert await run_extraction(store, source.capture_id, {ROUTE: forbidden}) == "private"
    file = tmp_path / "memory-queue" / f"{source.capture_id}.json"
    assert "never persist this" not in file.read_text()


@pytest.mark.asyncio
async def test_worker_claims_before_dispatch_and_only_stages_proposals(tmp_path: Path) -> None:
    store = CaptureStore(tmp_path)
    source = SourceRef(workspace="work", kind="task_completion", source_id="task/identity",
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
        return '{"proposals": [{"statement": "Keep weekly notes."}]}'

    task = asyncio.create_task(run_extraction(store, source.capture_id, {ROUTE: verified_transport}))
    await asyncio.wait_for(started.wait(), 2)
    assert await run_extraction(
        CaptureStore(tmp_path), source.capture_id, {ROUTE: verified_transport},
    ) == "claimed"
    finish.set()
    assert await task == "proposed"
    settled = store.get(source.capture_id)
    assert settled.source == source
    assert [proposal.statement for proposal in settled.proposals] == ["Keep weekly notes."]
    assert not settled.evidence


@pytest.mark.parametrize("response", [
    '{"proposals":[{"statement":"x","path":"AGENTS.md"}]}',
    '{"proposals":[{"statement":"x","tool":"shell"}]}',
    '{"proposals":[{"statement":"x"}],"operations":[]}',
    '{"proposals":[],"proposals":[{"statement":"x"}]}',
    '{"proposals":[{"statement":"too long' + "x" * 2000 + '"}]}',
    'not json',
])
@pytest.mark.asyncio
async def test_worker_refuses_invalid_or_action_shaped_model_output(
    tmp_path: Path, response: str,
) -> None:
    store = CaptureStore(tmp_path)
    source = SourceRef(workspace="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store.capture(source, ROUTE, "evidence", private=False)

    async def transport(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        return response

    assert await run_extraction(store, source.capture_id, {ROUTE: transport}) == "invalid_output"
    assert store.get(source.capture_id).proposals == ()
    assert not store.get(source.capture_id).evidence


def test_capture_refuses_an_unsafe_directory_and_does_not_follow_a_row_symlink(
    tmp_path: Path,
) -> None:
    store = CaptureStore(tmp_path)
    source = SourceRef(workspace="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    directory = tmp_path / "memory-queue"
    directory.mkdir(mode=0o755)
    with pytest.raises(OSError):
        store.capture(source, ROUTE, "evidence", private=False)
    directory.chmod(0o700)
    outside = tmp_path / "unrelated"
    outside.write_text("untouched")
    (directory / f"{source.capture_id}.json").symlink_to(outside)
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
from ciao.memory_queue_capture import CaptureStore, run_extraction

store = CaptureStore(Path(sys.argv[1]))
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
    source = SourceRef(workspace="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store = CaptureStore(tmp_path)
    store.capture(source, ROUTE, "snapshot", private=False)
    await crash_during_extraction(tmp_path, source.capture_id)

    reopened = CaptureStore(tmp_path)
    row = reopened.capture(source, ROUTE, "replacement", private=False)
    assert row.status == "claimed"
    assert row.evidence == "snapshot"
    calls = 0

    async def recovered(_model: str, evidence: str, *, instructions: str, request_id: str) -> str:
        nonlocal calls
        calls += 1
        assert json.loads(evidence)["text"] == "snapshot"
        assert request_id == (tmp_path / "remote-request").read_text()
        return '{"proposals":[{"statement":"Recovered."}]}'

    for _ in range(2):
        assert await run_extraction(reopened, source.capture_id, {ROUTE: recovered}) == "proposed"
    assert calls == 1
    finished = reopened.get(source.capture_id)
    assert not finished.evidence
    assert len(finished.proposals) == 1
    assert finished.proposals[0].statement == "Recovered."


@pytest.mark.asyncio
async def test_reconciliation_exhaustion_keeps_evidence_without_another_dispatch(tmp_path: Path) -> None:
    source = SourceRef(workspace="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store = CaptureStore(tmp_path)
    store.capture(source, ROUTE, "snapshot", private=False)
    for _ in range(2):
        await crash_during_extraction(tmp_path, source.capture_id)

    async def forbidden(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        pytest.fail("retry budget exhausted")

    assert await run_extraction(store, source.capture_id, {ROUTE: forbidden}) == "interrupted"
    assert store.get(source.capture_id).evidence == "snapshot"


@pytest.mark.asyncio
async def test_unknown_timeout_can_reconcile_with_same_request_key(tmp_path: Path) -> None:
    source = SourceRef(workspace="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store = CaptureStore(tmp_path)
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
    source = SourceRef(workspace="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store = CaptureStore(tmp_path)
    store.capture(source, ROUTE, "snapshot", private=False)
    settling = threading.Event()
    commit = threading.Event()
    settled = threading.Event()
    real_settle = store._settle

    def pause_before_settle(*args) -> None:
        settling.set()
        assert commit.wait(timeout=3)
        real_settle(*args)
        settled.set()

    monkeypatch.setattr(store, "_settle", pause_before_settle)

    async def transport(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
        return '{"proposals":[{"statement":"First and only result."}]}'

    worker = asyncio.create_task(run_extraction(store, source.capture_id, {ROUTE: transport}))
    try:
        assert await asyncio.to_thread(settling.wait, 2)
        worker.cancel()
        with pytest.raises(asyncio.CancelledError):
            await worker

        async def forbidden(_model: str, _evidence: str, *, instructions: str, request_id: str) -> str:
            pytest.fail("settlement still owns the lease")

        assert await run_extraction(
            CaptureStore(tmp_path), source.capture_id, {ROUTE: forbidden},
        ) == "claimed"
    finally:
        commit.set()
    assert await asyncio.to_thread(settled.wait, 2)
    assert store.get(source.capture_id).attempts == 1


@pytest.mark.asyncio
async def test_bound_is_enforced_on_evidence_after_redaction(tmp_path: Path) -> None:
    source = SourceRef(workspace="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store = CaptureStore(tmp_path)
    store.capture(source, ROUTE, "password: x\n" * 2_000 + " beyond budget", private=False)

    async def transport(_model: str, evidence: str, *, instructions: str, request_id: str) -> str:
        text = json.loads(evidence)["text"]
        assert len(text) == 24_000
        assert "password: x" not in text
        assert "beyond budget" not in text
        return '{"proposals":[]}'

    assert await run_extraction(store, source.capture_id, {ROUTE: transport}) == "empty"


def test_corrupt_row_is_neither_replayed_nor_replaced(tmp_path: Path) -> None:
    store = CaptureStore(tmp_path)
    source = SourceRef(workspace="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
    store.capture(source, ROUTE, "evidence", private=False)
    file = tmp_path / "memory-queue" / f"{source.capture_id}.json"
    data = json.loads(file.read_text())
    del data["schema_version"]
    corrupt = json.dumps(data)
    file.write_text(corrupt)
    with pytest.raises(OSError, match="Invalid Memory Queue capture"):
        store.capture(source, ROUTE, "replacement", private=False)
    assert file.read_text() == corrupt


@pytest.mark.asyncio
async def test_provider_failure_does_not_store_diagnostics_or_replay(tmp_path: Path) -> None:
    store = CaptureStore(tmp_path)
    source = SourceRef(workspace="work", kind="chat_archive", source_id="chat-1", event_id="archive-1")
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
    state = tmp_path / "memory-queue" / f"{source.capture_id}.json"
    assert "sensitive provider diagnostic" not in state.read_text()
