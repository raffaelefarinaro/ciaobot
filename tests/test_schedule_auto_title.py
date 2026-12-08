"""A schedule created from the web form without a title gets one (chat titler, else first line)."""

from __future__ import annotations

import asyncio
import dataclasses
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.schedules import ScheduleManager, ScheduleStore
from ciao.web import routes_api
from ciao.web.routes_api import create_schedule

PROMPT = "Summarise new support tickets\nThen post the digest."


class _Project:
    project_id = "proj-1"
    name = "General"
    workspace = "personal"
    kind = ""


class _ProjectChats:
    def __init__(self) -> None:
        self.titles: list[str | None] = []
        self.calls: list[dict[str, Any]] = []
        self.on_call: Any = None
        self.events = None

    def get_chat(self, chat_id: str) -> None:
        return None

    def get_project(self, project_id: str) -> _Project | None:
        return _Project() if project_id == "proj-1" else None

    def schedule_target_refusal(self, entry: object) -> str:
        return ""

    def schedule_effective_routing(self, entry: object) -> tuple[str, str, str]:
        return ("claude", "model-x", "personal")

    async def llm_title(self, user_text: str, assistant_text: str = "", **kwargs: Any) -> str | None:
        self.calls.append({"text": user_text, **kwargs})
        if self.on_call is not None:
            self.on_call()
        return self.titles.pop(0) if self.titles else None


@pytest.fixture
def app(tmp_path: Path) -> Starlette:
    runtime = tmp_path / ".runtime"
    runtime.mkdir()

    async def dispatch_to_web(*args: Any, **kwargs: Any) -> dict:
        return {"status": "ok"}

    app = Starlette(routes=[Route("/api/schedules", create_schedule, methods=["POST"])])
    app.state.schedule_manager = ScheduleManager(
        store=ScheduleStore(runtime), dispatch_to_web=dispatch_to_web,
        prepare_chat=lambda *a: None, chat_busy=lambda _c: False, chat_dispatchable=lambda _e: True,
    )
    app.state.project_chat_manager = _ProjectChats()
    app.state.config = SimpleNamespace(
        agent_root=lambda name: tmp_path / name, primary_workspace=lambda: "personal",
    )
    return app


def _create(app: Starlette, monkeypatch: pytest.MonkeyPatch, **body: Any) -> dict:
    # The background titler is exercised on its own below; here only the saved row matters.
    async def no_title(*args: Any) -> None:
        return None

    monkeypatch.setattr(routes_api, "_title_schedule", no_title)
    resp = TestClient(app).post("/api/schedules", json={
        "prompt": PROMPT, "frequency": "daily", "time": "09:00", "web_project_id": "proj-1", **body,
    })
    assert resp.status_code == 201, resp.text
    return resp.json()


def test_web_form_saves_the_first_line_at_once(app: Starlette, monkeypatch: pytest.MonkeyPatch) -> None:
    assert _create(app, monkeypatch, auto_title=True)["title"] == "Summarise new support tickets"


def test_scripts_and_named_schedules_are_left_alone(app: Starlette, monkeypatch: pytest.MonkeyPatch) -> None:
    assert _create(app, monkeypatch)["title"] == ""
    assert _create(app, monkeypatch, auto_title=True, title="Ticket digest")["title"] == "Ticket digest"


def _saved(app: Starlette, title: str) -> tuple[str, str]:
    entry = app.state.schedule_manager.create(
        daily_time_utc="09:00", prompt=PROMPT, model="", provider="", chat_id=0, timezone_name="UTC",
        days_of_week=[], frequency="daily", web_project_id="proj-1", workspace="personal", title=title,
    )
    return entry.schedule_id, app.state.schedule_manager.get_with_revision(entry.schedule_id)[1]


def _title(app: Starlette, schedule_id: str) -> str:
    return app.state.schedule_manager.get_with_revision(schedule_id)[0].title


def test_model_title_replaces_the_fallback(app: Starlette) -> None:
    pcm = app.state.project_chat_manager
    pcm.titles = ["Support ticket digest"]
    sid, revision = _saved(app, "Summarise new support tickets")
    asyncio.run(routes_api._title_schedule(app, sid, PROMPT, "Summarise new support tickets", revision))
    assert _title(app, sid) == "Support ticket digest"
    (call,) = pcm.calls
    assert call["provider"] == "claude" and call["source_model"] == "model-x"
    assert call["timeout_s"] == routes_api._SCHEDULE_TITLE_TIMEOUT_S


def test_failed_model_call_keeps_the_fallback(app: Starlette) -> None:
    sid, revision = _saved(app, "Summarise new support tickets")
    asyncio.run(routes_api._title_schedule(app, sid, PROMPT, "Summarise new support tickets", revision))
    assert _title(app, sid) == "Summarise new support tickets"


def test_late_answer_never_overwrites_a_title_set_meanwhile(app: Starlette) -> None:
    pcm = app.state.project_chat_manager
    pcm.titles = ["Support ticket digest"]
    sid, revision = _saved(app, "Summarise new support tickets")
    sm = app.state.schedule_manager

    def rename() -> None:
        entry, _revision = sm.get_with_revision(sid)
        sm.replace(dataclasses.replace(entry, title="My digest"), base=entry)

    pcm.on_call = rename
    asyncio.run(routes_api._title_schedule(app, sid, PROMPT, "Summarise new support tickets", revision))
    assert _title(app, sid) == "My digest"


def test_late_answer_is_dropped_when_the_prompt_changed_meanwhile(app: Starlette) -> None:
    pcm = app.state.project_chat_manager
    pcm.titles = ["Support ticket digest"]
    sid, revision = _saved(app, "Summarise new support tickets")
    sm = app.state.schedule_manager

    def edit_prompt() -> None:
        entry, _revision = sm.get_with_revision(sid)
        sm.replace(dataclasses.replace(entry, prompt="Summarise urgent tickets only"), base=entry)

    pcm.on_call = edit_prompt
    asyncio.run(routes_api._title_schedule(app, sid, PROMPT, "Summarise new support tickets", revision))
    entry, _revision = sm.get_with_revision(sid)
    assert (entry.title, entry.prompt) == ("Summarise new support tickets", "Summarise urgent tickets only")


def test_shutdown_cancels_a_pending_title_call(app: Starlette) -> None:
    async def scenario() -> bool:
        started = asyncio.Event()

        async def hang(*args: Any, **kwargs: Any) -> str:
            started.set()
            await asyncio.sleep(3600)
            return "never"

        app.state.project_chat_manager.llm_title = hang
        sid, revision = _saved(app, "Summarise new support tickets")
        task = asyncio.create_task(routes_api._title_schedule(app, sid, PROMPT, "Summarise new support tickets", revision))
        routes_api._SCHEDULE_TITLE_TASKS.add(task)
        task.add_done_callback(routes_api._SCHEDULE_TITLE_TASKS.discard)
        await started.wait()
        await routes_api._cancel_schedule_titles()
        return task.cancelled()

    assert asyncio.run(scenario())
    assert not routes_api._SCHEDULE_TITLE_TASKS
