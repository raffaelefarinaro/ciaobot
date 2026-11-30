from types import SimpleNamespace
import asyncio

from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.routing import Route
from starlette.testclient import TestClient
from itsdangerous import URLSafeTimedSerializer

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
    draft = store.create_draft(source_chat_id="source", workspace="work", fields={"title": "T"})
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
