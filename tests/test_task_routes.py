"""``/api/tasks*``: the session-authenticated board routes (#1021 B3, #1033 B5).

A real config with two workspaces, a real control plane, and the signed session
cookie the ``AuthMiddleware`` checks — so these are the routes as the browser
calls them, not the handlers called directly. What is asserted is the transport
contract and the properties only this surface can be asked about: a request may
name a workspace but never a root, a write must present the revision it read,
completing works here because this is the user's session, and delegation launches
one ordinary attended chat with nothing a request could have put in the prompt.

The delegation tests are ``async``: ``start_stream`` creates an asyncio task and is
only legal on a loop, so the delegation route is deliberately not called through a
worker thread (see ``routes_tasks.task_delegate``).
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
from httpx import ASGITransport, AsyncClient
from itsdangerous import URLSafeTimedSerializer
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.control_plane import CiaoControlPlane
from ciao.mcp_server import CiaoMcpService
from ciao.models import ChatContext
from ciao.providers.acp.agents import ClaudeAcpProvider, OpencodeAcpProvider
from ciao.providers.acp.session import AcpSession
from ciao.task_board import TaskBoardStore
from ciao.task_decisions import read_decisions
from ciao.web.auth import AuthMiddleware, SESSION_COOKIE
from ciao.web.routes_api import chat_detail, chat_prompt
from ciao.web.routes_tasks import (
    task_add_update,
    task_attempt_action,
    task_attempts,
    task_complete,
    task_create,
    task_delegate,
    task_delete,
    task_edit_update,
    task_get,
    task_link_chat,
    task_list,
    task_order,
    task_update,
)
from tests.acp_helpers import read_calls, write_scenario
from tests.test_chat_creation_routing import _make_manager


class _Stream:
    """A turn the test ends by hand, which is the shape `start_stream` answers with.

    Gated *shut* by default: `subscribe()` waits before yielding, exactly as a real
    turn waits for the provider. A fake that answered instantly would settle every
    attempt to `ready_for_review` before the next line of a test ran, so every
    assertion about a running turn — the badge, a stop, a refused completion — would
    be about a turn that had already ended. `_settle(pcm)` ends them on purpose.
    """

    def __init__(self) -> None:
        self.finish = asyncio.Event()

    async def subscribe(self):
        await self.finish.wait()
        yield {"type": "result", "text": "done", "is_error": False}


class _Pcm:
    """Projects in two workspaces, chats on request, and a vault-root resolver.

    `start_stream` records the exact kwargs it was handed, which is what pins the
    no-escalation property at the transport boundary too: a delegation that named
    `unattended=True` fails here rather than silently in production.
    """

    def __init__(self, config: CiaoConfig) -> None:
        self.config = config
        self.projects = {
            "project-home": SimpleNamespace(
                project_id="project-home", name="Home", workspace="personal"
            ),
            "project-general": SimpleNamespace(
                project_id="project-general", name="General", workspace="personal"
            ),
            "project-work": SimpleNamespace(
                project_id="project-work", name="Work", workspace="work"
            ),
        }
        self.chats: dict[str, SimpleNamespace] = {}
        self.start_stream_kwargs: list[dict] = []
        self.start_stream_calls: list[tuple[str, str]] = []
        self.create_chat_calls: list[tuple[str, ...]] = []
        self.create_chat_runtimes: list[tuple[str | None, str | None]] = []
        self.stopped: list[str] = []
        self.streams: list[_Stream] = []
        self._next = 0

    def _workspace_vault_root(self, workspace: str) -> Path:
        return self.config.workspace_vault_root(workspace)

    def get_project(self, project_id: str):
        return self.projects.get(project_id)

    def list_projects(self, workspace: str | None = None):
        return [
            project
            for project in self.projects.values()
            if workspace is None or project.workspace == workspace
        ]

    def create_chat(
        self, project_id, title="New Chat", model=None, mode=None, provider=None, helper=None
    ):
        self._next += 1
        chat_id = f"chat-{self._next}"
        self.chats[chat_id] = SimpleNamespace(
            chat_id=chat_id,
            project_id=project_id,
            title=title,
            mode=mode,
            archived=False,
            helper=helper or {},
            pending_question="",
            pending_permission="",
        )
        self.create_chat_calls.append((project_id,))
        self.create_chat_runtimes.append((provider, model))
        return self.chats[chat_id]

    def update_chat(self, chat_id, **fields):
        chat = self.chats[chat_id]
        for key, value in fields.items():
            if value is not None:
                setattr(chat, key, value)
        return chat

    def get_chat(self, chat_id: str):
        return self.chats.get(chat_id)

    def set_task_owner(self, chat_id, helper, *, expected):
        assert self.chats[chat_id].helper == expected
        self.chats[chat_id].helper = helper

    def get_active_stream(self, _chat_id: str):
        return None

    def queue_message(self, _chat_id: str, _text: str, images=None, entry_id=None):
        """No turn is ever running here, so every send starts one instead.

        The manager's own refusal: ``False`` means "there was nothing to queue this
        into", which is the branch that falls through to `start_stream`.
        """
        return False

    async def stop_chat(self, chat_id: str):
        """The manager's Stop, which is `async` as the real one is.

        The recording happens inside the coroutine, so `stopped` is empty unless the
        caller awaited it — which is the assertion that matters at this boundary. An
        un-awaited `stop_chat` builds a coroutine nobody runs, so the turn keeps going
        while the attempt is recorded `stopped` over it, and a synchronous fake
        cannot see that at all.
        """
        self.stopped.append(chat_id)
        return True

    def start_stream(self, chat_id, prompt, *args, **kwargs):
        self.start_stream_kwargs.append({"args": args, **kwargs})
        self.start_stream_calls.append((chat_id, prompt))
        stream = _Stream()
        self.streams.append(stream)
        return stream


@pytest.fixture()
def world(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """A session-guarded app over a real config with `personal` and `work`."""
    monkeypatch.setenv("CIAO_MEMORY_DIR", str(tmp_path / ".runtime"))
    monkeypatch.setattr(
        "ciao.sync_skills.sync_workspace_skills", lambda *_a, **_kw: None
    )
    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    config = CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=tmp_path,
        state_path=runtime / "state.json",
        media_root=runtime / "media",
        vault_root=tmp_path / "memory-vault",
        workspaces={
            "personal": WorkspaceConfig(name="personal", vault_root="memory-vault/personal"),
            "work": WorkspaceConfig(name="work", vault_root="memory-vault/work"),
        },
    )
    pcm = _Pcm(config)
    plane = CiaoControlPlane(
        config,
        project_chat_manager=pcm,
        schedule_manager=SimpleNamespace(),
    )
    serializer = URLSafeTimedSerializer("test-token")
    app = Starlette(
        routes=[
            # Literal `complete` first, exactly as app.py registers it.
            Route("/api/tasks", task_list, methods=["GET"]),
            Route("/api/tasks", task_create, methods=["POST"]),
            Route("/api/tasks/{task_id}/complete", task_complete, methods=["POST"]),
            Route("/api/tasks/{task_id}/order", task_order, methods=["POST"]),
            Route("/api/tasks/{task_id}/chats", task_link_chat, methods=["POST"]),
            Route("/api/tasks/{task_id}/updates", task_add_update, methods=["POST"]),
            Route(
                "/api/tasks/{task_id}/updates/{update_id}", task_edit_update, methods=["PATCH"]
            ),
            Route("/api/tasks/{task_id}/delegate", task_delegate, methods=["POST"]),
            Route("/api/tasks/{task_id}/attempts", task_attempts, methods=["GET"]),
            Route(
                "/api/tasks/{task_id}/attempt/{attempt_id}/{action}",
                task_attempt_action,
                methods=["POST"],
            ),
            Route("/api/tasks/{task_id}", task_get, methods=["GET"]),
            Route("/api/tasks/{task_id}", task_update, methods=["PATCH"]),
            Route("/api/tasks/{task_id}", task_delete, methods=["DELETE"]),
        ],
        middleware=[Middleware(AuthMiddleware, serializer=serializer)],
    )
    app.state.serializer = serializer
    app.state.config = config
    app.state.mcp_service = SimpleNamespace(control_plane=plane)
    with TestClient(app) as client:
        yield (
            client,
            {SESSION_COOKIE: serializer.dumps({"user": "owner"})},
            config,
            pcm,
        )


def _create(client: TestClient, cookies: dict[str, str], **body) -> dict:
    # Delegation needs a described task (MIN_DELEGATION_CHARS), so a fixture
    # without a body gets one that describes the work.
    payload = {
        "workspace": "personal",
        "body": "Write the runbook steps, links and acceptance criteria.",
        **body,
    }
    response = client.post("/api/tasks", json=payload, cookies=cookies)
    assert response.status_code == 201, response.text
    return response.json()["task"]


# ── Authorization and the workspace check ───────────────────────────────


def test_the_routes_need_the_session_cookie(world) -> None:
    client, _cookies, _config, _pcm = world
    anonymous = client.get("/api/tasks?workspace=personal")
    assert anonymous.status_code == 401


def test_an_unknown_or_missing_workspace_is_a_400(world) -> None:
    client, cookies, _config, _pcm = world
    for query in ("", "?workspace=", "?workspace=somewhere-else", "?workspace=../etc"):
        response = client.get(f"/api/tasks{query}", cookies=cookies)
        assert response.status_code == 400, query
        assert response.json()["error"]["code"] == "workspace_required"

    # A write refuses it in the body, the same way.
    assert client.post("/api/tasks", json={"title": "x"}, cookies=cookies).status_code == 400
    assert (
        client.post(
            "/api/tasks",
            json={"workspace": "somewhere-else", "title": "x"},
            cookies=cookies,
        ).status_code
        == 400
    )


def test_the_board_is_per_workspace(world) -> None:
    client, cookies, _config, _pcm = world
    mine = _create(client, cookies, title="Personal task")
    theirs = _create(client, cookies, title="Work task", workspace="work")

    personal = client.get("/api/tasks?workspace=personal", cookies=cookies).json()
    work = client.get("/api/tasks?workspace=work", cookies=cookies).json()
    assert [row["id"] for row in personal["tasks"]] == [mine["id"]]
    assert [row["id"] for row in work["tasks"]] == [theirs["id"]]


def test_a_task_id_from_another_workspace_is_a_404(world) -> None:
    client, cookies, _config, _pcm = world
    mine = _create(client, cookies, title="Personal task")
    theirs = _create(client, cookies, title="Work task", workspace="work")

    response = client.patch(
        f"/api/tasks/{mine['id']}",
        json={"workspace": "work", "expected_revision": mine["revision"], "title": "edited"},
        cookies=cookies,
    )
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "task_not_found"

    unknown = client.patch(
        f"/api/tasks/{'f' * 32}",
        json={"workspace": "personal", "expected_revision": "x", "title": "edited"},
        cookies=cookies,
    )
    assert unknown.status_code == 404
    assert theirs["id"] != mine["id"]


# ── create → update → complete ──────────────────────────────────────────


def test_a_create_update_complete_round_trip(world) -> None:
    client, cookies, config, _pcm = world
    created = _create(
        client,
        cookies,
        title="Ship the board",
        body="Describe it.",
        project_id="Home",
        due="2026-10-20",
    )
    assert created["status"] == "backlog"
    assert created["project_id"] == "project-home"
    assert created["due"] == "2026-10-20"
    assert created["body"] == "Describe it."
    on_disk = (
        config.workspace_vault_root("personal")
        / "Workspace"
        / "Tasks"
        / f"{created['id']}.md"
    )
    assert on_disk.is_file()

    updated = client.patch(
        f"/api/tasks/{created['id']}",
        json={
            "workspace": "personal",
            "expected_revision": created["revision"],
            "title": "Ship the task board",
            "body": "Describe the board.",
        },
        cookies=cookies,
    )
    assert updated.status_code == 200, updated.text
    revised = updated.json()["task"]
    assert revised["title"] == "Ship the task board"
    assert revised["body"] == "Describe the board."
    assert revised["revision"] != created["revision"]
    # A field nobody sent is untouched.
    assert revised["due"] == "2026-10-20"

    # This is the user's own session, so completion is theirs to make.
    done = client.post(
        f"/api/tasks/{created['id']}/complete",
        json={"workspace": "personal", "expected_revision": revised["revision"]},
        cookies=cookies,
    )
    assert done.status_code == 200, done.text
    assert done.json()["task"]["status"] == "done"

    listed = client.get("/api/tasks?workspace=personal", cookies=cookies).json()
    assert [row["status"] for row in listed["tasks"]] == ["done"]


def test_delete_removes_the_record(world) -> None:
    client, cookies, config, _pcm = world
    created = _create(client, cookies, title="A throwaway task")
    response = client.request(
        "DELETE",
        f"/api/tasks/{created['id']}",
        json={"workspace": "personal", "expected_revision": created["revision"]},
        cookies=cookies,
    )
    assert response.status_code == 200, response.text
    assert response.json()["deleted"] is True
    assert not (
        config.workspace_vault_root("personal")
        / "Workspace"
        / "Tasks"
        / f"{created['id']}.md"
    ).exists()
    assert client.get("/api/tasks?workspace=personal", cookies=cookies).json()["tasks"] == []


# ── Resolutions and the completion window ──────────────────────────────


def test_complete_with_a_resolution_persists_it_and_blank_is_valid(world) -> None:
    client, cookies, _config, _pcm = world
    noted = _create(client, cookies, title="Ship the board", body="Describe it.")
    done = client.post(
        f"/api/tasks/{noted['id']}/complete",
        json={
            "workspace": "personal",
            "expected_revision": noted["revision"],
            "resolution": "Shipped to the team.",
        },
        cookies=cookies,
    )
    assert done.status_code == 200, done.text
    assert done.json()["task"]["status"] == "done"

    read = client.get(f"/api/tasks/{noted['id']}?workspace=personal", cookies=cookies)
    task = read.json()["task"]
    assert task["resolution"] == "Shipped to the team."
    assert task["has_resolution"] is True
    assert task["completed_at"] is not None
    assert [item["resolution"] for item in task["completions"]] == ["Shipped to the team."]
    # The description is the user's text alone: the history is not in it.
    assert task["body"] == "Describe it."

    # Without a resolution the completion is still recorded, with no note.
    bare = _create(client, cookies, title="Close quietly")
    closed = client.post(
        f"/api/tasks/{bare['id']}/complete",
        json={"workspace": "personal", "expected_revision": bare["revision"]},
        cookies=cookies,
    )
    assert closed.status_code == 200, closed.text
    read = client.get(f"/api/tasks/{bare['id']}?workspace=personal", cookies=cookies)
    task = read.json()["task"]
    assert task["status"] == "done"
    assert task["resolution"] == ""
    assert task["has_resolution"] is False
    assert len(task["completions"]) == 1


@pytest.mark.parametrize("value", [None, 5, {"text": "x"}, ["x"], True])
def test_complete_rejects_a_non_string_resolution(world, value) -> None:
    client, cookies, config, _pcm = world
    created = _create(client, cookies, title="Not yet")
    path = (
        config.workspace_vault_root("personal") / "Workspace" / "Tasks" / f"{created['id']}.md"
    )
    before = path.read_bytes()

    response = client.post(
        f"/api/tasks/{created['id']}/complete",
        json={
            "workspace": "personal",
            "expected_revision": created["revision"],
            "resolution": value,
        },
        cookies=cookies,
    )

    assert response.status_code == 400, response.text
    assert response.json()["error"]["message"] == "resolution must be a string"
    assert path.read_bytes() == before, "a refused completion writes nothing"


def test_patch_resolution_edits_the_latest_and_keeps_completed_at(world) -> None:
    client, cookies, _config, _pcm = world
    created = _create(client, cookies, title="Reword me")
    done = client.post(
        f"/api/tasks/{created['id']}/complete",
        json={
            "workspace": "personal",
            "expected_revision": created["revision"],
            "resolution": "First draft.",
        },
        cookies=cookies,
    ).json()["task"]
    first = client.get(f"/api/tasks/{created['id']}?workspace=personal", cookies=cookies).json()["task"]

    edited = client.patch(
        f"/api/tasks/{created['id']}",
        json={
            "workspace": "personal",
            "expected_revision": done["revision"],
            "resolution": "Final wording.",
        },
        cookies=cookies,
    )
    assert edited.status_code == 200, edited.text

    after = client.get(f"/api/tasks/{created['id']}?workspace=personal", cookies=cookies).json()["task"]
    assert after["resolution"] == "Final wording."
    assert after["completed_at"] == first["completed_at"]
    assert after["completions"][0]["edited_at"] is not None
    assert after["completions"][0]["id"] == first["completions"][0]["id"]
    assert len(after["completions"]) == 1

    # Not a body replacement: a PATCH resolution alone leaves the description alone.
    assert after["body"] == first["body"]

    # A null resolution is refused, not stringified.
    refused = client.patch(
        f"/api/tasks/{created['id']}",
        json={
            "workspace": "personal",
            "expected_revision": after["revision"],
            "resolution": None,
        },
        cookies=cookies,
    )
    assert refused.status_code == 400
    assert refused.json()["error"]["message"] == "resolution must be a string"


def test_patch_resolution_on_an_open_task_is_refused(world) -> None:
    client, cookies, config, _pcm = world
    created = _create(client, cookies, title="Still open")
    path = (
        config.workspace_vault_root("personal") / "Workspace" / "Tasks" / f"{created['id']}.md"
    )
    before = path.read_bytes()

    response = client.patch(
        f"/api/tasks/{created['id']}",
        json={
            "workspace": "personal",
            "expected_revision": created["revision"],
            "resolution": "Not done yet.",
        },
        cookies=cookies,
    )

    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "invalid_task"
    assert path.read_bytes() == before


def test_completed_since_uses_completion_time(world, monkeypatch) -> None:
    """The window is over completion records, never over ``updated_at``.

    ``_now`` is pinned so the timeline is exact: ``early`` is completed yesterday
    and edited today; ``open`` is edited today and never completed; ``legacy`` is
    a Done file with no completion section at all; ``late`` is completed today.
    """
    client, cookies, config, _pcm = world
    clock = {"now": datetime(2026, 10, 7, 12, 0, tzinfo=UTC)}
    monkeypatch.setattr(TaskBoardStore, "_now", lambda self: clock["now"])

    early = _create(client, cookies, title="Early")
    client.post(
        f"/api/tasks/{early['id']}/complete",
        json={"workspace": "personal", "expected_revision": early["revision"], "resolution": "Yesterday."},
        cookies=cookies,
    )
    clock["now"] = datetime(2026, 10, 8, 9, 0, tzinfo=UTC)
    early_now = client.get(f"/api/tasks/{early['id']}?workspace=personal", cookies=cookies).json()["task"]
    client.patch(
        f"/api/tasks/{early['id']}",
        json={"workspace": "personal", "expected_revision": early_now["revision"], "title": "Early, edited"},
        cookies=cookies,
    )

    open_task = _create(client, cookies, title="Open")
    clock["now"] = datetime(2026, 10, 8, 9, 30, tzinfo=UTC)
    client.patch(
        f"/api/tasks/{open_task['id']}",
        json={"workspace": "personal", "expected_revision": open_task["revision"], "title": "Open, edited"},
        cookies=cookies,
    )

    legacy = _create(client, cookies, title="Legacy done")
    legacy_path = (
        config.workspace_vault_root("personal") / "Workspace" / "Tasks" / f"{legacy['id']}.md"
    )
    legacy_path.write_text(
        legacy_path.read_text(encoding="utf-8").replace("status: backlog", "status: done", 1),
        encoding="utf-8",
    )

    clock["now"] = datetime(2026, 10, 8, 10, 30, tzinfo=UTC)
    late = _create(client, cookies, title="Late")
    client.post(
        f"/api/tasks/{late['id']}/complete",
        json={"workspace": "personal", "expected_revision": late["revision"]},
        cookies=cookies,
    )

    def ids(query: str) -> list[str]:
        response = client.get(f"/api/tasks?workspace=personal{query}", cookies=cookies)
        assert response.status_code == 200, response.text
        return [row["id"] for row in response.json()["tasks"]]

    everything = ids("")
    assert {early["id"], open_task["id"], legacy["id"], late["id"]} <= set(everything)

    today = ids("&completed_since=2026-10-08T00:00:00Z")
    assert today == [late["id"]], "yesterday's completion, edited today, is outside today"

    # Inclusive start, exclusive end: the completion instant is the boundary.
    assert ids("&completed_since=2026-10-08T10:30:00Z") == [late["id"]]
    assert ids("&completed_before=2026-10-08T10:30:00Z") == [early["id"]]
    assert ids("&completed_since=2026-10-08T10:30:01Z") == []

    # A date-only bound reads as midnight UTC.
    assert ids("&completed_since=2026-10-07") == [early["id"], late["id"]]

    row = next(r for r in client.get(
        "/api/tasks?workspace=personal&completed_since=2026-10-08", cookies=cookies
    ).json()["tasks"] if r["id"] == late["id"])
    assert row["completed_at"] == "2026-10-08T10:30:00+00:00"
    assert row["has_resolution"] is False

    malformed = client.get(
        "/api/tasks?workspace=personal&completed_since=last-tuesday", cookies=cookies
    )
    assert malformed.status_code == 400, malformed.text
    assert malformed.json()["error"]["code"] == "invalid_task"


# ── Reading one task ─────────────────────────────────────────────────────


def test_a_read_carries_the_description_the_list_leaves_out(world) -> None:
    """The list rows carry no `body`, so a read is the only place a description
    comes from — without it an editor could only ever show the prose for a task
    it happened to create this session."""
    client, cookies, _config, _pcm = world
    created = _create(
        client,
        cookies,
        title="Describe me",
        body="Steps, links, acceptance criteria.",
    )

    listed = client.get("/api/tasks?workspace=personal", cookies=cookies).json()["tasks"]
    assert "body" not in listed[0]

    response = client.get(
        f"/api/tasks/{created['id']}?workspace=personal", cookies=cookies
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["workspace"] == "personal"
    assert payload["task"]["body"] == "Steps, links, acceptance criteria."
    # The revision this read carried is the one a following edit presents.
    assert payload["task"]["revision"] == created["revision"]

    # And an edit replaces the description the read showed.
    revised = client.patch(
        f"/api/tasks/{created['id']}",
        json={
            "workspace": "personal",
            "expected_revision": payload["task"]["revision"],
            "body": "Rewritten.",
        },
        cookies=cookies,
    )
    assert revised.status_code == 200, revised.text
    assert (
        client.get(f"/api/tasks/{created['id']}?workspace=personal", cookies=cookies)
        .json()["task"]["body"]
        == "Rewritten."
    )


def test_a_read_still_requires_a_workspace(world) -> None:
    client, cookies, _config, _pcm = world
    created = _create(client, cookies, title="Scoped")
    for query in ("", "?workspace=", "?workspace=somewhere-else"):
        response = client.get(f"/api/tasks/{created['id']}{query}", cookies=cookies)
        assert response.status_code == 400, query
        assert response.json()["error"]["code"] == "workspace_required"


def test_an_unknown_or_foreign_id_is_a_404_on_a_read(world) -> None:
    client, cookies, _config, _pcm = world
    mine = _create(client, cookies, title="Personal task")
    theirs = _create(client, cookies, title="Work task", workspace="work")

    unknown = client.get(f"/api/tasks/{'f' * 32}?workspace=personal", cookies=cookies)
    assert unknown.status_code == 404
    assert unknown.json()["error"]["code"] == "task_not_found"

    # Another workspace's task is not readable from here either: naming the
    # workspace is the whole of the caller's authority, and it resolves to that
    # workspace's own vault.
    foreign = client.get(f"/api/tasks/{theirs['id']}?workspace=personal", cookies=cookies)
    assert foreign.status_code == 404
    assert client.get(
        f"/api/tasks/{theirs['id']}?workspace=work", cookies=cookies
    ).json()["task"]["title"] == "Work task"
    assert theirs["id"] != mine["id"]


def test_a_read_needs_the_session_cookie(world) -> None:
    client, cookies, _config, _pcm = world
    created = _create(client, cookies, title="Private")
    assert (
        client.get(f"/api/tasks/{created['id']}?workspace=personal").status_code == 401
    )


# ── Revisions are required, and a stale one writes nothing ──────────────


def test_a_write_without_an_expected_revision_is_a_400(world) -> None:
    client, cookies, _config, _pcm = world
    created = _create(client, cookies, title="Read before you write")

    patch = client.patch(
        f"/api/tasks/{created['id']}",
        json={"workspace": "personal", "title": "written without a read"},
        cookies=cookies,
    )
    assert patch.status_code == 400
    assert patch.json()["error"]["code"] == "expected_revision_required"

    delete = client.request(
        "DELETE",
        f"/api/tasks/{created['id']}",
        json={"workspace": "personal"},
        cookies=cookies,
    )
    assert delete.status_code == 400
    assert delete.json()["error"]["code"] == "expected_revision_required"

    complete = client.post(
        f"/api/tasks/{created['id']}/complete",
        json={"workspace": "personal"},
        cookies=cookies,
    )
    assert complete.status_code == 400
    assert complete.json()["error"]["code"] == "expected_revision_required"

    # Nothing was written or removed by any of the three.
    rows = client.get("/api/tasks?workspace=personal", cookies=cookies).json()["tasks"]
    assert len(rows) == 1
    assert rows[0]["revision"] == created["revision"]
    assert rows[0]["title"] == "Read before you write"
    assert rows[0]["status"] == "backlog"


def test_a_stale_revision_is_a_409_and_writes_nothing(world) -> None:
    client, cookies, _config, _pcm = world
    created = _create(client, cookies, title="Original title")
    fresh = client.patch(
        f"/api/tasks/{created['id']}",
        json={"workspace": "personal", "expected_revision": created["revision"], "due": "2026-10-05"},
        cookies=cookies,
    ).json()["task"]

    stale = client.patch(
        f"/api/tasks/{created['id']}",
        json={
            "workspace": "personal",
            "expected_revision": created["revision"],
            "title": "written from a stale read",
        },
        cookies=cookies,
    )
    assert stale.status_code == 409
    body = stale.json()["error"]
    assert body["code"] == "task_revision_conflict"
    assert body["retryable"] is True

    rows = client.get("/api/tasks?workspace=personal", cookies=cookies).json()["tasks"]
    assert rows[0]["revision"] == fresh["revision"]
    assert rows[0]["title"] == "Original title"

    assert (
        client.request(
            "DELETE",
            f"/api/tasks/{created['id']}",
            json={"workspace": "personal", "expected_revision": created["revision"]},
            cookies=cookies,
        ).status_code
        == 409
    )
    assert (
        client.post(
            f"/api/tasks/{created['id']}/complete",
            json={"workspace": "personal", "expected_revision": created["revision"]},
            cookies=cookies,
        ).status_code
        == 409
    )
    assert len(client.get("/api/tasks?workspace=personal", cookies=cookies).json()["tasks"]) == 1


# ── Body shape ──────────────────────────────────────────────────────────


def test_a_bad_body_is_refused_before_anything_is_written(world) -> None:
    client, cookies, _config, _pcm = world
    not_json = client.post(
        "/api/tasks",
        content=b"[1, 2]",
        headers={"content-type": "application/json"},
        cookies=cookies,
    )
    assert not_json.status_code == 400
    assert not_json.json()["error"]["code"] == "invalid_json"

    untitled = client.post(
        "/api/tasks", json={"workspace": "personal", "title": "  "}, cookies=cookies
    )
    assert untitled.status_code == 400
    assert untitled.json()["error"]["code"] == "title_required"

    created = _create(client, cookies, title="A task")
    unknown_field = client.patch(
        f"/api/tasks/{created['id']}",
        json={
            "workspace": "personal",
            "expected_revision": created["revision"],
            "chat_id": "chat-1",
        },
        cookies=cookies,
    )
    assert unknown_field.status_code == 400
    assert unknown_field.json()["error"]["code"] == "invalid_task_field"

    nothing = client.patch(
        f"/api/tasks/{created['id']}",
        json={"workspace": "personal", "expected_revision": created["revision"]},
        cookies=cookies,
    )
    assert nothing.status_code == 400
    assert nothing.json()["error"]["code"] == "nothing_to_change"


def test_a_foreign_project_is_a_400(world) -> None:
    client, cookies, _config, _pcm = world
    response = client.post(
        "/api/tasks",
        json={"workspace": "personal", "title": "Bound elsewhere", "project_id": "project-work"},
        cookies=cookies,
    )
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "project_not_found"
    assert client.get("/api/tasks?workspace=personal", cookies=cookies).json()["tasks"] == []


def test_an_unavailable_control_plane_is_a_503(tmp_path: Path, monkeypatch) -> None:
    """First-run bootstrap has no control plane; that is a 503, not a 400."""
    monkeypatch.setenv("CIAO_MEMORY_DIR", str(tmp_path / ".runtime"))
    monkeypatch.setattr("ciao.sync_skills.sync_workspace_skills", lambda *_a, **_kw: None)
    config = CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=tmp_path,
        state_path=tmp_path / ".runtime" / "state.json",
        media_root=tmp_path / ".runtime" / "media",
        workspaces={"personal": WorkspaceConfig(name="personal", vault_root="memory-vault/personal")},
    )
    serializer = URLSafeTimedSerializer("test-token")
    app = Starlette(
        routes=[Route("/api/tasks", task_list, methods=["GET"])],
        middleware=[Middleware(AuthMiddleware, serializer=serializer)],
    )
    app.state.config = config
    app.state.mcp_service = None
    with TestClient(app) as client:
        response = client.get(
            "/api/tasks?workspace=personal",
            cookies={SESSION_COOKIE: serializer.dumps({"user": "owner"})},
        )
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "unavailable"

# ── Delegation (#1033, B5) ──────────────────────────────────────────────
#
# The transport half of delegation: the routes as the board calls them. What only
# this surface can be asked about is the request shape — a delegation presents the
# revision and carries no prompt, the gesture routes need no revision because they
# act on an attempt rather than editing a record, and everything is behind the same
# signed session cookie and the same workspace check as the board.


def _delegate(
    client: TestClient,
    cookies: dict[str, str],
    task: dict,
    pcm: _Pcm,
    workspace: str = "personal",
    **body,
):
    response = client.post(
        f"/api/tasks/{task['id']}/delegate",
        json={"workspace": workspace, "expected_revision": task["revision"], **body},
        cookies=cookies,
    )
    return response


def _settle(
    client: TestClient,
    cookies: dict[str, str],
    pcm: _Pcm,
    task_id: str,
    *,
    report: str = "",
) -> dict:
    """End every fake turn and return the task row once the watcher has settled it.

    A test calls this only when it wants a *finished* turn. A test about a running
    one deliberately does not: the attempt's `running` state, the badge and the
    refusals that depend on a live linkage are all the state a delegation is in
    between a start and its end.

    The watcher is a task on the **app's** event loop, which `TestClient` runs in
    another thread — so the test's own `asyncio.sleep` would never drive it. Opening
    the gates and then re-reading the row does: each request is submitted to that
    loop, so the watcher is already scheduled ahead of the read that waits on it.
    The read is repeated a bounded number of times rather than assumed, so a
    refusal here is a real failure instead of a timing accident.
    """
    if report:
        # The agent's own report, from the chat holding the attempt, the way a
        # delegated turn makes it before it ends (#1064).
        current = client.get(
            f"/api/tasks/{task_id}?workspace=personal", cookies=cookies
        ).json()["task"]
        client.app.state.mcp_service.control_plane.workspace_task_report(
            "personal", task_id, outcome=report, summary="Did the work.",
            chat_id=current["chat_id"],
        )
    for stream in pcm.streams:
        stream.finish.set()
    for _ in range(50):
        row = client.get(
            f"/api/tasks/{task_id}?workspace=personal", cookies=cookies
        ).json()["task"]
        if row["attempt_state"] not in ("", "running"):
            pcm.streams.clear()
            return row
    raise AssertionError(f"the turn for {task_id} never settled")


async def test_delegation_launches_one_attended_chat_and_no_prompt_body(
    world,
) -> None:
    """No `unattended`, no caller-supplied prompt, one chat.

    The kwargs are asserted at the boundary: `unattended=True` makes the broker
    deny the delegated turn's approval requests, so an approval card it raises
    would be unanswerable. And the prompt comes from the record, because a
    route key carrying prompt text would let a request rewrite the instruction.
    """
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Draft the runbook", body="Steps and links.")

    response = _delegate(client, cookies, task, pcm)

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["workspace"] == "personal"
    assert payload["created"] is True
    assert payload["chat_id"] == "chat-1"
    assert payload["project_id"] == "project-general"
    assert payload["attempt"]["state"] == "running"
    assert payload["attempt"]["chat_id"] == "chat-1"
    # The task row comes back with the attempt facts a board draws from one answer.
    assert payload["task"]["attempt_state"] == "running"
    assert payload["task"]["live_attempt_id"] == payload["attempt"]["attempt_id"]

    assert len(pcm.create_chat_calls) == 1
    assert len(pcm.start_stream_calls) == 1
    assert pcm.start_stream_kwargs == [
        {"args": (), "origin": "task_delegation", "unattended": False, "hops": 0}
    ], pcm.start_stream_kwargs
    _chat_id, prompt = pcm.start_stream_calls[0]
    assert "Draft the runbook" in prompt
    assert "Steps and links." in prompt


async def test_a_delegation_carries_the_users_hand_over_instructions(world) -> None:
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Draft the runbook", body="Steps and links.")

    response = _delegate(
        client, cookies, task, pcm, instructions="Keep it to one page; done = a PR link."
    )

    assert response.status_code == 200, response.text
    _chat_id, prompt = pcm.start_stream_calls[0]
    assert "Steps and links." in prompt
    assert "Keep it to one page; done = a PR link." in prompt
    assert prompt.index("Steps and links.") < prompt.index("Keep it to one page")


async def test_overlong_instructions_are_refused_before_anything_starts(world) -> None:
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Bounded note")

    response = _delegate(client, cookies, task, pcm, instructions="x" * 4001)

    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "invalid_task"
    assert pcm.create_chat_calls == []
    assert pcm.start_stream_calls == []


async def test_non_text_instructions_are_refused_rather_than_stringified(world) -> None:
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Typed note")

    response = _delegate(client, cookies, task, pcm, instructions=["do", "this"])

    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "invalid_task_field"
    assert pcm.create_chat_calls == []
    assert pcm.start_stream_calls == []


async def test_an_overlong_delegation_model_is_refused_before_anything_starts(world) -> None:
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Draft the runbook", body="Steps and links.")

    response = _delegate(client, cookies, task, pcm, provider="claude", model="m" * 201)

    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "invalid_task_field"
    assert pcm.create_chat_calls == []
    assert pcm.start_stream_calls == []


async def test_a_delegation_body_cannot_carry_prompt_or_task_fields(world) -> None:
    """Only `project_id` and the hand-over `instructions` are delegation inputs
    besides the workspace and the revision, so a typo is a 400 rather than a store refusal reported as a broken
    task."""
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Bounded input")

    for key, value in (
        ("prompt", "do something else entirely"),
        ("body", "replaced description"),
        ("status", "done"),
        ("assignee", "user"),
    ):
        response = _delegate(client, cookies, task, pcm, **{key: value})
        assert response.status_code == 400, key
        assert response.json()["error"]["code"] == "invalid_task_field", key
    assert pcm.create_chat_calls == []
    assert pcm.start_stream_calls == []


async def test_a_delegation_runs_on_the_chosen_provider_and_model(world) -> None:
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Pick a runtime", body="Steps and links.")

    response = _delegate(client, cookies, task, pcm, provider="claude", model="sonnet")

    assert response.status_code == 200, response.text
    assert pcm.create_chat_runtimes == [("claude", "sonnet")]


@pytest.mark.parametrize("selection", [
    "confirmed", "keep_selection", "return_to_default", "unoffered", "unconfirmed", "default",
    "reset_after_failure", "foreign_tier", "unpaired_tier",
])
async def test_delegation_first_turn_preserves_the_selected_runtime(
    world, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, selection: str,
) -> None:
    client, cookies, config, _ = world
    workspace = config.workspaces["personal"]
    workspace.default_provider = "opencode"
    terra = "openai/gpt-6.1-terra"
    workspace.provider_overrides = {"opencode": {"model": terra}}
    config.agent_root("personal").mkdir(parents=True, exist_ok=True)
    manager = _make_manager(tmp_path, config)
    service = CiaoMcpService(config)
    plane = CiaoControlPlane(config, project_chat_manager=manager, schedule_manager=SimpleNamespace())
    service.bind(plane)
    manager._mcp_service = service
    client.app.state.mcp_service = service
    client.app.state.project_chat_manager = manager
    client.app.router.routes.extend([
        Route("/api/chats/{chat_id}", chat_detail, methods=["PATCH"]),
        Route("/api/chats/{chat_id}/prompt", chat_prompt, methods=["POST"]),
    ])
    task = _create(client, cookies, title="Draft the synthetic runbook")

    default = selection == "default"
    bad_pair = selection in {"foreign_tier", "unpaired_tier"}
    followup = selection in {"keep_selection", "return_to_default"}
    provider = "opencode" if default or bad_pair else "claude"
    adapter_default = terra if default or bad_pair else "sonnet"
    options = [adapter_default] if selection == "unoffered" else [adapter_default, "fable"]
    model_option = {
        "id": "model", "name": "Model", "type": "select",
        "currentValue": "fable" if selection == "keep_selection" else adapter_default,
        "options": [{"value": value, "name": value} for value in options],
    }
    spec, calls = write_scenario(
        tmp_path, provider_id=provider, initialize={"mcpCapabilities": {"http": True}},
        config_options=[model_option],
        config_set_response=[
            {**model_option, "currentValue": (
                "fable" if selection == "confirmed" or followup else adapter_default
            )},
        ],
        # The follow-up turn reuses the same agent process, so it reads the next script.
        prompts=[{"steps": [{"update": {
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": "Synthetic answer."},
        }}]}] * 2,
    )
    # A wrong provider must be observable without ever starting a real adapter.
    selected_class, other_class = (
        (ClaudeAcpProvider, OpencodeAcpProvider) if provider == "claude"
        else (OpencodeAcpProvider, ClaudeAcpProvider)
    )
    other_root = tmp_path / "other-adapter"
    other_root.mkdir()
    other_spec, other_calls = write_scenario(other_root)
    monkeypatch.setattr(selected_class, "spec", spec)
    monkeypatch.setattr(other_class, "spec", other_spec)
    monkeypatch.setattr(ClaudeAcpProvider, "spawn_env", classmethod(lambda cls: {}))
    original_open = AcpSession.open.__func__

    async def discover(cls, *args, **kwargs):
        opened = await original_open(cls, *args, **kwargs)
        attachment = kwargs["managed_mcp"]
        assert service.registry.mark_discovered(attachment.bearer)
        return opened

    monkeypatch.setattr(AcpSession, "open", classmethod(discover))
    override = {} if default else {"provider": provider, "model": "fable"}
    if selection == "unpaired_tier":
        del override["provider"]
    chat = None
    try:
        async with AsyncClient(
            transport=ASGITransport(app=client.app), base_url="http://testserver", cookies=cookies,
        ) as browser:
            response = await browser.post(f"/api/tasks/{task['id']}/delegate", json={
                "workspace": "personal", "expected_revision": task["revision"], **override,
            })
            if response.status_code == 200:
                chat = manager.get_chat(response.json()["chat_id"])
                assert chat is not None
                assert await manager._streaming.wait_for_drive_cleanup(chat.chat_id, None, 10)
                assert (chat.provider, chat.model) == (provider, terra if default or bad_pair else "fable")
                if followup:
                    assert chat.last_response_status == "success", chat.last_error
                    path = f"/api/chats/{chat.chat_id}"
                    if selection == "return_to_default":
                        patch = await browser.patch(path, json={"model": ""})
                        assert patch.status_code == 200, patch.text
                        assert patch.json()["model"] == ""
                    sent = await browser.post(f"{path}/prompt", json={"prompt": "Synthetic follow-up."})
                    assert sent.status_code == 200, sent.text
                    assert await manager._streaming.wait_for_drive_cleanup(chat.chat_id, None, 10)
                elif selection in {"unconfirmed", "reset_after_failure"}:
                    await asyncio.gather(*tuple(plane._watchers))
                    assert chat.last_response_status == "error"
                    assert "could not confirm the selected model" in chat.last_error
                    assert not any(call["method"] == "session/prompt" for call in read_calls(calls))
                    if selection == "reset_after_failure":
                        patch = await browser.patch(f"/api/chats/{chat.chat_id}", json={"model": ""})
                        assert patch.status_code == 200, patch.text
                        assert patch.json()["model"] == ""
                    attempt_id = response.json()["attempt"]["attempt_id"]
                    resumed = await browser.post(
                        f"/api/tasks/{task['id']}/attempt/{attempt_id}/resume",
                        json={"workspace": "personal"},
                    )
                    assert resumed.status_code == 200, resumed.text
                    assert await manager._streaming.wait_for_drive_cleanup(chat.chat_id, None, 10)
    finally:
        await manager.stop_provider_reaper()
        for live_provider in manager._providers.values():
            await live_provider.disconnect()
    assert read_calls(other_calls) == []
    if bad_pair:
        assert response.status_code == 400, (chat and (chat.provider, chat.model), response.text)
        assert response.json()["error"]["code"] == "invalid_task_field"
        assert manager.list_chats() == []
        assert read_calls(calls) == []
        return

    assert response.status_code == 200, response.text
    assert chat is not None
    model = terra if default else "fable"
    wire = read_calls(calls)
    prompts = [call for call in wire if call["method"] == "session/prompt"]
    model_sets = [call for call in wire if call["method"] == "session/set_config_option"]
    if selection in {"unoffered", "unconfirmed"}:
        assert chat.last_response_status == "error"
        assert "could not confirm the selected model" in chat.last_error
        assert prompts == []
        assert chat.helper.get("require_selected_model") is True
        # The task prompt never reached the agent, so the chat's Retry re-sends
        # it as it was instead of asking the agent to "continue" a turn it never saw.
        assert "Draft the synthetic runbook" in chat.failure_resend.get("prompt", "")
        assert len(model_sets) == (2 if selection == "unconfirmed" else 0)
    else:
        assert chat.last_response_status == "success", chat.last_error
        assert len(prompts) == (2 if followup else 1)
        if default:
            assert model_sets == []
        else:
            # Back to the default on the reused session restores the model it opened with.
            restored = [adapter_default] if selection == "return_to_default" else []
            assert [call["params"]["value"] for call in model_sets] == [model, *restored]
            assert wire.index(model_sets[0]) < wire.index(prompts[0])
        messages = manager._transcripts.current_messages(ChatContext.for_web(chat.chat_id), provider)
        replies = [
            message for message in messages
            if message["role"] == "assistant" and not message.get("is_error")
        ]
        expected_models = [adapter_default if selection == "reset_after_failure" else model]
        if followup:
            expected_models.append(adapter_default if selection == "return_to_default" else model)
        assert [reply["effective_model"] for reply in replies] == expected_models


async def test_a_delegation_without_a_model_keeps_the_workspace_default(world) -> None:
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Default runtime", body="Steps and links.")

    response = _delegate(client, cookies, task, pcm)

    assert response.status_code == 200, response.text
    assert pcm.create_chat_runtimes == [(None, None)]


async def test_an_unknown_delegation_provider_is_refused_before_anything_starts(
    world,
) -> None:
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Bad runtime", body="Steps and links.")

    response = _delegate(client, cookies, task, pcm, provider="nope")

    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "invalid_task_field"
    assert pcm.create_chat_calls == []
    assert pcm.start_stream_calls == []

    response = _delegate(client, cookies, task, pcm, model=["x"])

    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "invalid_task_field"
    assert pcm.create_chat_calls == []
    assert pcm.start_stream_calls == []


async def test_an_unknown_but_well_formed_delegation_model_is_passed_through(world) -> None:
    """claude runs over ACP with a dynamic catalog: Ciaobot does not know the model
    list, so an id it has never heard of goes to the adapter unchanged."""
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Pass a future model", body="Steps and links.")

    response = _delegate(client, cookies, task, pcm, provider="claude", model="gpt-5")

    assert response.status_code == 200, response.text
    assert pcm.create_chat_runtimes == [("claude", "gpt-5")]
    assert len(pcm.start_stream_calls) == 1


async def test_an_overlong_delegation_model_is_refused_on_the_default_provider(
    world,
) -> None:
    """The shape check Ciaobot still owns: a model id over the limit is refused on
    the default provider too, before any chat or attempt exists."""
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Overlong model on the default", body="Steps.")

    response = _delegate(client, cookies, task, pcm, model="m" * 201)

    assert response.status_code == 400, response.text
    error = response.json()["error"]
    assert error["code"] == "invalid_task_field"
    assert error["retryable"] is False
    assert pcm.create_chat_calls == []
    assert pcm.start_stream_calls == []
    history = client.get(
        f"/api/tasks/{task['id']}/attempts?workspace=personal", cookies=cookies
    ).json()["attempts"]
    assert history == []


async def test_an_unknown_but_well_formed_delegation_model_is_passed_through_on_the_default(
    world,
) -> None:
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Pass a future model on the default", body="Steps.")

    response = _delegate(client, cookies, task, pcm, model="gpt-5")

    assert response.status_code == 200, response.text
    assert pcm.create_chat_runtimes == [(None, "gpt-5")]


def test_a_vague_delegation_is_refused_with_the_sentence_to_describe_it(world) -> None:
    """The PWA's delegate call shows the engine's refusal rather than handing a vague task over."""
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Do the thing.", body="")

    response = _delegate(client, cookies, task, pcm)

    assert response.status_code == 400
    error = response.json()["error"]
    assert error["code"] == "invalid_task"
    assert error["message"] == "Describe the task in at least a sentence before delegating"
    assert pcm.create_chat_calls == []


async def test_a_delegation_needs_the_session_cookie_and_the_revision(world) -> None:
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Guarded")

    anonymous = client.post(
        f"/api/tasks/{task['id']}/delegate",
        json={"workspace": "personal", "expected_revision": task["revision"]},
    )
    assert anonymous.status_code == 401

    for body in (
        {"workspace": "personal"},
        {"workspace": "somewhere-else", "expected_revision": task["revision"]},
        {"expected_revision": task["revision"]},
    ):
        response = client.post(
            f"/api/tasks/{task['id']}/delegate", json=body, cookies=cookies
        )
        assert response.status_code == 400, body
    assert pcm.start_stream_calls == []


async def test_a_stale_revision_is_a_409_and_starts_nothing(world) -> None:
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Planned against an older read")
    fresh = client.patch(
        f"/api/tasks/{task['id']}",
        json={
            "workspace": "personal",
            "expected_revision": task["revision"],
            "due": "2026-10-05",
        },
        cookies=cookies,
    ).json()["task"]

    response = client.post(
        f"/api/tasks/{task['id']}/delegate",
        json={"workspace": "personal", "expected_revision": task["revision"]},
        cookies=cookies,
    )

    assert response.status_code == 409
    error = response.json()["error"]
    assert error["code"] == "task_revision_conflict"
    assert error["retryable"] is True
    assert pcm.create_chat_calls == []
    assert pcm.start_stream_calls == []
    # And nothing on the task changed.
    assert client.get(
        f"/api/tasks/{task['id']}?workspace=personal", cookies=cookies
    ).json()["task"]["revision"] == fresh["revision"]


async def test_a_foreign_task_is_a_404_and_starts_nothing(world) -> None:
    client, cookies, _config, pcm = world
    mine = _create(client, cookies, title="Personal task")
    theirs = _create(client, cookies, title="Work task", workspace="work")

    response = client.post(
        f"/api/tasks/{mine['id']}/delegate",
        json={"workspace": "work", "expected_revision": mine["revision"]},
        cookies=cookies,
    )
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "task_not_found"

    unknown = client.post(
        f"/api/tasks/{'f' * 32}/delegate",
        json={"workspace": "personal", "expected_revision": "x"},
        cookies=cookies,
    )
    assert unknown.status_code == 404
    assert pcm.start_stream_calls == []
    assert theirs["id"] != mine["id"]


async def test_a_second_delegation_returns_the_attempt_and_makes_no_chat(
    world,
) -> None:
    """The double click, over HTTP: one delegation, one attempt, and a reply that
    says which happened."""
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Only once")

    first = _delegate(client, cookies, task, pcm).json()
    second = _delegate(
        client, cookies, client.get(
            f"/api/tasks/{task['id']}?workspace=personal", cookies=cookies
        ).json()["task"], pcm
    ).json()

    assert first["created"] is True
    assert second["created"] is False
    assert second["attempt"]["attempt_id"] == first["attempt"]["attempt_id"]
    assert second["chat_id"] == first["chat_id"]
    assert len(pcm.create_chat_calls) == 1
    assert len(pcm.start_stream_calls) == 1


async def test_a_live_attempt_does_not_accept_an_incompatible_model_override(world) -> None:
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Validate a second delegation")
    first = _delegate(client, cookies, task, pcm)
    assert first.status_code == 200, first.text
    current = client.get(f"/api/tasks/{task['id']}?workspace=personal", cookies=cookies).json()["task"]
    assert current["live_attempt_id"] == first.json()["attempt"]["attempt_id"]

    response = _delegate(client, cookies, current, pcm, provider="opencode", model="fable")

    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "invalid_task_field"
    assert len(pcm.create_chat_calls) == 1
    assert len(pcm.start_stream_calls) == 1


async def test_the_attempt_gestures_are_reachable_and_needs_no_revision(
    world) -> None:
    """The gesture routes act on an attempt, not on a record, so they take no
    `expected_revision`: there is no field for a caller to guess and no edit being
    planned that could go stale."""
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Gestures")
    delegated = _delegate(client, cookies, task, pcm).json()
    attempt_id = delegated["attempt"]["attempt_id"]
    stopped = client.post(
        f"/api/tasks/{task['id']}/attempt/{attempt_id}/stop",
        json={"workspace": "personal"},
        cookies=cookies,
    )
    assert stopped.status_code == 200, stopped.text
    assert stopped.json()["attempt"]["state"] == "stopped"
    # `stopped` is only appended from inside the coroutine, so this is the stop
    # having been *awaited* and not merely built.
    assert pcm.stopped == ["chat-1"]
    # The stop reply carries the task, so the board's row updates from one answer
    # rather than reading "Running" over a turn that has ended.
    assert stopped.json()["task"]["attempt_state"] == "stopped"
    assert stopped.json()["task"]["live_attempt_id"] == ""

    detached = client.post(
        f"/api/tasks/{task['id']}/attempt/{attempt_id}/detach",
        json={"workspace": "personal"},
        cookies=cookies,
    )
    assert detached.status_code == 200, detached.text
    body = detached.json()
    assert body["task"]["chat_id"] is None
    assert body["task"]["attempt_id"] is None
    # Which is what makes the task completable at all.
    done = client.post(
        f"/api/tasks/{task['id']}/complete",
        json={"workspace": "personal", "expected_revision": body["task"]["revision"]},
        cookies=cookies,
    )
    assert done.status_code == 200, done.text
    assert done.json()["task"]["status"] == "done"


async def test_an_unknown_attempt_verb_or_id_is_refused(world) -> None:
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Refusals")
    attempt_id = _delegate(client, cookies, task, pcm).json()["attempt"]["attempt_id"]

    unknown = client.post(
        f"/api/tasks/{task['id']}/attempt/{'f' * 32}/stop",
        json={"workspace": "personal"},
        cookies=cookies,
    )
    assert unknown.status_code == 404
    assert unknown.json()["error"]["code"] == "task_attempt_not_found"

    # The path pattern matches any segment, so an unknown verb reaches the handler
    # and is this surface's own refusal — 400 `invalid_action`, named as such.
    unknown_verb = client.post(
        f"/api/tasks/{task['id']}/attempt/{attempt_id}/cancel",
        json={"workspace": "personal"},
        cookies=cookies,
    )
    assert unknown_verb.status_code == 400
    assert unknown_verb.json()["error"]["code"] == "invalid_action"

    anonymous = client.post(
        f"/api/tasks/{task['id']}/attempt/{attempt_id}/stop",
        json={"workspace": "personal"},
    )
    assert anonymous.status_code == 401

    unscoped = client.post(
        f"/api/tasks/{task['id']}/attempt/{attempt_id}/stop", json={}, cookies=cookies
    )
    assert unscoped.status_code == 400
    assert unscoped.json()["error"]["code"] == "workspace_required"


async def test_the_send_update_route_is_gone(world) -> None:
    """There is no `update` verb on an attempt any more: the request falls through
    to the `{action}` route, which refuses an unknown verb."""
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="No update route")
    delegated = _delegate(client, cookies, task, pcm).json()
    turns = len(pcm.start_stream_calls)

    response = client.post(
        f"/api/tasks/{task['id']}/attempt/{delegated['attempt']['attempt_id']}/update",
        json={
            "workspace": "personal",
            "expected_revision": delegated["task"]["revision"],
            "message": "x",
        },
        cookies=cookies,
    )

    assert response.status_code == 400
    assert response.json()["error"]["code"] == "invalid_action"
    assert len(pcm.start_stream_calls) == turns


def test_the_attempt_route_will_not_act_on_another_tasks_attempt(world) -> None:
    """`task_id` is the route's own path segment, and it is checked.

    An attempt id is 32 hex the user never sees, so a URL naming one task with
    another's attempt id would otherwise stop a turn on a card nobody was looking
    at. The mismatch is `task_attempt_not_found` — a 404 — because from that URL
    there is no such attempt.
    """
    client, cookies, _config, _pcm = world
    mine = _create(client, cookies, title="My task")
    theirs = _create(client, cookies, title="Someone else's")
    attempt_id = _delegate(client, cookies, mine, _pcm).json()["attempt"]["attempt_id"]

    response = client.post(
        f"/api/tasks/{theirs['id']}/attempt/{attempt_id}/stop",
        json={"workspace": "personal"},
        cookies=cookies,
    )

    assert response.status_code == 404, response.text
    assert response.json()["error"]["code"] == "task_attempt_not_found"
    # Nothing happened on either side: my attempt is still running.
    assert (
        client.get(f"/api/tasks/{mine['id']}?workspace=personal", cookies=cookies)
        .json()["task"]["attempt_state"]
        == "running"
    )


def test_a_done_task_is_refused_by_the_delegate_route(world) -> None:
    """The refusal reaches the browser too, rather than reopening the card."""
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Shipped")
    done = client.post(
        f"/api/tasks/{task['id']}/complete",
        json={"workspace": "personal", "expected_revision": task["revision"]},
        cookies=cookies,
    ).json()["task"]

    response = client.post(
        f"/api/tasks/{task['id']}/delegate",
        json={"workspace": "personal", "expected_revision": done["revision"]},
        cookies=cookies,
    )

    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "invalid_task"
    assert pcm.create_chat_calls == []
    after = client.get(f"/api/tasks/{task['id']}?workspace=personal", cookies=cookies).json()
    assert after["task"]["status"] == "done"


def test_the_complete_route_approves_a_review_ready_result(world) -> None:
    """The review, over HTTP, as one POST — the gesture the Done button makes.

    The attempt is still *live* at this point, so this is the one case where
    `complete` reaches past the linkage. Routing it through detach first would
    settle the reviewed attempt as `stopped` and lose the result, so the route
    releases and closes in one revision-checked gesture and the attempt stays as
    `ready_for_review` history.
    """
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Ready for review")
    attempt_id = _delegate(client, cookies, task, pcm).json()["attempt"]["attempt_id"]
    before = _settle(client, cookies, pcm, task["id"], report="done")
    assert before["status"] == "in_review"

    done = client.post(
        f"/api/tasks/{task['id']}/complete",
        json={"workspace": "personal", "expected_revision": before["revision"]},
        cookies=cookies,
    )

    assert done.status_code == 200, done.text
    body = done.json()["task"]
    assert body["status"] == "done"
    assert body["chat_id"] is None
    assert body["attempt_id"] is None
    history = client.get(
        f"/api/tasks/{task['id']}/attempts?workspace=personal", cookies=cookies
    ).json()["attempts"]
    assert [row["attempt_id"] for row in history] == [attempt_id]
    assert [row["state"] for row in history] == ["ready_for_review"]


def test_the_board_says_when_a_linked_chat_is_archived(world) -> None:
    """The flag the board reads instead of the browser's chat list.

    After a reload the browser holds active chats only, so an archived chat cannot
    be looked up there. The task and its attempts carry ``chat_archived`` from the
    registry, and only where a chat is named: an unlinked task has no such key.
    """
    client, cookies, _config, pcm = world
    _create(client, cookies, title="Never delegated")
    task = _create(client, cookies, title="Archived later")
    _delegate(client, cookies, task, pcm)
    chat_id = pcm.start_stream_calls[-1][0]

    def listed(title: str) -> dict:
        rows = client.get("/api/tasks?workspace=personal", cookies=cookies).json()["tasks"]
        return next(row for row in rows if row["title"] == title)

    assert listed("Archived later")["chat_archived"] is False
    assert "chat_archived" not in listed("Never delegated")

    pcm.chats[chat_id].archived = True

    assert listed("Archived later")["chat_archived"] is True
    assert "chat_archived" not in listed("Never delegated")
    read = client.get(
        f"/api/tasks/{task['id']}?workspace=personal", cookies=cookies
    ).json()["task"]
    assert read["chat_archived"] is True
    history = client.get(
        f"/api/tasks/{task['id']}/attempts?workspace=personal", cookies=cookies
    ).json()
    assert history["task"]["chat_archived"] is True
    assert [row["chat_archived"] for row in history["attempts"]] == [True]


def test_the_complete_route_still_refuses_a_turn_still_running(world) -> None:
    """The narrowness is the point: a turn in flight has no result to approve."""
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="Still running")
    _delegate(client, cookies, task, pcm)
    running = client.get(
        f"/api/tasks/{task['id']}?workspace=personal", cookies=cookies
    ).json()["task"]

    refused = client.post(
        f"/api/tasks/{task['id']}/complete",
        json={"workspace": "personal", "expected_revision": running["revision"]},
        cookies=cookies,
    )

    assert refused.status_code == 400, refused.text
    assert refused.json()["error"]["code"] == "task_invalid"
    assert client.get(
        f"/api/tasks/{task['id']}?workspace=personal", cookies=cookies
    ).json()["task"]["status"] == "in_progress"


async def test_the_attempt_history_reads_the_whole_story(world) -> None:
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="History")
    first = _delegate(client, cookies, task, pcm).json()
    stopped = client.post(
        f"/api/tasks/{task['id']}/attempt/{first['attempt']['attempt_id']}/stop",
        json={"workspace": "personal"},
        cookies=cookies,
    )
    assert stopped.status_code == 200, stopped.text
    assert stopped.json()["attempt"]["state"] == "stopped"
    retried = _delegate(
        client, cookies, client.get(
            f"/api/tasks/{task['id']}?workspace=personal", cookies=cookies
        ).json()["task"], pcm
    ).json()

    response = client.get(
        f"/api/tasks/{task['id']}/attempts?workspace=personal", cookies=cookies
    )

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["workspace"] == "personal"
    # The live attempt leads, and the stopped one it replaced is still there.
    assert [row["attempt_id"] for row in payload["attempts"]] == [
        retried["attempt"]["attempt_id"],
        first["attempt"]["attempt_id"],
    ]
    assert payload["attempts"][0]["state"] == "running"
    assert payload["attempts"][1]["state"] == "stopped"
    assert payload["task"]["id"] == task["id"]

    for query in ("", "?workspace=", "?workspace=somewhere-else"):
        refused = client.get(
            f"/api/tasks/{task['id']}/attempts{query}", cookies=cookies
        )
        assert refused.status_code == 400, query
        assert refused.json()["error"]["code"] == "workspace_required"
    assert client.get(
        f"/api/tasks/{task['id']}/attempts?workspace=personal"
    ).status_code == 401


async def test_a_delegated_task_cannot_be_completed_while_the_attempt_is_live(
    world,
) -> None:
    """The board's own completion route refuses a linked task: a turn in flight is
    not something the user closes behind its back, and this is the surface where
    that used to be the one gesture that worked."""
    client, cookies, _config, pcm = world
    task = _create(client, cookies, title="In flight")
    delegated = _delegate(client, cookies, task, pcm).json()

    response = client.post(
        f"/api/tasks/{task['id']}/complete",
        json={
            "workspace": "personal",
            "expected_revision": delegated["task"]["revision"],
        },
        cookies=cookies,
    )

    assert response.status_code == 400
    assert response.json()["error"]["code"] == "task_invalid"
    listed = client.get("/api/tasks?workspace=personal", cookies=cookies).json()
    assert listed["tasks"][0]["status"] == "in_progress"


async def test_an_unavailable_control_plane_is_a_503_on_delegation(
    tmp_path: Path, monkeypatch
) -> None:
    """First-run bootstrap has no control plane. Delegation starts a turn, so a 503
    is the honest answer — a 400 would read as a malformed request the user could
    fix by editing the body."""
    monkeypatch.setenv("CIAO_MEMORY_DIR", str(tmp_path / ".runtime"))
    monkeypatch.setattr("ciao.sync_skills.sync_workspace_skills", lambda *_a, **_kw: None)
    config = CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=tmp_path,
        state_path=tmp_path / ".runtime" / "state.json",
        media_root=tmp_path / ".runtime" / "media",
        workspaces={"personal": WorkspaceConfig(name="personal", vault_root="memory-vault/personal")},
    )
    serializer = URLSafeTimedSerializer("test-token")
    app = Starlette(
        routes=[Route("/api/tasks/{task_id}/delegate", task_delegate, methods=["POST"])],
        middleware=[Middleware(AuthMiddleware, serializer=serializer)],
    )
    app.state.config = config
    app.state.mcp_service = None
    with TestClient(app) as client:
        response = client.post(
            f"/api/tasks/{'a' * 32}/delegate",
            json={"workspace": "personal", "expected_revision": "x"},
            cookies={SESSION_COOKIE: serializer.dumps({"user": "owner"})},
        )
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "unavailable"


def test_link_chat_route_assigns_without_launch_and_remove_cannot_release(world) -> None:
    client, cookies, _config, pcm = world
    pcm.chats["chat-user"] = SimpleNamespace(
        chat_id="chat-user", project_id="project-home", title="Working chat", archived=False, helper={}
    )
    created = _create(client, cookies, title="Linked from a chat")

    linked = client.post(
        f"/api/tasks/{created['id']}/chats",
        json={
            "workspace": "personal",
            "expected_revision": created["revision"],
            "chat_id": "chat-user",
        },
        cookies=cookies,
    )
    assert linked.status_code == 200, linked.text
    task = linked.json()["task"]
    assert task["linked_chats"] == []
    assert task["chat_id"] == "chat-user"
    assert task["attempt_id"] == pcm.chats["chat-user"].helper["attempt_id"]
    assert task["attempt_state"] == "needs_you"
    assert task["status"] == "in_progress"
    assert not pcm.start_stream_calls and not pcm.create_chat_calls

    unlinked = client.post(
        f"/api/tasks/{created['id']}/chats",
        json={
            "workspace": "personal",
            "expected_revision": linked.json()["task"]["revision"],
            "chat_id": "chat-user",
            "remove": True,
        },
        cookies=cookies,
    )
    assert unlinked.status_code == 400, unlinked.text
    assert unlinked.json()["error"]["code"] == "invalid_action"


def test_progress_note_routes_add_and_reword_a_note_at_the_read_revision(world) -> None:
    """`POST .../updates` and `PATCH .../updates/{id}`: a note is not an edit of the task.

    A note needs the revision the board read and must be text; adding or rewording
    it never changes the task's description or status.
    """
    client, cookies, _config, _pcm = world
    todo = _create(client, cookies, title="Write the runbook")
    url = f"/api/tasks/{todo['id']}/updates"
    # Notes are recorded only while a task is in progress or in review.
    early = client.post(
        url, json={"workspace": "personal", "expected_revision": todo["revision"], "text": "x"},
        cookies=cookies,
    )
    assert early.status_code == 400 and "in progress" in early.json()["error"]["message"]
    started = client.patch(
        f"/api/tasks/{todo['id']}",
        json={"workspace": "personal", "expected_revision": todo["revision"], "status": "in_progress"},
        cookies=cookies,
    )
    assert started.status_code == 200, started.text
    created = started.json()["task"]

    assert client.post(url, json={"workspace": "personal", "text": "x"}, cookies=cookies).status_code == 400
    not_text = client.post(
        url, json={"workspace": "personal", "expected_revision": created["revision"], "text": 5},
        cookies=cookies,
    )
    assert not_text.status_code == 400
    stale = client.post(
        url, json={"workspace": "personal", "expected_revision": "stale", "text": "Drafted steps 1-3."},
        cookies=cookies,
    )
    assert stale.status_code == 409, stale.text
    assert stale.json()["error"]["code"] == "task_revision_conflict"

    added = client.post(
        url,
        json={"workspace": "personal", "expected_revision": created["revision"], "text": "Drafted steps 1-3."},
        cookies=cookies,
    )
    assert added.status_code == 200, added.text
    task = added.json()["task"]
    (note,) = task["updates"]
    assert note["text"] == "Drafted steps 1-3."
    assert (task["body"], task["status"]) == (created["body"], created["status"])

    reworded = client.patch(
        f"{url}/{note['id']}",
        json={"workspace": "personal", "expected_revision": task["revision"], "text": "Drafted steps 1-4."},
        cookies=cookies,
    )
    assert reworded.status_code == 200, reworded.text
    task = reworded.json()["task"]
    assert [(n["id"], n["text"]) for n in task["updates"]] == [(note["id"], "Drafted steps 1-4.")]
    assert (task["body"], task["status"]) == (created["body"], created["status"])
    assert client.get(
        f"/api/tasks/{todo['id']}?workspace=personal", cookies=cookies
    ).json()["task"]["updates"][0]["text"] == "Drafted steps 1-4."


# ── Decision reasons (#1726) ───────────────────────────────────────────


def _delete(client: TestClient, cookies: dict[str, str], task: dict, **extra):
    return client.request(
        "DELETE",
        f"/api/tasks/{task['id']}",
        json={"workspace": "personal", "expected_revision": task["revision"], **extra},
        cookies=cookies,
    )


def _task_file(config: CiaoConfig, task: dict) -> Path:
    return config.workspace_vault_root("personal") / "Workspace" / "Tasks" / f"{task['id']}.md"


def test_delete_with_a_reason_persists_the_decision_row(world) -> None:
    client, cookies, config, _pcm = world
    created = _create(client, cookies, title="Dismissed")
    response = _delete(client, cookies, created, reason="wrong person")
    assert response.status_code == 200, response.text
    rows = read_decisions(config.workspace_vault_root("personal"))
    assert len(rows) == 1
    assert (rows[0]["kind"], rows[0]["reason"]) == ("delete", "wrong person")
    assert (rows[0]["actor"], rows[0]["via"]) == ("user", "pwa")
    assert rows[0]["task_id"] == created["id"]


@pytest.mark.parametrize("reason", [5, None])
def test_delete_with_a_non_string_reason_is_a_400_and_keeps_the_file(world, reason) -> None:
    client, cookies, config, _pcm = world
    created = _create(client, cookies, title="Keep")
    response = _delete(client, cookies, created, reason=reason)
    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "invalid_task"
    assert _task_file(config, created).is_file()
    assert read_decisions(config.workspace_vault_root("personal")) == []


def test_delete_with_an_overlong_reason_is_a_400(world) -> None:
    client, cookies, config, _pcm = world
    created = _create(client, cookies, title="Keep")
    response = _delete(client, cookies, created, reason="x" * 1001)
    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "invalid_task"
    assert _task_file(config, created).is_file()


def test_complete_with_a_reason_on_a_plain_task_is_a_400_invalid_action_and_the_task_stays_open(
    world,
) -> None:
    client, cookies, config, _pcm = world
    created = _create(client, cookies, title="Plain")
    response = client.post(
        f"/api/tasks/{created['id']}/complete",
        json={"workspace": "personal", "expected_revision": created["revision"], "reason": "x"},
        cookies=cookies,
    )
    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "invalid_action"
    row = client.get(f"/api/tasks/{created['id']}?workspace=personal", cookies=cookies).json()["task"]
    assert row["status"] == "backlog"
    assert read_decisions(config.workspace_vault_root("personal")) == []


def test_complete_rejects_a_non_string_reason(world) -> None:
    client, cookies, _config, _pcm = world
    created = _create(client, cookies, title="Plain")
    response = client.post(
        f"/api/tasks/{created['id']}/complete",
        json={"workspace": "personal", "expected_revision": created["revision"], "reason": 5},
        cookies=cookies,
    )
    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "invalid_task"


def test_the_complete_route_records_an_approve_row_with_the_reason(world) -> None:
    client, cookies, config, pcm = world
    task = _create(client, cookies, title="Ready for review")
    _delegate(client, cookies, task, pcm)
    before = _settle(client, cookies, pcm, task["id"], report="done")
    done = client.post(
        f"/api/tasks/{task['id']}/complete",
        json={"workspace": "personal", "expected_revision": before["revision"], "reason": "good as is"},
        cookies=cookies,
    )
    assert done.status_code == 200, done.text
    rows = read_decisions(config.workspace_vault_root("personal"))
    assert [(row["kind"], row["reason"]) for row in rows] == [("approve", "good as is")]


def test_detach_route_accepts_a_reason_and_other_verbs_refuse_it(world) -> None:
    client, cookies, config, pcm = world
    task = _create(client, cookies, title="Reject me")
    attempt_id = _delegate(client, cookies, task, pcm).json()["attempt"]["attempt_id"]
    base = f"/api/tasks/{task['id']}/attempt/{attempt_id}"

    refused = client.post(f"{base}/stop", json={"workspace": "personal", "reason": "x"}, cookies=cookies)
    assert refused.status_code == 400, refused.text
    assert refused.json()["error"]["code"] == "invalid_action"
    wrong_type = client.post(f"{base}/detach", json={"workspace": "personal", "reason": 5}, cookies=cookies)
    assert wrong_type.status_code == 400, wrong_type.text
    assert wrong_type.json()["error"]["code"] == "invalid_task"

    _settle(client, cookies, pcm, task["id"], report="done")
    detached = client.post(
        f"{base}/detach", json={"workspace": "personal", "reason": "not a task"}, cookies=cookies
    )
    assert detached.status_code == 200, detached.text
    rows = read_decisions(config.workspace_vault_root("personal"))
    assert [(row["kind"], row["reason"]) for row in rows] == [("reject", "not a task")]


def test_patch_still_refuses_a_reason_key(world) -> None:
    client, cookies, _config, _pcm = world
    created = _create(client, cookies, title="Patch me")
    response = client.patch(
        f"/api/tasks/{created['id']}",
        json={"workspace": "personal", "expected_revision": created["revision"], "reason": "x"},
        cookies=cookies,
    )
    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "invalid_task_field"


def test_task_rows_carry_created_by_null_for_a_user_filed_task(world) -> None:
    client, cookies, _config, _pcm = world
    created = _create(client, cookies, title="Mine")
    assert created["created_by"] is None
    listed = client.get("/api/tasks?workspace=personal", cookies=cookies).json()["tasks"]
    assert [row["created_by"] for row in listed] == [None]
    got = client.get(f"/api/tasks/{created['id']}?workspace=personal", cookies=cookies).json()["task"]
    assert got["created_by"] is None


# ── Task order (#2087) ───────────────────────────────────────────────────


def _board_order(client: TestClient, cookies: dict[str, str], workspace: str = "personal") -> dict:
    return client.get(f"/api/tasks?workspace={workspace}", cookies=cookies).json()


def test_list_returns_order_sequences(world) -> None:
    client, cookies, _config, _pcm = world
    first = _create(client, cookies, title="Alpha")
    second = _create(client, cookies, title="Beta")
    payload = _board_order(client, cookies)
    assert payload["order_error"] is None
    assert payload["order"]["version"] >= 0
    assert payload["order"]["sequences"] == {
        "backlog": [first["id"], second["id"]],
        "in_progress": [],
        "in_review": [],
        "done": [],
    }
    assert [row["id"] for row in payload["tasks"]] == [first["id"], second["id"]]


def test_patch_with_placement_200_and_order_in_response(world) -> None:
    client, cookies, _config, _pcm = world
    first = _create(client, cookies, title="Alpha")
    second = _create(client, cookies, title="Beta")
    base = _board_order(client, cookies)["order"]["version"]
    response = client.patch(
        f"/api/tasks/{second['id']}",
        json={
            "workspace": "personal",
            "expected_revision": second["revision"],
            "status": "in_progress",
            "placement": {"before_id": None, "after_id": None, "expected_order_version": base},
        },
        cookies=cookies,
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["task"]["status"] == "in_progress"
    assert body["order_error"] is None
    assert body["order"]["version"] == base + 1
    assert body["order"]["sequences"]["in_progress"] == [second["id"]]
    assert body["order"]["sequences"]["backlog"] == [first["id"]]


def test_patch_placement_malformed_400(world) -> None:
    client, cookies, _config, _pcm = world
    first = _create(client, cookies, title="Alpha")
    second = _create(client, cookies, title="Beta")
    base = _board_order(client, cookies)["order"]["version"]

    def patch(placement, **extra):
        return client.patch(
            f"/api/tasks/{first['id']}",
            json={
                "workspace": "personal",
                "expected_revision": first["revision"],
                "placement": placement,
                **extra,
            },
            cookies=cookies,
        )

    cases = [
        {"expected_order_version": True},
        {"before_id": second["id"], "after_id": second["id"], "expected_order_version": base},
        "not-a-dict",
    ]
    for placement in cases:
        response = patch(placement, status="in_progress")
        assert response.status_code == 400, placement
        assert response.json()["error"]["code"] == "task_order_invalid", placement
    # A placement on a write that keeps the status is refused, not ignored.
    renamed = patch({"expected_order_version": base}, title="Renamed")
    assert renamed.status_code == 400
    assert renamed.json()["error"]["code"] == "task_order_invalid"


def test_order_route_requires_version_400(world) -> None:
    client, cookies, _config, _pcm = world
    task = _create(client, cookies, title="Alpha")
    for body in ({}, {"expected_order_version": True}, {"expected_order_version": "0"}):
        response = client.post(
            f"/api/tasks/{task['id']}/order",
            json={"workspace": "personal", **body},
            cookies=cookies,
        )
        assert response.status_code == 400
        assert response.json()["error"]["code"] == "expected_order_version_required"


def test_order_route_moves_within_the_column(world) -> None:
    client, cookies, _config, _pcm = world
    first = _create(client, cookies, title="Alpha")
    second = _create(client, cookies, title="Beta")
    base = _board_order(client, cookies)["order"]["version"]
    response = client.post(
        f"/api/tasks/{second['id']}/order",
        json={
            "workspace": "personal",
            "before_id": first["id"],
            "expected_order_version": base,
        },
        cookies=cookies,
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["task"]["id"] == second["id"]
    assert body["order"]["sequences"]["backlog"] == [second["id"], first["id"]]
    assert body["order_error"] is None
    assert _board_order(client, cookies)["tasks"][0]["id"] == second["id"]


def test_order_route_conflict_409_retryable(world) -> None:
    client, cookies, _config, _pcm = world
    first = _create(client, cookies, title="Alpha")
    second = _create(client, cookies, title="Beta")
    response = client.post(
        f"/api/tasks/{second['id']}/order",
        json={"workspace": "personal", "before_id": first["id"], "expected_order_version": 9999},
        cookies=cookies,
    )
    assert response.status_code == 409
    error = response.json()["error"]
    assert error["code"] == "task_order_conflict"
    assert error["retryable"] is True


def test_order_route_unauthenticated_rejected(world) -> None:
    client, cookies, _config, _pcm = world
    task = _create(client, cookies, title="Alpha")
    anonymous = client.post(
        f"/api/tasks/{task['id']}/order",
        json={"workspace": "personal", "expected_order_version": 1},
    )
    assert anonymous.status_code == 401


def test_an_unreadable_order_file_is_reported_and_refuses_a_placement(world) -> None:
    client, cookies, config, _pcm = world
    first = _create(client, cookies, title="Alpha")
    second = _create(client, cookies, title="Beta")
    order_file = config.workspace_vault_root("personal") / "Workspace" / "task-order.json"
    order_file.write_text("{not json", encoding="utf-8")

    payload = _board_order(client, cookies)
    assert isinstance(payload["order_error"], str) and payload["order_error"]
    assert payload["order"]["version"] == -1
    assert [row["id"] for row in payload["tasks"]] == [first["id"], second["id"]]

    response = client.post(
        f"/api/tasks/{second['id']}/order",
        json={"workspace": "personal", "before_id": first["id"], "expected_order_version": -1},
        cookies=cookies,
    )
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "task_order_unreadable"
