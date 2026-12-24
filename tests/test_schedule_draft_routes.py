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


def test_saved_prompt_proposal_is_signed_revision_bound_and_cannot_create(tmp_path):
    store = ScheduleStore(tmp_path)
    entry = store.create(prompt="Current", frequency="manual", workspace="work",
                         daily_time_utc="", model="", chat_id=0)
    schedules = ScheduleManager(store=store)
    _, revision = schedules.get_with_revision(entry.schedule_id)
    draft = store.create_draft(
        source_chat_id="source", source_project_id="project", workspace="work",
        fields={"prompt": "Revised"}, edit_target=(entry.schedule_id, revision),
    )
    project = SimpleNamespace(project_id="project", workspace="work", archived=False)
    chat = SimpleNamespace(project_id="project", archived=False)
    serializer = URLSafeTimedSerializer("test-secret")
    app = Starlette(routes=[
        Route("/api/schedule-drafts/{draft_id}", get_schedule_draft, methods=["GET"]),
        Route("/api/schedule-drafts/{draft_id}/create", create_schedule_draft, methods=["POST"]),
    ], middleware=[Middleware(AuthMiddleware, serializer=serializer)])
    app.state.schedule_manager = schedules
    app.state.project_chat_manager = SimpleNamespace(
        get_chat=lambda key: chat if key == "source" else None,
        get_project=lambda key: project if key == "project" else None,
    )
    client = TestClient(app)
    url = f"/api/schedule-drafts/{draft['draft_id']}"
    assert client.get(url).status_code == 401
    client.cookies.set(SESSION_COOKIE, serializer.dumps({"user": "owner"}))
    response = client.get(url)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {
        "state": "prompt_edit", "draft_id": draft["draft_id"], "workspace": "work",
        "schedule_id": entry.schedule_id, "revision": revision, "title": entry.title,
        "current_prompt": "Current", "prompt": "Revised",
    }
    assert client.post(url + "/create", json={"frequency": "manual", "prompt": "Wrong"}).status_code == 404
    assert [row.prompt for row in store.list_entries()] == ["Current"]
    entry.prompt = "A concurrent edit"
    store.replace(entry)
    assert client.get(url).status_code == 409
    assert [row.prompt for row in store.list_entries()] == ["A concurrent edit"]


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


def test_command_draft_requires_signed_approval_for_exact_command_and_chat(tmp_path):
    command = "gh pr checks 17 --repo example/repo"
    store = ScheduleStore(tmp_path)
    draft = store.create_draft(
        source_chat_id="source", source_project_id="project", workspace="work",
        fields={"command": command, "chat_id": "source"},
    )
    serializer = URLSafeTimedSerializer("test-secret")
    app = Starlette(routes=[
        Route("/api/schedule-drafts/{draft_id}/create", create_schedule_draft, methods=["POST"]),
    ], middleware=[Middleware(AuthMiddleware, serializer=serializer)])
    project = SimpleNamespace(project_id="project", workspace="work", name="Work", kind="user")
    chat = SimpleNamespace(project_id="project", archived=False, title="Watcher", helper={})
    app.state.schedule_manager = ScheduleManager(store=store)
    app.state.project_chat_manager = SimpleNamespace(
        _config=SimpleNamespace(
            workspace_names=lambda: ["work"],
            workspace=lambda _: SimpleNamespace(_lifetime_persisted=True, lifetime_id="work-lifetime"),
        ),
        get_chat=lambda key: chat if key in {"source", "other"} else None,
        get_project=lambda key: project if key == "project" else None,
    )
    client = TestClient(app)
    url = f"/api/schedule-drafts/{draft['draft_id']}/create"
    body = {"workspace": "work", "web_chat_id": "source", "frequency": "interval",
            "interval_minutes": 5, "prompt": "Report when merged.", "command": command}
    assert client.post(url, json={**body, "approve_command": True}).status_code == 401
    client.cookies.set(SESSION_COOKIE, serializer.dumps({"user": "owner"}))
    assert client.post(url, json=body).status_code == 400
    body["approve_command"] = True
    assert client.post(url, json={**body, "web_chat_id": "other"}).status_code == 400
    assert client.post(url, json={**body, "command": command.replace("17", "18")}).status_code == 400
    assert not store.list_entries()
    created = client.post(url, json=body)
    assert created.status_code == 201, created.text
    entry, = store.list_entries()
    assert entry.command == command and entry.web_chat_id == "source"
    assert entry.command_approval == entry.command_scope_key("project", "work-lifetime")


def test_a_command_proposed_for_a_project_is_editable_but_never_runs_unapproved(tmp_path):
    projects = {"project": SimpleNamespace(project_id="project", workspace="work", name="Work", kind="user")}
    chat = SimpleNamespace(project_id="project", archived=False)
    store = ScheduleStore(tmp_path)
    app = Starlette(routes=[Route("/api/schedule-drafts/{draft_id}/create", create_schedule_draft, methods=["POST"])])
    app.state.schedule_manager = ScheduleManager(store=store)
    app.state.project_chat_manager = SimpleNamespace(
        _config=SimpleNamespace(workspace_names=lambda: ["work"]),
        get_chat=lambda key: chat if key == "source" else None, get_project=projects.get,
    )
    client = TestClient(app)

    def commit(**extra):
        draft = store.create_draft(source_chat_id="source", source_project_id="project", workspace="work",
                                   fields={"command": "./day-off.sh"})
        return client.post(f"/api/schedule-drafts/{draft['draft_id']}/create", json={
            "workspace": "work", "web_project_id": "project", "frequency": "manual", "prompt": "Plan", **extra})

    assert commit(command="./day-off.sh").status_code == 400
    assert commit(command="./other.sh").status_code == 400
    assert not store.list_entries()
    assert commit(command="./other.sh", approve_command=True).status_code == 201
    assert commit().status_code == 201
    assert [(row.command, row.command_approval) for row in store.list_entries()] == [("./other.sh", ""), ("", "")]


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



def test_a_persons_edit_of_an_approved_command_schedule_re_stamps_its_approval(tmp_path):
    """The person editing in Automations is the approver: their edit is the consent.

    Before, a timing or prompt edit left the old approval in place, so every
    later run was refused ("the approved command or its original chat
    changed") and an interval row was disabled. A target the approval cannot
    cover (a project instead of a chat) is refused with a 400 the PWA shows.
    """
    from ciao.web.routes_api import schedule_detail

    command = "gh pr checks 17 --repo example/repo"
    store = ScheduleStore(tmp_path)
    draft = store.create_draft(
        source_chat_id="source", source_project_id="project", workspace="work",
        fields={"command": command, "chat_id": "source"},
    )
    serializer = URLSafeTimedSerializer("test-secret")
    app = Starlette(routes=[
        Route("/api/schedule-drafts/{draft_id}/create", create_schedule_draft, methods=["POST"]),
        Route("/api/schedules/{schedule_id}", schedule_detail, methods=["PATCH", "DELETE"]),
    ], middleware=[Middleware(AuthMiddleware, serializer=serializer)])
    projects = {
        "project": SimpleNamespace(project_id="project", workspace="work", name="Work", kind="user"),
        "elsewhere": SimpleNamespace(project_id="elsewhere", workspace="work", name="Else", kind="user"),
    }
    chats = {
        "source": SimpleNamespace(chat_id="source", project_id="project", archived=False, title="Watcher", helper={}),
        "other": SimpleNamespace(chat_id="other", project_id="elsewhere", archived=False, title="Other", helper={}),
    }
    app.state.schedule_manager = ScheduleManager(store=store)
    app.state.project_chat_manager = SimpleNamespace(
        _config=SimpleNamespace(
            workspace_names=lambda: ["work"],
            workspace=lambda _: SimpleNamespace(_lifetime_persisted=True, lifetime_id="work-lifetime"),
        ),
        get_chat=chats.get,
        get_project=projects.get,
        schedule_target_refusal=lambda entry: "",
    )
    client = TestClient(app)
    client.cookies.set(SESSION_COOKIE, serializer.dumps({"user": "owner"}))
    created = client.post(
        f"/api/schedule-drafts/{draft['draft_id']}/create",
        json={"workspace": "work", "web_chat_id": "source", "frequency": "interval",
              "interval_minutes": 5, "prompt": "Report when merged.", "command": command,
              "approve_command": True},
    )
    assert created.status_code == 201, created.text
    entry, = store.list_entries()
    url = f"/api/schedules/{entry.schedule_id}"

    def approved_for(project_id: str) -> bool:
        row = store.get(entry.schedule_id)
        assert row is not None
        return row.command_approval == row.command_scope_key(project_id, "work-lifetime")

    edited = client.patch(url, json={"interval_minutes": 15, "prompt": "Report merges."})
    assert edited.status_code == 200, edited.text
    assert approved_for("project")
    moved = client.patch(url, json={"web_chat_id": "other"})
    assert moved.status_code == 200, moved.text
    assert approved_for("elsewhere")

    before = store.get(entry.schedule_id)
    refused = client.patch(url, json={"web_project_id": "project", "web_chat_id": None})
    assert refused.status_code == 400
    assert "approved command" in refused.json()["error"]
    assert store.get(entry.schedule_id) == before
