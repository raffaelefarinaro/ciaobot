"""Artifact targets use the ordinary schedule pipeline and workspace boundaries."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import Mock

import pytest
from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.artifacts import ArtifactStore
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.schedules import ScheduleConflict, ScheduleManager, ScheduleStore
from ciao.sessions import StateStore
from ciao.transcripts import TranscriptStore
from ciao.web import routes_api
from ciao.web.project_chats import ProjectChatManager


def _manager(root: Path) -> ProjectChatManager:
    runtime = root / ".runtime"
    runtime.mkdir(exist_ok=True)
    config = CiaoConfig(
        pwa_auth_token="test", workspace_root=root, state_path=runtime / "state.json",
        media_root=runtime / "media",
        workspaces={name: WorkspaceConfig(name=name, vault_root=f"vault/{name}")
                    for name in ("personal", "work")},
    )
    for workspace in config.workspace_names():
        config.workspace_vault_root(workspace).mkdir(parents=True, exist_ok=True)
    return ProjectChatManager(
        config, state_store=StateStore(config.state_path, root, config.media_root),
        transcript_store=TranscriptStore(runtime, root / "transcripts"),
        path=runtime / "web_projects.json",
    )


def _create(manager, key, workspace="work", **kwargs):
    return manager.create(
        daily_time_utc="09:00", prompt="Update figures.", model="", chat_id=0,
        artifact_id=key, workspace=workspace, **kwargs,
    )


def test_browser_artifact_target_round_trip(tmp_path: Path) -> None:
    pcm = _manager(tmp_path)
    artifacts = ArtifactStore(pcm._workspace_vault_root("work"))
    key = artifacts.create("Weekly figures", "<main>Report</main>")["id"]
    app = Starlette(routes=[
        Route("/schedules", routes_api.create_schedule, methods=["POST"]),
        Route("/schedules", routes_api.list_schedules),
        Route("/schedules/{schedule_id}", routes_api.schedule_detail, methods=["PATCH"]),
        Route("/run/{schedule_id}", routes_api.run_schedule_now, methods=["POST"]),
    ])
    app.state.project_chat_manager = pcm
    app.state.schedule_manager = ScheduleManager(ScheduleStore(tmp_path))
    body = dict(artifact_id=key, workspace="work", frequency="interval", interval_minutes=15,
                prompt="Update the report.")
    with TestClient(app) as client:
        for bad in ({"workspace": "personal"}, {"workspace": ""}, {"artifact_id": 4},
                    {"web_chat_id": "chat-1"}, {"web_project_id": "proj-1"}):
            assert client.post("/schedules", json=body | bad).status_code == 400
        response = client.post("/schedules", json=body)
        assert response.status_code == 201, response.text
        row = response.json()
        assert row["artifact_id"] == key and row["context_label"] == "Weekly figures"
        sid = row["schedule_id"]
        url = f"/schedules/{sid}"
        project = pcm.find_project("General", "work")
        updated = client.patch(url, json={"web_project_id": project.project_id, "artifact_id": ""}).json()
        assert not updated["artifact_id"] and updated["revision"] != row["revision"]
        assert client.patch(url, json={"artifact_id": key}).status_code == 200
        [listed] = client.get("/schedules").json()
        assert listed["artifact_id"] == key and listed["web_project_id"] is None
        artifacts.update(key, archived=True)
        [listed] = client.get("/schedules").json()
        assert not listed["context_available"]
        assert client.post(f"/run/{sid}").status_code == 400
        assert client.patch(url, json={"enabled": False}).status_code == 200
        assert client.patch(url, json={"enabled": True}).status_code == 400
        assert not ScheduleStore(tmp_path).get(sid).enabled


def test_archive_preserves_manual_pauses_and_workspace(tmp_path: Path) -> None:
    notify = Mock()
    store = ScheduleStore(tmp_path)
    manager = ScheduleManager(store, on_change=notify)
    first, second, manual = [_create(manager, "report") for _ in range(3)]
    foreign = _create(manager, "report", workspace="personal")
    manual.enabled = False
    store.replace(manual)
    rev = store.revision(first.schedule_id)
    assert set(manager.pause_artifact("work", "report")) == {first.schedule_id, second.schedule_id}
    assert manager.pause_artifact("work", "report") == []
    assert store.revision(first.schedule_id) != rev
    assert store.get(foreign.schedule_id).enabled
    assert not store.get(manual.schedule_id).artifact_paused
    assert ScheduleStore(tmp_path).get(first.schedule_id).artifact_paused
    manager.resume_artifact("work", "report")
    assert store.get(first.schedule_id).enabled and store.get(second.schedule_id).enabled
    assert not store.get(manual.schedule_id).enabled
    assert notify.call_count == 2
    manager.pause_artifact("work", "report")
    manager.resume_artifact("work", "report", resume=False)
    assert not store.get(first.schedule_id).enabled
    assert manager.resume_artifact("work", "report") == []


def test_concurrent_retargets_cannot_merge_into_a_mixed_binding(tmp_path: Path) -> None:
    store = ScheduleStore(tmp_path)
    base = _create(store, "first")
    store.replace(replace(base, artifact_id="second"), base=base)
    with pytest.raises(ScheduleConflict):
        store.replace(replace(base, artifact_id="", web_project_id="other"), base=base)
    assert store.get(base.schedule_id).artifact_id == "second"


@pytest.mark.asyncio
async def test_unavailable_artifact_cannot_start_command_or_consume_once(tmp_path: Path) -> None:
    pcm = _manager(tmp_path)
    artifacts = ArtifactStore(pcm._workspace_vault_root("work"))
    key = artifacts.create("Report", "<main>Original</main>")["id"]
    store = ScheduleStore(tmp_path)
    dispatch = Mock()
    manager = ScheduleManager(store, target_refusal=pcm.schedule_target_refusal, dispatch_to_web=dispatch)
    now = datetime(2026, 12, 20, 9, tzinfo=UTC)
    entry = _create(manager, key, frequency="once", timezone_name="UTC",
                    run_at_date=now.date().isoformat(), command="echo refresh")
    artifacts.update(key, archived=True)
    await manager.tick(now)
    assert store.get(entry.schedule_id).last_status == "error"
    artifacts.delete(key)
    assert (await manager.dispatch_now(entry.schedule_id))["status"] == "refused"
    assert not store.get(entry.schedule_id).last_dispatched_at
    assert not manager._run_tasks
    dispatch.assert_not_called()


@pytest.mark.asyncio
async def test_fresh_run_reads_current_project_and_revision(tmp_path: Path, monkeypatch, caplog) -> None:
    pcm = _manager(tmp_path)
    artifacts = ArtifactStore(pcm._workspace_vault_root("work"))
    item = artifacts.create("Report", "<main>Original</main>")
    key = item["id"]
    entry = _create(ScheduleStore(tmp_path), key)
    first = pcm.prepare_schedule_chat(entry, entry.prompt, "opus", "auto", "claude")
    assert pcm.get_chat(first).project_id == pcm.find_project("General", "work").project_id
    project = pcm.create_project("Reports", workspace="work")
    item = artifacts.update(key, project_id=project.project_id)
    second = pcm.prepare_schedule_chat(entry, entry.prompt, "opus", "auto", "claude")
    assert second != first and pcm.get_chat(second).project_id == project.project_id

    class Stream:
        user_stopped = False

        async def subscribe(self):
            yield {"type": "result", "text": "Failed to fetch", "is_error": True}

    start = Mock(return_value=Stream())
    monkeypatch.setattr(pcm, "start_stream", start)
    monkeypatch.setattr("ciao.web.schedule_dispatch.job_runs.record_run", lambda row: None)
    result = await pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude", target_chat_id=second)
    assert result["status"] == "error"
    assert not any(record.exc_info for record in caplog.records)
    assert start.call_args.kwargs["unattended"] is True
    prompt = start.call_args.args[1]
    for text in (f"{item['folder']}/README.md", f"artifact_id={key}", "action publish",
                 f"expected_revision={item['revision']}", "data_json", "html", "summary",
                 "Never edit the live files directly"):
        assert text in prompt
    assert artifacts.get(key)["revision"] == item["revision"]
    reloaded = _manager(tmp_path)
    assert set(reloaded.artifact_run_chat_ids("work", key)) == {first, second}
    assert reloaded.get_chat(second).schedule_artifact_id == key
    assert not reloaded.get_chat(second).artifact_id
    assert not pcm.artifact_run_chat_ids("personal", key)
    # A retry can outlive the scheduler's task. A sibling must not stream
    # concurrently even after that task's claim was released.
    with monkeypatch.context() as patch:
        patch.setattr(pcm, "chat_stream_active", lambda cid: cid == first)
        sibling = await pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude", target_chat_id=second)
        assert sibling["status"] == "busy"
        assert not pcm._artifact_retry_available(pcm.get_chat(second))
        assert start.call_count == 1
    for bad_project in ("gone", pcm.find_project("General", "personal").project_id):
        artifacts.update(key, project_id=bad_project)
        assert pcm.schedule_target_refusal(entry)
        assert not pcm._artifact_retry_available(pcm.get_chat(second))
        with pytest.raises(ValueError):
            pcm.prepare_schedule_chat(entry, entry.prompt, "opus", "auto", "claude")


@pytest.mark.asyncio
@pytest.mark.parametrize("first_interval", [True, False])
async def test_sibling_schedules_claim_before_dispatch_and_release(tmp_path: Path, first_interval: bool) -> None:
    gate = asyncio.Event()

    async def dispatch(*args, **kwargs):
        await gate.wait()
        return {"status": "ok"}

    prepare = Mock(return_value="fresh")
    manager = ScheduleManager(ScheduleStore(tmp_path), prepare_chat=prepare, dispatch_to_web=dispatch)
    daily = _create(manager, "a", frequency="daily")
    interval = _create(manager, "a", frequency="interval", interval_minutes=15)
    first, second = (interval, daily) if first_interval else (daily, interval)
    assert (await manager.dispatch_now(first.schedule_id))["chat_id"] == "fresh"
    assert (await manager.dispatch_now(second.schedule_id))["status"] == "busy"
    with pytest.raises(ScheduleConflict):
        manager.pause_artifact("work", "a")
    assert prepare.call_count == 1
    other = _create(manager, "a", workspace="personal")
    assert (await manager.dispatch_now(other.schedule_id))["chat_id"] == "fresh"
    gate.set()
    await asyncio.gather(*manager._run_tasks)
    assert (await manager.dispatch_now(second.schedule_id))["chat_id"] == "fresh"
    await asyncio.gather(*manager._run_tasks)


@pytest.mark.asyncio
@pytest.mark.parametrize("catch_up", [False, True])
@pytest.mark.parametrize("change", ["none", "pause", "resume", "retarget", "workspace", "missing", "delete", "manual"])
async def test_busy_weekly_artifact_slot_waits_for_a_later_tick(tmp_path: Path, catch_up: bool, change: str) -> None:
    store = ScheduleStore(tmp_path)
    gate = asyncio.Event()
    prepared = []
    unavailable = False

    def prepare(entry, *args):
        prepared.append(entry.schedule_id)
        return f"chat-{len(prepared)}"

    async def dispatch(*args, **kwargs):
        await gate.wait()
        return {"status": "ok"}

    manager = ScheduleManager(
        store, prepare_chat=prepare, dispatch_to_web=dispatch,
        target_refusal=lambda entry: "archived" if unavailable else "",
    )
    rows = [_create(manager, "report", frequency="weekly", days_of_week=["mon"], timezone_name="UTC")
            for _ in range(2)]
    for row in rows:
        store.replace(replace(row, created_at="2026-01-01T00:00:00Z"))
    slot = datetime(2026, 12, 21, 9, tzinfo=UTC)
    now = slot + timedelta(hours=16) if catch_up else slot
    if catch_up:
        assert len(await manager.catch_up(now)) == 1
    else:
        await manager.tick(now)
    assert len(prepared) == 1
    waiting = next(row for row in rows if row.schedule_id not in prepared)
    sid = waiting.schedule_id
    await manager.tick(now + timedelta(seconds=20))
    assert len(prepared) == 1 and not store.get(sid).last_dispatch_id
    if change in {"pause", "resume"}:
        store.replace(replace(store.get(sid), enabled=False))
        if change == "resume":
            store.replace(replace(store.get(sid), enabled=True))
    elif change == "retarget":
        store.replace(replace(store.get(sid), artifact_id="other"))
    elif change == "workspace":
        store.replace(replace(store.get(sid), workspace="personal"))
    elif change == "missing":
        unavailable = True
    elif change == "delete":
        store.delete(sid)
    await manager.tick(now + timedelta(seconds=40))
    await manager.tick(now + timedelta(minutes=2))
    assert len(prepared) == 1
    gate.set()
    await asyncio.gather(*manager._run_tasks)
    later = now + timedelta(minutes=3)
    if change == "manual":
        await manager.dispatch_now(sid, now=later)
        await asyncio.gather(*manager._run_tasks)
    await manager.tick(later)
    await asyncio.gather(*manager._run_tasks)
    await manager.tick(later + timedelta(seconds=20))
    assert prepared.count(sid) == (1 if change in {"none", "manual"} else 0)
    if change == "none":
        assert store.get(sid).last_triggered_on == "2026-12-21"
        assert store.get(sid).last_dispatched_at == later.isoformat(timespec="seconds")


@pytest.mark.asyncio
async def test_deferred_catch_up_spends_failed_slot_recovery_once(tmp_path: Path) -> None:
    store = ScheduleStore(tmp_path)
    gate = asyncio.Event()

    async def dispatch(*args, **kwargs):
        await gate.wait()
        return {"status": "ok"}

    manager = ScheduleManager(store, prepare_chat=Mock(return_value="chat"), dispatch_to_web=dispatch)
    blocker = _create(manager, "report", frequency="manual")
    weekly = _create(manager, "report", frequency="weekly", days_of_week=["mon"], timezone_name="UTC")
    now = datetime(2026, 12, 22, 1, tzinfo=UTC)
    store.replace(replace(
        weekly, created_at="2026-01-01T00:00:00Z", last_triggered_on="2026-12-21",
        last_dispatched_at="2026-12-21T09:00:00Z", last_status="error", last_dispatch_id="2026-12-21#abc",
    ))
    await manager.dispatch_now(blocker.schedule_id, now=now)
    assert await manager.catch_up(now) == []
    gate.set()
    await asyncio.gather(*manager._run_tasks)
    await manager.tick(now + timedelta(minutes=3))
    await asyncio.gather(*manager._run_tasks)
    recovered = store.get(weekly.schedule_id)
    assert recovered.last_recovered_on == recovered.last_triggered_on == "2026-12-21"
    store.replace(replace(recovered, last_status="error"))
    assert await manager.catch_up(now + timedelta(minutes=4)) == []
