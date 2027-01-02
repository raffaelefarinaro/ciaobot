"""Captured activity: named excerpts with their replies, and who has to check them."""

from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from ciao import job_runs, memory_queue_capture
from ciao.memory_queue_capture import CaptureStore, ModelRoute, SourceRef
from ciao.memory_queue_intake import capture_chat_archive
from ciao.models import AgentRequest, ChatContext
from ciao.schedules import CARE_SCHEDULE_BASE_ID, ScheduleStore, system_schedule_id
from ciao.web.app import create_app
from ciao.web.transcript_service import read_archived_transcript
from tests.test_workspace_archive import _app

PATH = "/api/memory/managed-queue?workspace=work&activity=1"


@pytest.fixture
def world(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr("ciao.web.routes_auth._login_attempts", {})
    _, config, manager, _ = _app(tmp_path.resolve())
    config.persist_workspace_registry()
    workspace = config.workspace("work")
    assert workspace is not None
    app = create_app(config)
    app.state.project_chat_manager = manager
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 5000))
    assert client.get(PATH).status_code == 401
    assert client.post("/api/auth", json={"token": config.pwa_auth_token}).status_code == 200
    clock = iter(datetime(2027, 1, 1, tzinfo=UTC) + timedelta(minutes=n) for n in range(500))

    def capture(name: str, provider: str = "claude", kind: str = "task_completion") -> str:
        source = SourceRef(workspace_lifetime_id=workspace.lifetime_id, kind=kind, source_id=name, event_id=name)
        store = CaptureStore(config.state_path.parent, workspace, clock=lambda: next(clock))
        store.capture(source, ModelRoute(provider=provider, model="m"), name, private=False)
        return source.capture_id

    return config, manager, workspace, client, capture


async def archived_chat(config, manager, workspace, *turns: tuple[str, str]):
    project = manager.create_project("Garden Club", workspace="work")
    chat = manager.create_chat(project.project_id, title="Plan the newsletter")
    ctx = ChatContext.for_web(chat.chat_id)
    for prompt, answer in turns:
        manager._transcripts.record_turn(
            ctx=ctx, request=AgentRequest(prompt=prompt, model=chat.model, mode=chat.mode), response_text=answer,
            effective_model=chat.model, session_id=None, usage={}, quota={}, input_kind="text", origin="",
        )
    archive = await manager.archive_chat(chat.chat_id)
    assert archive is not None
    # The installed engine archives below the workspace's chats root.
    path = config.chats_root("work") / chat.chat_id / chat.provider / archive.path.name
    path.parent.mkdir(parents=True)
    archive.path.rename(path)
    capture_chat_archive(config, workspace, chat.chat_id, archive.queue_evidence, provider="claude", model=chat.model)
    return project, chat


@pytest.mark.asyncio
async def test_a_chat_shows_its_current_title_project_and_replies(world) -> None:
    config, manager, workspace, client, _ = world
    _, chat = await archived_chat(config, manager, workspace, ("Plan it.", "Always on Tuesday?"), ("yes, always", "Done."))
    response = client.get(PATH)
    assert response.headers["cache-control"] == "no-store"
    page = response.json()
    row, = page["captures"]
    assert (row["title"], row["project"], row["chat_id"]) == ("Plan the newsletter", "Garden Club", chat.chat_id)
    assert row["messages"] == [
        {"reply": "", "text": "Plan it."}, {"reply": "Always on Tuesday?", "text": "yes, always"},
    ]
    assert (row["check"], row["check_reason"], page["waiting"], page["manual"]) == ("automatic", None, 1, 0)
    manager.get_chat(chat.chat_id).title = "Renamed"
    assert client.get(PATH).json()["captures"][0]["title"] == "Renamed"
    assert read_archived_transcript(manager, "personal", chat.chat_id) is None

    path = manager._locate_archive(chat.chat_id, manager.get_chat(chat.chat_id).archive_path)
    path.unlink()
    row, = client.get(PATH).json()["captures"]
    assert row["messages"] is None and row["chat_id"] is None and row["evidence"] == "Plan it.\n\nyes, always"
    del manager._chats[chat.chat_id]
    row, = client.get(PATH).json()["captures"]
    assert row["title"] is None and row["project"] is None


def test_manual_excerpts_come_first_and_pages_follow_date(world, monkeypatch: pytest.MonkeyPatch) -> None:
    config, _, _, client, capture = world
    monkeypatch.setattr(memory_queue_capture, "_REVIEW_PAGE_SIZE", 2)
    monkeypatch.setattr(config, "disabled_providers", ("opencode",))
    capture("old")
    codex = capture("codex", provider="codex")
    capture("middle")
    capture("off", provider="opencode")
    capture("new")
    first = client.get(PATH).json()
    assert [row["evidence"] for row in first["captures"]] == ["off", "codex"]
    assert [row["check_reason"] for row in first["captures"]] == ["disabled", "unsupported"]
    assert (first["manual"], first["waiting"]) == (2, 3)
    # The last row on a page can be handled before the next page is read.
    assert client.post(PATH, json={"action": "discard", "capture_id": codex}).status_code == 200
    second = client.get(f"{PATH}&after={first['next_after']}").json()
    assert [row["evidence"] for row in second["captures"]] == ["new", "middle"]
    third = client.get(f"{PATH}&after={second['next_after']}").json()
    assert [row["evidence"] for row in third["captures"]] == ["old"] and third["next_after"] is None
    assert client.get(f"{PATH}&after=../x").status_code == 400


def test_last_check_marks_retries_and_care_pause(world, monkeypatch: pytest.MonkeyPatch) -> None:
    config, manager, _, client, capture = world
    failed = capture("failed")
    capture("fine")
    assert client.get(PATH).json()["last_check"] is None
    run = {"ended_at": "2027-01-02T06:04:00+00:00", "status": "ok",
           "extra": {"workspace": "work", "checked": 30, "with_suggestions": 4, "unreachable": [failed]}}
    monkeypatch.setattr(job_runs, "load_runs", lambda _limit: {"memory_drafting": {"recent": [run]}})
    page = client.get(PATH).json()
    assert page["last_check"] == {"at": run["ended_at"], "checked": 30, "with_suggestions": 4}
    assert {row["evidence"]: row["check"] for row in page["captures"]} == {"failed": "retrying", "fine": "automatic"}
    assert page["care_paused"] is False

    class Paused:
        enabled = False

    store = ScheduleStore(config.state_path.parent, workspace_names=config.workspace_names)
    asked: list[str] = []
    monkeypatch.setattr(store, "get", lambda schedule_id: asked.append(schedule_id) or Paused())
    manager.schedule_store = store
    assert client.get(PATH).json()["care_paused"] is True
    assert asked == [system_schedule_id(CARE_SCHEDULE_BASE_ID, "work")]


def test_history_holds_decisions_without_waiting_excerpts(world) -> None:
    _, _, _, client, capture = world
    staged = capture("staged")
    capture("waiting")
    assert client.post(PATH, json={"action": "stage", "capture_id": staged, "statement": "A fact."}).status_code == 200
    page = client.get(PATH).json()
    assert (page["history"], page["waiting"]) == (1, 1)
    history = client.get("/api/memory/managed-queue?workspace=work&history=1").json()
    assert history["captures"] == [] and [row["statement"] for row in history["proposals"]] == ["A fact."]
