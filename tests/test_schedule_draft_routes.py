from types import SimpleNamespace
import asyncio

from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.routing import Route
from starlette.testclient import TestClient
from itsdangerous import URLSafeTimedSerializer
import pytest

from ciao.schedules import ScheduleManager, ScheduleStore
from ciao.web.auth import AuthMiddleware, SESSION_COOKIE
from ciao.web.routes_api import get_schedule_draft, create_schedule_draft


def test_draft_read_commit_replay_and_source_lifetime(tmp_path):
    project = SimpleNamespace(project_id="project", workspace="work", name="Work", kind="user")
    chat = SimpleNamespace(project_id="project", archived=False)
    class PCM:
        _config = SimpleNamespace(workspace_names=lambda: ["work"])
        def get_chat(self, chat_id):
            return chat if chat_id == "source" else None
        def get_project(self, project_id):
            return project if project_id == "project" else None
    store = ScheduleStore(tmp_path)
    draft = store.create_draft(source_chat_id="source", source_project_id="project", workspace="work", fields={"title": "T"})
    serializer = URLSafeTimedSerializer("test-secret")
    app = Starlette(routes=[
        Route("/api/schedule-drafts/{draft_id}", get_schedule_draft, methods=["GET"]),
        Route("/api/schedule-drafts/{draft_id}/create", create_schedule_draft, methods=["POST"]),
    ], middleware=[Middleware(AuthMiddleware, serializer=serializer)])
    app.state.schedule_manager = ScheduleManager(store=store)
    app.state.project_chat_manager = PCM()
    client = TestClient(app)
    url = f"/api/schedule-drafts/{draft['draft_id']}"
    assert client.get(url).status_code == 401
    client.cookies.set(SESSION_COOKIE, serializer.dumps({"user": "owner"}))
    assert client.post(url + "/create", json={}, headers={"Origin": "http://evil.example"}).status_code == 403
    response = client.get(url)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {"state": "draft", "draft_id": draft["draft_id"],
                               "workspace": "work", "fields": {"title": "T"}}
    assert not store.list_entries()
    body = {"workspace": "work", "web_project_id": "project", "frequency": "daily",
            "time": "09:00", "timezone": "UTC", "prompt": "Run"}
    assert client.post(url + "/create", json={**body, "web_project_id": "missing"}).status_code == 400
    assert client.post(url + "/create", json={**body, "frequency": "weekly"}).status_code == 400
    chat.archived = True
    assert client.post(url + "/create", json=body).status_code == 404
    assert not store.list_entries()
    chat.archived = False
    original_get_chat = app.state.project_chat_manager.get_chat
    def archive_after_validation(chat_id):
        found = original_get_chat(chat_id)
        if found:
            asyncio.get_running_loop().call_soon(setattr, chat, "archived", True)
        return found
    app.state.project_chat_manager.get_chat = archive_after_validation
    created = client.post(url + "/create", json=body)
    assert created.status_code == 201, created.text
    assert chat.archived
    replay = client.post(url + "/create", json={"mode": "forbidden"})
    assert replay.status_code == 200
    assert replay.json()["schedule"]["schedule_id"] == created.json()["schedule"]["schedule_id"]
    assert len(store.list_entries()) == 1
    assert client.get(url).json()["state"] == "created"


@pytest.mark.parametrize("frequency", ["manual", "interval", "daily"])
def test_draft_timezone_only_required_for_wall_clock(tmp_path, frequency):
    project = SimpleNamespace(project_id="project", workspace="work", name="Work", kind="user")
    chat = SimpleNamespace(project_id="project", archived=False)
    class PCM:
        _config = SimpleNamespace(workspace_names=lambda: ["work"])
        def get_chat(self, chat_id):
            return chat if chat_id == "source" else None
        def get_project(self, project_id):
            return project if project_id == "project" else None
    store = ScheduleStore(tmp_path)
    draft = store.create_draft(source_chat_id="source", source_project_id="project", workspace="work", fields={})
    app = Starlette(routes=[Route("/api/schedule-drafts/{draft_id}/create", create_schedule_draft, methods=["POST"])])
    app.state.schedule_manager = ScheduleManager(store=store)
    app.state.project_chat_manager = PCM()
    body = {"workspace": "work", "web_project_id": "project", "frequency": frequency,
            "prompt": "Run", "time": "09:00", "interval_minutes": 10}
    url = f"/api/schedule-drafts/{draft['draft_id']}/create"
    client = TestClient(app)
    assert client.post(url, json={**body, "timezone": "not-a-zone"}).status_code == 400
    assert not store.list_entries()
    response = client.post(url, json=body)
    if frequency == "daily":
        assert response.status_code == 400
        assert not store.list_entries()
    else:
        assert response.status_code == 201, response.text
        assert response.json()["schedule"]["timezone_name"] == "Europe/Zurich"


def test_same_workspace_source_move_and_legacy_draft_fail_closed(tmp_path):
    projects = {key: SimpleNamespace(project_id=key, workspace="work", name=key, kind="user")
                for key in ("one", "two")}
    chat = SimpleNamespace(project_id="one", archived=False)
    class PCM:
        _config = SimpleNamespace(workspace_names=lambda: ["work"])
        def get_chat(self, chat_id):
            return chat if chat_id == "source" else None
        def get_project(self, project_id):
            return projects.get(project_id)
    store = ScheduleStore(tmp_path)
    draft = store.create_draft(source_chat_id="source", source_project_id="one", workspace="work", fields={})
    app = Starlette(routes=[
        Route("/api/schedule-drafts/{draft_id}", get_schedule_draft, methods=["GET"]),
        Route("/api/schedule-drafts/{draft_id}/create", create_schedule_draft, methods=["POST"]),
    ])
    app.state.schedule_manager = ScheduleManager(store=store)
    app.state.project_chat_manager = PCM()
    client = TestClient(app)
    url = f"/api/schedule-drafts/{draft['draft_id']}"
    body = {"workspace": "work", "web_project_id": "two", "frequency": "manual", "prompt": "Run"}
    chat.project_id = "two"
    assert client.get(url).status_code == 404
    assert client.post(url + "/create", json=body).status_code == 404
    assert not store.list_entries()
    chat.project_id = "one"
    data = store._load_for_write()
    del data["schedule_drafts"][draft["draft_id"]]["source_project_id"]
    store._save(data)
    assert client.get(url).status_code == 404
    assert client.post(url + "/create", json=body).status_code == 404


def test_source_move_queued_during_commit_happens_after_commit(tmp_path):
    projects = {key: SimpleNamespace(project_id=key, workspace="work", name=key, kind="user")
                for key in ("one", "two")}
    chat = SimpleNamespace(project_id="one", archived=False)
    class PCM:
        _config = SimpleNamespace(workspace_names=lambda: ["work"])
        def get_chat(self, chat_id):
            if chat_id != "source":
                return None
            asyncio.get_running_loop().call_soon(setattr, chat, "project_id", "two")
            return chat
        def get_project(self, project_id):
            return projects.get(project_id)
    store = ScheduleStore(tmp_path)
    draft = store.create_draft(source_chat_id="source", source_project_id="one", workspace="work", fields={})
    app = Starlette(routes=[Route("/api/schedule-drafts/{draft_id}/create", create_schedule_draft, methods=["POST"])])
    app.state.schedule_manager = ScheduleManager(store=store)
    app.state.project_chat_manager = PCM()
    url = f"/api/schedule-drafts/{draft['draft_id']}/create"
    body = {"workspace": "work", "web_project_id": "two", "frequency": "manual", "prompt": "Run"}
    client = TestClient(app)
    response = client.post(url, json=body)
    assert response.status_code == 201
    assert chat.project_id == "two"
    assert client.post(url, json={}).status_code == 200
    assert len(store.list_entries()) == 1
