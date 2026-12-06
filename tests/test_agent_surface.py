"""The agent dispatcher over managed MCP grants, and the control plane behind it."""
from __future__ import annotations

import asyncio
import inspect
import json
import os
import shlex
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from unittest.mock import AsyncMock

from ciao.agent_surface import AgentDispatcher
from tests.test_mcp_server import _service


class _Response:
    """The dispatcher's ``(status, envelope)`` in the shape the tests read."""

    def __init__(self, status_code: int, payload: dict) -> None:
        self.status_code = status_code
        self._payload = payload

    def json(self) -> dict:
        return self._payload

    @property
    def text(self) -> str:
        return json.dumps(self._payload)


class _McpClient:
    """Runs operations through the managed MCP dispatcher, as `POST /agent/mcp` does."""

    def __init__(self, service) -> None:
        self.service = service

    def __enter__(self) -> "_McpClient":
        return self

    def __exit__(self, *_exc) -> None:
        return None


def _client(service) -> _McpClient:
    return _McpClient(service)


def _token(service, chat_id: str = "chat-1", workspace: str = "personal", *, unattended: bool = False) -> str:
    """A discovered MCP grant with an open execution window (attended by default)."""
    token, _ = service.registry.issue(
        chat_id=chat_id, project_id="project-1", workspace=workspace, provider="claude",
        audience="mcp", fresh=True,
    )
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=unattended)
    return token


def _post(client: _McpClient, token: str, op: str, arguments: dict | None = None) -> _Response:
    status, envelope = asyncio.run(
        AgentDispatcher(client.service).dispatch(
            token, op, arguments if arguments is not None else {}, surface="mcp",
        )
    )
    return _Response(status, envelope)


def test_dispatch_requires_a_valid_bearer_token(tmp_path: Path) -> None:
    service, _ = _service(tmp_path)
    with _client(service) as client:
        assert _post(client, "", "context_get").status_code == 401
        bad = _post(client, "not-a-token", "context_get")
    assert bad.status_code == 401
    assert bad.json()["error"]["code"] == "unauthorized"


def test_dispatch_runs_the_registered_tool_and_tags_telemetry_mcp(tmp_path: Path) -> None:
    service, _ = _service(tmp_path)
    token = _token(service)
    with _client(service) as client:
        response = _post(client, token, "context_get")
    assert response.status_code == 200
    assert response.json() == {
        "ok": True,
        "data": {"chat_id": "chat-1", "workspace": "personal", "system": {"server": "ok"}},
    }
    record = json.loads(service._telemetry_path.read_text(encoding="utf-8").splitlines()[-1])
    assert record["surface"] == "mcp"
    assert record["tool"] == "context_get"
    assert record["chat_id"] == "chat-1"
    assert record["status"] == "ok"


def test_unknown_operation_and_bad_arguments_are_envelopes_with_telemetry(tmp_path: Path) -> None:
    service, _ = _service(tmp_path)
    token = _token(service)
    with _client(service) as client:
        unknown = _post(client, token, "frobnicate")
        bad = _post(client, token, "vault_search", {"query": "x", "limit": "many"})
    assert unknown.status_code == 404
    assert unknown.json()["error"]["code"] == "unknown_operation"
    assert bad.status_code == 400
    assert bad.json()["ok"] is False
    assert bad.json()["error"]["code"] == "invalid_request"
    records = [json.loads(line) for line in service._telemetry_path.read_text(encoding="utf-8").splitlines()]
    assert records[-1]["tool"] == "vault_search"
    assert records[-1]["status"] == "error"
    assert records[-1]["error_code"] == "invalid_request"
    assert records[-1]["surface"] == "mcp"


def test_plan_mode_gate_applies_to_managed_mcp_writes(tmp_path: Path) -> None:
    service, _ = _service(tmp_path, mode="plan")
    token = _token(service)
    with _client(service) as client:
        response = _post(client, token, "memory_update", {"region": "memory", "action": "add", "entry": "x"})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "plan_mode_read_only"


def test_context_logs_is_a_read() -> None:
    from ciao import mcp_server

    assert mcp_server.OPERATIONS_BY_NAME["context_logs"].annotations == mcp_server._READ


def test_rare_admin_operations_are_registered(tmp_path: Path) -> None:
    removed = {
        "context_get", "projects_list", "project_get",
        "project", "project_action", "workspaces_list",
    }
    service, _ = _service(tmp_path)
    assert removed <= set(service.operation_table)
    assert "gws_status" not in service.operation_table


def test_chat_operations_are_registered(tmp_path: Path) -> None:
    chat_group = {
        "chats_list", "chat_get", "chat_create", "chat_update", "chat_send",
        "chat_continue", "chat_retry", "chat_handover", "chat_reload", "chat_archive",
        "chat_delete", "chat_stop",
    }
    service, _ = _service(tmp_path)
    assert chat_group <= set(service.operation_table)


def test_note_related_is_a_read(tmp_path: Path) -> None:
    from ciao import mcp_server

    service, _ = _service(tmp_path)
    assert "note_related" in service.operation_table
    assert mcp_server.OPERATIONS_BY_NAME["note_related"].annotations == mcp_server._READ


def test_note_create_is_a_write(tmp_path: Path) -> None:
    from ciao import mcp_server

    service, _ = _service(tmp_path)
    assert "note_create" in service.operation_table
    assert mcp_server.OPERATIONS_BY_NAME["note_create"].annotations == mcp_server._WRITE


def test_a_plan_mode_chat_cannot_create_a_note(tmp_path: Path) -> None:
    service, _ = _service(tmp_path, mode="plan")
    token = _token(service)
    with _client(service) as client:
        response = _post(client, token, "note_create", {"note_type": "person", "title": "Sofia"})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "plan_mode_read_only"


def test_schedule_operations_are_registered(tmp_path: Path) -> None:
    group = {
        "schedules_list", "schedule", "schedule_action",
    }
    service, _ = _service(tmp_path)
    assert group <= set(service.operation_table)


# ── The task board surface (#1021, B3) ────────────────────────────────────
#
# One workspace-scoped service behind both the task tools and `/api/tasks*`, so
# what an agent can do to a task is a property of the operation table and the
# store, not of whichever surface asked.


def _task_service(tmp_path: Path, *, mode: str = "auto"):
    """A real control plane over two sibling workspaces, plus a dispatcher."""
    from ciao.config import CiaoConfig, WorkspaceConfig
    from ciao.control_plane import CiaoControlPlane

    config = CiaoConfig(
        pwa_auth_token="test",
        workspace_root=tmp_path,
        state_path=tmp_path / ".runtime" / "state.json",
        media_root=tmp_path / ".runtime" / "media",
        vault_root=tmp_path / "memory-vault",
        workspaces={
            "personal": WorkspaceConfig(name="personal", vault_root="memory-vault/personal"),
            "work": WorkspaceConfig(name="work", vault_root="memory-vault/work"),
        },
    )

    class _Pcm:
        """Only what the task service reads: one chat's mode, and the roots."""

        def __init__(self) -> None:
            self.chat = SimpleNamespace(
                mode=mode, user_turn_count=1, user_turn_unattended={},
                user_turn_origin={}, helper={},
            )

        def _workspace_vault_root(self, workspace: str) -> Path:
            return config.workspace_vault_root(workspace)

        def get_chat(self, _chat_id: str):
            return self.chat

        def get_active_stream(self, _chat_id: str):
            return None

        def get_project(self, _project_id: str):
            return None

        def list_projects(self, _workspace: str | None = None):
            return []

    service, _fake = _service(tmp_path)
    service.bind(
        CiaoControlPlane(
            config, project_chat_manager=_Pcm(), schedule_manager=SimpleNamespace()
        )
    )
    return service


def test_task_operations_register_reads_writes_and_destructive_delete(
    tmp_path: Path,
) -> None:
    """Reads are `_READ`, ordinary writes `_WRITE`, permanent deletion `_DESTRUCTIVE`.

    The annotations are what the plan-mode gate and the approval split read, so
    a `_READ` entry on a write would let a plan-mode chat file a task. And
    `task_action` is `_WRITE`, not `_DESTRUCTIVE`: the store refuses an agent's
    completion outright, so it carries no reachable destructive effect.
    `task_delete` *is* `_DESTRUCTIVE`, because it unlinks the user's record with
    no trash; the control plane separately refuses it on an unattended turn.
    `task_attempt_action` is also `_DESTRUCTIVE`, because its `stop` ends a turn
    irreversibly — the same reason `chat_stop` is ask-class.
    """
    from ciao import mcp_server

    service = _task_service(tmp_path)
    assert {
        "task_list", "task_get", "task_create", "task_update", "task_delete",
        "task_action", "task_delegate", "task_attempt_action",
    } <= set(service.operation_table)
    for name in ("task_list", "task_get"):
        assert mcp_server.OPERATIONS_BY_NAME[name].annotations == mcp_server._READ
    for name in ("task_create", "task_update", "task_action", "task_delegate"):
        annotations = mcp_server.OPERATIONS_BY_NAME[name].annotations
        assert annotations == mcp_server._WRITE, name
        assert annotations.readOnlyHint is False
    for name in ("task_delete", "task_attempt_action"):
        assert (
            mcp_server.OPERATIONS_BY_NAME[name].annotations
            == mcp_server._DESTRUCTIVE
        ), name


def test_an_agent_can_file_a_task_but_completes_only_with_a_reason(
    tmp_path: Path,
) -> None:
    """The store's completion rule, end to end through managed MCP.

    Filing works; a column move is the app's (`managed_write_forbidden`), and
    completing does not happen unless the user's reason comes with it, however
    it is spelled. A refusal leaves the record exactly where it was.
    """
    service = _task_service(tmp_path)
    token = _token(service)
    with _client(service) as client:
        created = _post(client, token, "task_create", {"title": "Review the diff", "due": "2026-10-20"})
        assert created.status_code == 200, created.text
        task = created.json()["data"]
        assert task["title"] == "Review the diff"
        assert task["due"] == "2026-10-20"
        assert task["href"] == f"/tasks/{task['id']}"
        revision = task["revision"]

        listed = _post(client, token, "task_list", {})
        assert [row["id"] for row in listed.json()["data"]] == [task["id"]]

        moved = _post(
            client,
            token,
            "task_action",
            {"action": "move", "task_id": task["id"], "status": "in_progress",
             "expected_revision": revision},
        )
        assert moved.status_code == 422
        assert moved.json()["error"]["code"] == "managed_write_forbidden"

        refused = _post(
            client, token, "task_action",
            {"action": "complete", "task_id": task["id"], "expected_revision": revision},
        )
        assert refused.status_code == 422
        assert refused.json()["error"]["code"] == "task_completion_requires_user"

        # Spelling it as a plain status edit is the same refusal, not a way in.
        edited = _post(
            client, token, "task_update",
            {"task_id": task["id"], "expected_revision": revision, "status": "done"},
        )
        assert edited.json()["error"]["code"] == "task_completion_requires_user"
        assert _post(client, token, "task_get", {"task_id": task["id"]}).json()["data"]["status"] == "backlog"

        # With the user's reason, `complete` is the one route that closes it.
        done = _post(
            client, token, "task_action",
            {"action": "complete", "task_id": task["id"], "expected_revision": revision,
             "reason": "The user said it shipped."},
        )
        assert done.status_code == 200, done.text
        assert done.json()["data"]["status"] == "done"


def test_a_stale_task_revision_is_a_retryable_refusal(tmp_path: Path) -> None:
    service = _task_service(tmp_path)
    token = _token(service)
    with _client(service) as client:
        created = _post(client, token, "task_create", {"title": "Plan the launch"}).json()["data"]
        first = _post(
            client, token, "task_update",
            {"task_id": created["id"], "expected_revision": created["revision"], "due": "2026-10-05"},
        )
        assert first.status_code == 200, first.text
        stale = _post(
            client, token, "task_update",
            {"task_id": created["id"], "expected_revision": created["revision"], "title": "stale"},
        )
        assert stale.status_code == 422
        error = stale.json()["error"]
        assert error["code"] == "task_revision_conflict"
        assert error["retryable"] is True
        assert _post(client, token, "task_get", {"task_id": created["id"]}).json()["data"]["due"] == "2026-10-05"


def test_a_task_in_another_workspace_is_not_reachable_from_this_chat(tmp_path: Path) -> None:
    service = _task_service(tmp_path)
    personal, work = _token(service), _token(service, "chat-w", workspace="work")
    with _client(service) as client:
        mine = _post(client, personal, "task_create", {"title": "Personal"}).json()["data"]
        theirs = _post(client, work, "task_create", {"title": "Work"}).json()["data"]
        assert [row["id"] for row in _post(client, personal, "task_list").json()["data"]] == [mine["id"]]
        assert [row["id"] for row in _post(client, work, "task_list").json()["data"]] == [theirs["id"]]
        cross = _post(client, work, "task_get", {"task_id": mine["id"]})
    assert cross.status_code == 422
    assert cross.json()["error"]["code"] == "task_not_found"


def test_plan_mode_gates_every_task_write(tmp_path: Path) -> None:
    """The gate the annotations claim, checked on the operations it applies to."""
    service = _task_service(tmp_path, mode="plan")
    token = _token(service)
    with _client(service) as client:
        listed = _post(client, token, "task_list", {})
        filed = _post(client, token, "task_create", {"title": "Not in plan mode"})
        moved = _post(
            client, token, "task_action",
            {"action": "move", "task_id": "a" * 32, "status": "in_progress", "expected_revision": "r"},
        )
    assert listed.status_code == 200
    for response in (filed, moved):
        assert response.status_code == 422
        assert response.json()["error"]["code"] == "plan_mode_read_only"


def test_task_delete_is_destructive_but_only_prepares_a_review(tmp_path: Path) -> None:
    """Managed MCP never removes the record: it returns the app link where the user confirms."""
    from ciao import mcp_server

    service = _task_service(tmp_path)
    assert "task_delete" in service.operation_table
    assert (
        mcp_server.OPERATIONS_BY_NAME["task_delete"].annotations
        == mcp_server._DESTRUCTIVE
    )

    token = _token(service)
    with _client(service) as client:
        created = _post(client, token, "task_create", {"title": "Remove me"}).json()["data"]
        response = _post(
            client,
            token,
            "task_delete",
            {"task_id": created["id"], "expected_revision": created["revision"], "reason": "user asked"},
        )
        assert response.status_code == 200, response.text
        data = response.json()["data"]
        assert data["state"] == "review_required"
        assert data["task_id"] == created["id"]
        assert data["href"] == (
            f"/tasks/{created['id']}?reviewDelete={created['revision']}&reviewWorkspace=personal"
        )
        kept = _post(client, token, "task_get", {"task_id": created["id"]})
    assert kept.status_code == 200
    assert kept.json()["data"]["title"] == "Remove me"


@pytest.mark.parametrize("reason", [None, "", "  "])
def test_task_complete_without_a_reason_is_refused_and_leaves_the_task_open(
    tmp_path: Path, reason: str | None
) -> None:
    service = _task_service(tmp_path)
    token = _token(service)
    with _client(service) as client:
        created = _post(client, token, "task_create", {"title": "Still open"}).json()["data"]
        arguments: dict[str, Any] = {
            "action": "complete", "task_id": created["id"],
            "expected_revision": created["revision"],
        }
        if reason is not None:
            arguments["reason"] = reason
        refused = _post(client, token, "task_action", arguments)
        assert refused.status_code in (400, 422), refused.text
        assert refused.json()["ok"] is False
        got = _post(client, token, "task_get", {"task_id": created["id"]}).json()["data"]
        assert got["status"] == "backlog"


def test_an_unattended_turn_cannot_delete_task(tmp_path: Path) -> None:
    """A scheduled turn may not even prepare a task deletion; the current turn decides.

    Only an attended request can ask for the user's record to be removed. Once
    the same chat's current turn is attended again, the review link is offered.
    """
    service = _task_service(tmp_path)
    token = _token(service)
    with _client(service) as client:
        created = _post(client, token, "task_create", {"title": "Not from a schedule"}).json()["data"]
        path = (
            service.control_plane.config.workspace_vault_root("personal")
            / "Workspace"
            / "Tasks"
            / f"{created['id']}.md"
        )
        before = path.read_bytes()
        service.control_plane.pcm.chat.user_turn_count = 2
        service.control_plane.pcm.chat.user_turn_unattended = {"1": True}

        refused = _post(
            client,
            token,
            "task_delete",
            {"task_id": created["id"], "expected_revision": created["revision"], "reason": "user asked"},
        )
        assert refused.status_code == 422
        assert refused.json()["error"]["code"] == "unattended_forbidden"
        assert path.read_bytes() == before

        # Turn 1 was the unattended one; the current turn is attended again,
        # so the deletion review is offered (and still removes nothing).
        service.control_plane.pcm.chat.user_turn_unattended = {}
        allowed = _post(
            client,
            token,
            "task_delete",
            {"task_id": created["id"], "expected_revision": created["revision"], "reason": "user asked"},
        )
        assert allowed.status_code == 200, allowed.text
        assert allowed.json()["data"]["state"] == "review_required"
        assert path.read_bytes() == before


def test_task_delete_review_writes_nothing_in_any_mode(tmp_path: Path) -> None:
    """The review is a read: plan mode may prepare it, and token and scope refusals hold."""
    service = _task_service(tmp_path)
    token = _token(service)
    with _client(service) as client:
        created = _post(client, token, "task_create", {"title": "Still here"}).json()["data"]
        path = (
            service.control_plane.config.workspace_vault_root("personal")
            / "Workspace"
            / "Tasks"
            / f"{created['id']}.md"
        )
        before = path.read_bytes()
        service.control_plane.pcm.chat.mode = "plan"

        review = _post(
            client,
            token,
            "task_delete",
            {"task_id": created["id"], "expected_revision": created["revision"], "reason": "user asked"},
        )
        assert review.status_code == 200, review.text
        assert review.json()["data"]["state"] == "review_required"
        assert path.read_bytes() == before

        unauthenticated = _post(
            client,
            "",
            "task_delete",
            {"task_id": created["id"], "expected_revision": created["revision"], "reason": "user asked"},
        )
        assert unauthenticated.status_code == 401
        assert unauthenticated.json()["error"]["code"] == "unauthorized"

        service.control_plane.pcm.chat.mode = "auto"
        other_workspace = _token(service, "chat-w", workspace="work")
        cross = _post(
            client,
            other_workspace,
            "task_delete",
            {"task_id": created["id"], "expected_revision": created["revision"], "reason": "user asked"},
        )
        assert cross.status_code == 422
        assert cross.json()["error"]["code"] == "task_not_found"
        assert path.read_bytes() == before


def test_repo_candidates_is_a_read_operation() -> None:
    from ciao import mcp_server

    assert mcp_server.OPERATIONS_BY_NAME["repo_candidates"].annotations == mcp_server._READ


def test_repo_candidates_dispatches(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path / "root"
    (root / "app" / ".git").mkdir(parents=True)
    monkeypatch.setattr("ciao.repo_link.REPO_ROOTS", (str(root),))
    service, _plane, _pcm = _names_service(tmp_path)
    with _client(service) as client:
        res = _post(client, _token(service), "repo_candidates")
    body = res.json()
    assert body["ok"] is True
    assert [c["name"] for c in body["data"]["candidates"]] == ["app"]


def test_operator_utilities_remain_and_agent_nouns_are_not_commands(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """The operator utilities need no agent session; the retired agent nouns
    (`ciao memory …`) are ordinary usage errors of the operator parser now."""
    from ciao import cli

    for argv, expected in (
        (["--help"], "proposal-check"),
        (["vault-index", "--help"], "--vault-root"),
        (["vault-lint", "--help"], "--vault-root"),
    ):
        with pytest.raises(SystemExit) as excinfo:
            cli.main(argv)
        assert excinfo.value.code == 0
        assert expected in capsys.readouterr().out

    assert cli.main(["proposal-check", str(tmp_path / "missing.md")]) == 2
    assert "cannot read" in capsys.readouterr().err
    for noun in ("memory", "help", "chat"):
        with pytest.raises(SystemExit) as excinfo:
            cli.main([noun, "status"])
        assert excinfo.value.code == 2


@pytest.mark.parametrize("stock_owned", [False, True])
def test_retired_skill_sync_preserves_unknown_copies(tmp_path: Path, stock_owned: bool) -> None:
    from ciao.sync_skills import STOCK_SKILL_MARKER, _install_stock_skills

    generated = tmp_path / ".claude" / "skills" / "ciao-cli"
    generated.mkdir(parents=True)
    entry = generated / "SKILL.md"
    entry.write_text("# Existing skill\n", encoding="utf-8")
    if stock_owned:
        (generated / STOCK_SKILL_MARKER).touch()
    owned = tmp_path / "skills" / "ciao-cli" / "SKILL.md"
    owned.parent.mkdir(parents=True)
    owned.write_text("# Workspace skill\n", encoding="utf-8")

    _, pruned = _install_stock_skills(tmp_path)

    assert pruned == 0
    assert entry.read_text(encoding="utf-8") == "# Existing skill\n"
    assert owned.read_text(encoding="utf-8") == "# Workspace skill\n"


def test_dispatch_requires_the_ciaobot_scope(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from mcp.server.auth.provider import AccessToken

    service, _ = _service(tmp_path)
    token = _token(service)

    async def scopeless(_token: str, **_kwargs):
        return AccessToken(token=_token, client_id="x", scopes=["other"], expires_at=None, claims={"token_id": "t", "chat_id": "chat-1", "workspace": "personal"})

    monkeypatch.setattr(service.registry, "verify_token", scopeless)
    with _client(service) as client:
        response = _post(client, token, "context_get")
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "forbidden"


# ── D-11: names and titles resolve like ids, inside the workspace ──────────
#
# The surface documents ids, but an agent that has just read a chat or project
# list back reaches for the name it saw. That was the most common argument
# mistake of the S0.5 sessions, so the shared operation code (the control
# plane) resolves a name or title the
# same way `chat_create` already resolved a project name — and never outside
# the principal's own workspace.


class _NamesPcm:
    """Projects and chats in two workspaces, with the fields recall needs."""

    def __init__(self) -> None:
        self.projects = {
            "project-1": SimpleNamespace(project_id="project-1", name="Ciaobot Improvements", workspace="personal"),
            "project-2": SimpleNamespace(project_id="project-2", name="Research", workspace="personal"),
            "project-w": SimpleNamespace(project_id="project-w", name="Research", workspace="work"),
        }
        self.chats = {
            "chat-1": self._chat("chat-1", "project-1", "Morning briefing"),
            "chat-2": self._chat("chat-2", "project-2", "Weekly digest"),
            "chat-3": self._chat("chat-3", "project-1", "Duplicate"),
            "chat-4": self._chat("chat-4", "project-2", "Duplicate"),
            "chat-5": self._chat("chat-5", "project-1", "Weekly digest", archived=True),
            "chat-w": self._chat("chat-w", "project-w", "Work only"),
        }
        self.updated: list[tuple[str, dict]] = []
        self.created: list[dict] = []

    def create_project(self, name, workspace, context="", *, scaffold=False, repo_path=""):
        self.created.append(
            {"name": name, "workspace": workspace, "context": context, "scaffold": scaffold, "repo_path": repo_path}
        )
        return SimpleNamespace(to_dict=lambda: {"name": name})

    @staticmethod
    def _chat(chat_id: str, project_id: str, title: str, *, archived: bool = False):
        chat = SimpleNamespace(
            chat_id=chat_id,
            project_id=project_id,
            title=title,
            archived=archived,
            mode="auto",
            provider="claude",
            last_response="",
            last_response_status="",
        )
        chat.to_dict = lambda local=True, _c=chat: {"chat_id": _c.chat_id, "title": _c.title}
        return chat

    def get_project(self, project_id: str):
        return self.projects.get(project_id)

    def list_projects(self, workspace: str | None = None):
        return [p for p in self.projects.values() if workspace is None or p.workspace == workspace]

    def get_chat(self, chat_id: str):
        return self.chats.get(chat_id)

    def list_chats(self, project_id: str | None = None):
        return [c for c in self.chats.values() if project_id is None or c.project_id == project_id]

    def is_session_local(self, _chat) -> bool:
        return True

    def get_active_stream(self, _chat_id):
        return None

    def update_chat(self, chat_id: str, **changes):
        self.updated.append((chat_id, {k: v for k, v in changes.items() if v is not None}))
        return self.chats[chat_id]

    def chat_mode(self, _chat_id: str) -> str:
        return "auto"


def _names_service(tmp_path: Path):
    """The real control plane over `_NamesPcm`, bound to a dispatcher service."""
    from ciao.control_plane import CiaoControlPlane

    service, _fake = _service(tmp_path)
    pcm = _NamesPcm()
    plane = CiaoControlPlane(
        SimpleNamespace(workspace=lambda name: object() if name in {"personal", "work"} else None),
        project_chat_manager=pcm,
        schedule_manager=SimpleNamespace(),
    )
    service.bind(plane)
    return service, plane, pcm


def test_project_create_scaffolds_the_vault_note(tmp_path: Path) -> None:
    service, plane, pcm = _names_service(tmp_path)
    principal = SimpleNamespace(workspace="personal")
    plane.project_create(principal, "Q4", "ctx")
    assert pcm.created[-1]["scaffold"] is True


def test_project_create_refuses_to_link_a_repository(tmp_path: Path) -> None:
    """Linking a repo grants later chats code-mode writes, so only the app may do it."""
    service, _plane, pcm = _names_service(tmp_path)
    token = _token(service)
    with _client(service) as client:
        res = _post(client, token, "project", {"action": "create", "name": "Q4", "repo_path": "/x"})
        plain = _post(client, token, "project", {"action": "create", "name": "Q5"})
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "managed_write_forbidden"
    assert plain.json()["ok"] is True
    assert [row["name"] for row in pcm.created] == ["Q5"]
    assert pcm.created[-1]["repo_path"] == ""


def test_chats_list_accepts_a_project_name(tmp_path: Path) -> None:
    service, _plane, _pcm = _names_service(tmp_path)
    token = _token(service)
    with _client(service) as client:
        by_id = _post(client, token, "chats_list", {"project_id": "project-2"})
        by_name = _post(client, token, "chats_list", {"project_id": "rEsEaRcH"})
        unknown = _post(client, token, "chats_list", {"project_id": "nope"})
    assert by_id.json() == by_name.json()
    assert {row["chat_id"] for row in by_name.json()["data"]} == {"chat-2", "chat-4"}
    assert unknown.json()["error"]["code"] == "project_not_found"


def test_a_project_name_never_resolves_outside_the_workspace(tmp_path: Path) -> None:
    """Two workspaces own a "Research" project; each principal sees only its own."""
    service, _plane, _pcm = _names_service(tmp_path)
    with _client(service) as client:
        personal = _post(client, _token(service, "chat-1"), "chats_list", {"project_id": "Research"})
        work = _post(client, _token(service, "chat-w", workspace="work"), "chats_list", {"project_id": "Research"})
    assert {row["chat_id"] for row in personal.json()["data"]} == {"chat-2", "chat-4"}
    assert {row["chat_id"] for row in work.json()["data"]} == {"chat-w"}


def test_chat_arguments_accept_an_unambiguous_active_title(tmp_path: Path) -> None:
    service, _plane, _pcm = _names_service(tmp_path)
    token = _token(service)
    with _client(service) as client:
        by_title = _post(client, token, "chat_get", {"chat_id": "morning briefing"})
        # Two active chats share "Duplicate"; an archived chat shares the title
        # of an active one, and only the active one may win.
        ambiguous = _post(client, token, "chat_get", {"chat_id": "Duplicate"})
        archived_twin = _post(client, token, "chat_get", {"chat_id": "Weekly digest"})
        unknown = _post(client, token, "chat_get", {"chat_id": "no such chat"})
    assert by_title.json()["data"]["chat_id"] == "chat-1"
    assert ambiguous.json()["error"]["code"] == "chat_not_found"
    assert archived_twin.json()["data"]["chat_id"] == "chat-2"
    assert unknown.json()["error"]["code"] == "chat_not_found"


def test_a_chat_title_never_resolves_outside_the_workspace(tmp_path: Path) -> None:
    service, _plane, _pcm = _names_service(tmp_path)
    with _client(service) as client:
        response = _post(client, _token(service), "chat_get", {"chat_id": "Work only"})
    assert response.json()["error"]["code"] == "chat_not_found"


def test_chat_update_resolves_both_the_chat_title_and_the_project_name(tmp_path: Path) -> None:
    service, _plane, pcm = _names_service(tmp_path)
    with _client(service) as client:
        response = _post(
            client,
            _token(service),
            "chat_update",
            {"chat_id": "Morning briefing", "project_id": "research", "title": "Renamed"},
        )
    assert response.status_code == 200
    # The stored change carries the resolved id, not the name the agent typed.
    assert pcm.updated == [("chat-1", {"title": "Renamed", "project_id": "project-2"})]


def test_chat_archive_archives_the_chat_a_title_resolved_to(tmp_path: Path) -> None:
    """`chat_archive` echoes and archives an id, so a title must be resolved first."""
    from ciao.control_plane import McpPrincipal

    _service_, plane, pcm = _names_service(tmp_path)
    archived: list[str] = []

    async def _archive(chat_id: str):
        archived.append(chat_id)
        return SimpleNamespace(path=Path("/tmp/chat.md"))

    pcm.archive_chat = _archive
    pcm.run_archive_postprocess = AsyncMock(return_value=None)
    principal = McpPrincipal(
        token_id="t", chat_id="chat-2", project_id="project-2", workspace="personal", provider="claude"
    )
    result = asyncio.run(plane.chat_archive(principal, "Morning briefing"))
    assert result["data"]["chat_id"] == "chat-1"
    assert archived == ["chat-1"]


def test_chat_delete_archive_and_handover_turn_a_teardown_refusal_into_a_tool_error(
    tmp_path: Path,
) -> None:
    from ciao.control_plane import ControlPlaneError, McpPrincipal
    from ciao.web.project_chats import _TEARDOWN_CONFLICT, ChatTeardownConflict

    _service_, plane, pcm = _names_service(tmp_path)

    def _refuse(*_args, **_kwargs):
        raise ChatTeardownConflict(_TEARDOWN_CONFLICT)

    async def _refuse_async(*_args, **_kwargs):
        raise ChatTeardownConflict(_TEARDOWN_CONFLICT)

    pcm.delete_chat = _refuse
    pcm.handover_chat = _refuse
    pcm.archive_chat = _refuse_async
    principal = McpPrincipal(
        token_id="t", chat_id="chat-2", project_id="project-2", workspace="personal", provider="claude"
    )
    calls = [
        lambda: plane.chat_delete(principal, "chat-1"),
        lambda: plane.chat_handover(principal, "chat-1", provider="claude", model="sonnet"),
        lambda: asyncio.run(plane.chat_archive(principal, "chat-1")),
    ]
    for call in calls:
        with pytest.raises(ControlPlaneError) as refused:
            call()
        assert refused.value.code == "chat_busy"
        assert refused.value.retryable is True
        assert str(refused.value) == _TEARDOWN_CONFLICT


# ── release-gate fixes (v0.18.0) ───────────────────────────────────────────
#
# The release review found real issues in the new surface; each fix below
# carries the regression that proves it, and each test fails on the code as
# it was before the fix.


def _two_workspace_plane(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """A real control plane over two sibling workspaces, post-reroot shape."""
    from ciao.config import CiaoConfig, WorkspaceConfig
    from ciao.control_plane import AgentPrincipal, CiaoControlPlane

    config = CiaoConfig(        pwa_auth_token="test",
        workspace_root=tmp_path,
        state_path=tmp_path / ".runtime" / "state.json",
        media_root=tmp_path / ".runtime" / "media",
        vault_root=tmp_path / "memory-vault",
        workspaces={
            "personal": WorkspaceConfig(name="personal", vault_root="memory-vault/personal"),
            "work": WorkspaceConfig(name="work", vault_root="memory-vault/work"),
        },
    )
    # The seam the re-rooting migration flips: per-workspace directories.
    monkeypatch.setattr(CiaoConfig, "agent_root", lambda self, name: tmp_path / name)
    # `file_surface` records its intent through the manager for a chat-scoped
    # principal (#1118), so this fake declares the method rather than relying on
    # a production-side getattr shim that does not exist.
    pcm = SimpleNamespace(
        get_active_stream=lambda chat_id: None,
        surface_chat_file=lambda chat_id, path: None,
    )
    plane = CiaoControlPlane(
        config, project_chat_manager=pcm, schedule_manager=SimpleNamespace()
    )
    principal = AgentPrincipal(
        token_id="t", chat_id="c", project_id="p", workspace="personal", provider="claude"
    )
    return plane, principal


def test_file_surface_is_scoped_to_the_principal_workspace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`file_surface` used to root at the install root, so a chat in one
    workspace could surface — and get filename suggestions from — a sibling
    workspace. Both the existence check and the suggestion walk stay inside
    the principal's own agent root now."""
    from ciao.control_plane import ControlPlaneError

    (tmp_path / "personal").mkdir()
    (tmp_path / "personal" / "notes.md").write_text("hi", encoding="utf-8")
    (tmp_path / "work").mkdir()
    (tmp_path / "work" / "secret-plan.md").write_text("x", encoding="utf-8")
    plane, principal = _two_workspace_plane(tmp_path, monkeypatch)

    assert plane.file_surface(principal, "notes.md")["ok"] is True

    # Served before the fix (the file exists under the old install root);
    # refused after, because it is outside the principal's root.
    with pytest.raises(ControlPlaneError) as excinfo:
        plane.file_surface(principal, "work/secret-plan.md")
    assert excinfo.value.code == "file_not_found"
    # The message echoes the caller's own path; the suggestions must not name
    # anything outside the principal's workspace.
    suggestions = excinfo.value.payload().get("suggestions", [])
    assert not [s for s in suggestions if s.startswith("work")]

    # The miss path walks for near matches: before the fix that walk covered
    # the sibling workspace and disclosed its filenames.
    with pytest.raises(ControlPlaneError) as miss:
        plane.file_surface(principal, "secret-plan.md")
    assert miss.value.code == "file_not_found"
    leaked = miss.value.payload().get("suggestions", [])
    assert not [s for s in leaked if "secret-plan" in s and s.startswith("work")]


def test_project_lookup_hides_foreign_ids(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A foreign-but-existent project id used to read `workspace_forbidden`
    while a nonexistent one read `project_not_found` — an existence oracle
    over other workspaces' project ids. Both read as not-found now."""
    from ciao.control_plane import ControlPlaneError

    foreign = SimpleNamespace(project_id="w1", name="Work", workspace="work")
    pcm = SimpleNamespace(
        get_project=lambda pid: foreign if pid == "w1" else None,
        get_active_stream=lambda chat_id: None,
    )
    plane, principal = _two_workspace_plane(tmp_path, monkeypatch)
    plane.pcm = pcm

    with pytest.raises(ControlPlaneError) as excinfo:
        plane._project(principal, "w1")
    assert excinfo.value.code == "project_not_found"
    assert "forbidden" not in str(excinfo.value).lower()

    with pytest.raises(ControlPlaneError) as missing:
        plane._project(principal, "no-such-project")
    assert missing.value.code == "project_not_found"


# ── Decision reasons (#1726) ─────────────────────────────────────────


def test_mcp_task_attempt_action_refuses_a_reason_on_non_detach(tmp_path: Path) -> None:
    service = _task_service(tmp_path)
    token = _token(service)
    with _client(service) as client:
        response = _post(
            client,
            token,
            "task_attempt_action",
            {"attempt_id": "b" * 32, "action": "stop", "reason": "x"},
        )
    # A refusal raised inside the op itself reaches the agent as a sanitized tool error.
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_action"
    assert "reason" not in response.json()["error"]["message"]


# ── The suggested terminal command (#1842) ─────────────────────────────────
#
# An offer is *guidance*: the command the assistant proposes so the user can
# read it, copy it and run it themselves. It is never executed, never typed
# into a shell and never sent to a host terminal, and the engine holds it in
# memory only (#1840).
#
# Two properties decide the shape of this surface. First, the offer belongs to
# the chat that asked for it: the operation has no chat argument at all, so
# there is no way to put a command on a screen the user did not ask for. The
# chat is resolved from the token's principal by its exact id — never by a
# title, because a title is a name the caller chose and an offer is not
# something a caller may aim at another chat.
#
# Second, the command is untrusted, model-authored text. It can carry a
# credential, so every refusal the agent *sees* is static and never quotes
# the text back. A malformed *type* is the schema's refusal, and the raw
# FastMCP error does carry the value that was submitted — what keeps it out
# of the engine's HTTP envelope, its log and its telemetry is the
# dispatcher's first-line sanitizer. A schema *constraint* on the text is
# deliberately not part of that schema, because a constraint would put a
# rejected command inside the validation error itself; the engine validates
# the text instead.


def _offer_config(tmp_path: Path):
    from ciao.config import CiaoConfig, WorkspaceConfig

    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    return CiaoConfig(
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


def _offer_service(tmp_path: Path):
    """A real control plane over a real chat manager, plus a dispatcher.

    The manager is the real one on purpose: the offer's id, the "same text is
    not a change" rule and the published events are its behaviour, and a stub
    would only agree with itself about them.
    """
    from ciao.control_plane import CiaoControlPlane
    from ciao.sessions import StateStore
    from ciao.transcripts import TranscriptStore
    from ciao.web.project_chats import ProjectChatManager

    config = _offer_config(tmp_path)
    runtime = tmp_path / ".runtime"
    manager = ProjectChatManager(
        config,
        state_store=StateStore(config.state_path, tmp_path, config.media_root),
        transcript_store=TranscriptStore(runtime, tmp_path / "transcripts"),
        path=runtime / "web_projects.json",
    )
    service, _fake = _service(tmp_path)
    service.bind(
        CiaoControlPlane(
            config, project_chat_manager=manager, schedule_manager=SimpleNamespace()
        )
    )
    return service, manager, config


def _offer_chat(manager, workspace: str = "personal"):
    project = manager.create_project(f"Offers {workspace}", workspace=workspace)
    chat = manager.create_chat(project.project_id, title="Offered")
    return project, chat


def _offer_token(service, chat, project, workspace: str = "personal") -> str:
    token, _principal = service.registry.issue(
        chat_id=chat.chat_id,
        project_id=project.project_id,
        workspace=workspace,
        provider="claude",
        audience="mcp",
        fresh=True,
    )
    assert service.registry.mark_discovered(token)
    assert service.registry.begin_execution(token, unattended=False)
    return token


def _telemetry(service) -> list[dict]:
    path = Path(service._telemetry_path)
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def _marker_command(marker: Path) -> str:
    """A command that would create *marker* if anything ever ran it.

    Portable by construction: it names the interpreter that is running this
    test, so it needs no shell, no ``touch`` and nothing installed, and it
    behaves the same on Windows and on a POSIX box. The quoting is the
    platform's own, so the marker path survives the round trip through a
    command line.

    The command is never executed here. It is text: the point is that it is
    a command whose *effect* would be visible if some code decided to run it.
    """
    script = "import pathlib,sys;pathlib.Path(sys.argv[1]).touch()"
    argv = [sys.executable, "-c", script, str(marker)]
    if os.name == "nt":
        return subprocess.list2cmdline(argv)
    return " ".join(shlex.quote(part) for part in argv)


def test_a_needs_action_is_a_read_with_no_caller_target() -> None:
    """The operation takes the command and nothing else.

    A chat argument would be a target: an offer is a command on a screen, and
    the screen is the chat that asked. `_READ` says what it is — guidance, not
    an execution — and the default is not mutating, so a plan-mode chat may
    still offer (the same classification `file surface` has).
    """
    from ciao import mcp_server

    operation = mcp_server.OPERATIONS_BY_NAME["chat_needs_action"]
    assert operation.annotations == mcp_server._READ
    assert set(inspect.signature(operation.fn).parameters) == {"service", "kind", "params"}


def test_a_needs_action_lands_in_the_calling_chat(tmp_path: Path) -> None:
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    token = _offer_token(service, chat, project)
    with _client(service) as client:
        response = _post(client, token, "chat_needs_action", {"kind": "command", "params": {"command": "npm install -g ciao"}})
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["data"]["chat_id"] == chat.chat_id
    action = body["data"]["action"]
    assert action["params"]["command"] == "npm install -g ciao"
    assert len(action["id"]) == 32
    # The state the manager holds is the state the caller was told about.
    assert manager.get_chat(chat.chat_id).actions[0].id == action["id"]


def test_an_agent_cannot_raise_the_retired_mcp_auth_kind(tmp_path: Path) -> None:
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    token = _offer_token(service, chat, project)
    with _client(service) as client:
        response = _post(
            client,
            token,
            "chat_needs_action",
            {"kind": "mcp_auth", "params": {"server": "linear", "provider": "claude"}},
        )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_action_kind"
    assert manager.get_chat(chat.chat_id).actions == []


def test_a_needs_action_cannot_target_another_chat(tmp_path: Path) -> None:
    """A sibling chat id in the arguments changes nothing.

    The schema has no chat argument, so an extra one is ignored and the offer
    lands on the calling chat — the only chat the caller may offer to.
    """
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    sibling = manager.create_chat(project.project_id, title="Sibling")
    token = _offer_token(service, chat, project)
    with _client(service) as client:
        response = _post(
            client,
            token,
            "chat_needs_action",
            {
                "kind": "command",
                "params": {"command": "ls -la"},
                "chat_id": sibling.chat_id,
                "path": "/etc/passwd",
            },
        )
    assert response.status_code == 200
    assert response.json()["data"]["chat_id"] == chat.chat_id
    assert manager.get_chat(sibling.chat_id).actions == []


def test_a_needs_action_refuses_an_archived_chat(tmp_path: Path) -> None:
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    manager.get_chat(chat.chat_id).archived = True
    token = _offer_token(service, chat, project)
    with _client(service) as client:
        response = _post(client, token, "chat_needs_action", {"kind": "command", "params": {"command": "ls -la"}})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "chat_archived"


def test_a_needs_action_refuses_an_unattended_turn(tmp_path: Path) -> None:
    """A schedule must not put a command in front of a user who is not there."""
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    chat.user_turn_count = 1
    chat.user_turn_unattended = {"0": True}
    token = _offer_token(service, chat, project)
    with _client(service) as client:
        response = _post(client, token, "chat_needs_action", {"kind": "command", "params": {"command": "ls -la"}})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "unattended_forbidden"
    assert manager.get_chat(chat.chat_id).actions == []


@pytest.mark.parametrize("origin", ["webhook", "task_delegation", "cli_task_wake", "restart_resume"])
def test_a_needs_action_refuses_a_turn_the_person_did_not_type(
    tmp_path: Path, origin: str
) -> None:
    """A webhook payload must not put a command card in front of the user (#2076)."""
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    chat.user_turn_count = 1
    chat.user_turn_origin = {"0": origin}
    token = _offer_token(service, chat, project)
    with _client(service) as client:
        response = _post(client, token, "chat_needs_action", {"kind": "command", "params": {"command": "ls -la"}})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "unattended_forbidden"
    assert manager.get_chat(chat.chat_id).actions == []


def test_a_needs_action_refuses_a_chat_in_another_workspace(tmp_path: Path) -> None:
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager, workspace="work")
    token = _offer_token(service, chat, project, workspace="personal")
    with _client(service) as client:
        response = _post(client, token, "chat_needs_action", {"kind": "command", "params": {"command": "ls -la"}})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "chat_not_found"


def test_a_needs_action_resolves_only_an_exact_chat_id(tmp_path: Path) -> None:
    """A title is a name the caller chose; an offer is not aimed by name.

    The principal's chat id is resolved exactly. `_chat_scope` would fall back
    to an unambiguous title, which is right for `chat get` and wrong here: the
    offer belongs to the chat that asked, so a principal whose id is a title
    finds no chat.
    """
    from ciao.control_plane import ControlPlaneError

    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    title = manager.get_chat(chat.chat_id).title
    principal = SimpleNamespace(
        token_id="t",
        chat_id=title,
        project_id=project.project_id,
        workspace="personal",
        provider="claude",
    )
    with pytest.raises(ControlPlaneError) as excinfo:
        service.control_plane.chat_needs_action(principal, "command", {"command": "ls -la"})
    assert excinfo.value.code == "chat_not_found"


def test_a_needs_action_needs_a_calling_chat(tmp_path: Path) -> None:
    from ciao.control_plane import ControlPlaneError

    service, manager, _config = _offer_service(tmp_path)
    principal = SimpleNamespace(
        token_id="t", chat_id="", project_id="", workspace="personal", provider="claude"
    )
    with pytest.raises(ControlPlaneError) as excinfo:
        service.control_plane.chat_needs_action(principal, "command", {"command": "ls -la"})
    assert excinfo.value.code == "chat_required"


def test_a_needs_action_is_allowed_in_plan_mode(tmp_path: Path) -> None:
    """Guidance is not mutation: a plan-mode chat may still suggest a command.

    The operation is a read, so the plan-mode gate does not fire — the same
    classification `file surface` has, and the same reason: the user reviews
    the text and runs it themselves.
    """
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    manager.get_chat(chat.chat_id).mode = "plan"
    token = _offer_token(service, chat, project)
    with _client(service) as client:
        response = _post(client, token, "chat_needs_action", {"kind": "command", "params": {"command": "ls -la"}})
    assert response.status_code == 200
    assert response.json()["data"]["action"]["params"]["command"] == "ls -la"


def test_an_invalid_command_is_refused_without_echoing_it(tmp_path: Path) -> None:
    """A refused command is not quoted back: it can carry a credential."""
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    token = _offer_token(service, chat, project)
    sentinel = "s3cr3t-token-value"
    with _client(service) as client:
        response = _post(
            client,
            token,
            "chat_needs_action",
            {"kind": "command", "params": {"command": f"curl -H 'Authorization: {sentinel}'\x00"}},
        )
    assert response.status_code == 422
    body = response.json()
    assert body["error"]["code"] == "invalid_action"
    assert sentinel not in json.dumps(body)
    assert manager.get_chat(chat.chat_id).actions == []
    # The telemetry names the operation and the reason, not the text.
    records = _telemetry(service)
    assert records[-1]["tool"] == "chat_needs_action"
    assert records[-1]["error_code"] == "invalid_action"
    assert sentinel not in json.dumps(records)


def test_a_successful_needs_action_leaves_no_command_in_the_telemetry(
    tmp_path: Path,
) -> None:
    """The command is absent from the telemetry on the *success* path too.

    The failure row is the easy one: a refused command never became state.
    This one is the real case — the offer was accepted, the chat carries the
    text, and the row the service wrote at the dispatcher boundary still must
    not quote it. A command can carry a credential, and
    `mcp_tool_calls.jsonl` is a file that gets copied into backups.

    The row is read from the file the service actually writes, after a real
    dispatch through the managed MCP dispatcher.
    """
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    token = _offer_token(service, chat, project)
    sentinel = "npm install -g ciao-SENTINEL-4f2a9c"
    with _client(service) as client:
        response = _post(client, token, "chat_needs_action", {"kind": "command", "params": {"command": sentinel}})
    assert response.status_code == 200
    # The user does get the text: the offer is the point.
    assert response.json()["data"]["action"]["params"]["command"] == sentinel

    path = Path(service._telemetry_path)
    assert path.name == "mcp_tool_calls.jsonl"
    text = path.read_text(encoding="utf-8")
    assert sentinel not in text
    records = [json.loads(line) for line in text.splitlines() if line.strip()]
    row = records[-1]
    assert row["tool"] == "chat_needs_action"
    assert row["status"] == "ok"
    assert row["chat_id"] == chat.chat_id
    assert row["surface"] == "mcp"
    # The row names the operation, the chat and the outcome — never the
    # argument, under any key.
    assert not [key for key in row if "command" in key.lower()]
    assert not [key for key in row if "result" in key.lower()]
    assert not [
        key
        for key in row
        if key in {"arguments", "args", "value", "input", "payload", "text", "offer"}
    ]


def test_a_wrong_type_command_never_echoes_the_value(tmp_path: Path) -> None:
    """A schema constraint would put the rejected text in pydantic's error.

    The argument is a plain string, so the only validation that ever sees the
    value is the engine's — and the answer it gives is static.
    """
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    token = _offer_token(service, chat, project)
    with _client(service) as client:
        response = _post(client, token, "chat_needs_action", {"kind": "command", "params": {"command": 12345}})
    assert response.status_code == 422
    body = response.json()
    assert body["error"]["code"] == "invalid_action"
    assert "12345" not in json.dumps(body)
    assert manager.get_chat(chat.chat_id).actions == []


def test_the_same_command_offered_twice_keeps_the_offer_id(tmp_path: Path) -> None:
    """Re-offering the same text is not a change: the id stays and no event
    is published, so a dismissal the user is holding stays valid."""
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    token = _offer_token(service, chat, project)
    published: list[dict] = []
    hub = manager._events
    original = hub.publish
    hub.publish = published.append  # type: ignore[method-assign]
    try:
        with _client(service) as client:
            first = _post(client, token, "chat_needs_action", {"kind": "command", "params": {"command": "ls -la"}})
            second = _post(client, token, "chat_needs_action", {"kind": "command", "params": {"command": "ls -la"}})
    finally:
        hub.publish = original  # type: ignore[method-assign]
    assert first.json()["data"]["action"]["id"] == second.json()["data"]["action"]["id"]
    offers = [event for event in published if event["type"] == "chat_actions_changed"]
    assert len(offers) == 1


def test_a_needs_action_never_touches_the_host_terminal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Nothing is launched, unlocked, typed or read back.

    The offer is a suggestion the user runs themselves. The terminal surface
    — the host launcher, the session manager, the grant store — must not be
    reachable from it at all.

    The managed surface is not the only way to run a command, though. A
    stray ``subprocess.run(command, shell=True)``, an ``os.system`` or an
    ``asyncio.create_subprocess_shell`` would execute the suggestion and
    leave no trace in the managed modules at all. So the process entry
    points are trapped as well, and the suggested command is one that
    *would* leave a marker file behind if it ever ran. Nothing is executed
    and no shell has to be installed: the traps refuse before anything is
    spawned, and the marker is the independent check that nothing slipped
    past them.
    """
    import ciao.host_terminal as host_terminal
    import ciao.terminal_auth as terminal_auth
    import ciao.terminal_sessions as terminal_sessions

    reached: list[str] = []

    def _refuse(name: str):
        def _inner(*_args, **_kwargs):
            reached.append(name)
            raise AssertionError(f"{name} was reached from a needs-action command")

        return _inner

    monkeypatch.setattr(host_terminal, "launch", _refuse("host_terminal.launch"))
    monkeypatch.setattr(
        terminal_sessions.TerminalSessionManager, "create", _refuse("session.create")
    )
    monkeypatch.setattr(
        terminal_sessions.TerminalSessionManager,
        "write_input",
        _refuse("session.write_input"),
    )
    monkeypatch.setattr(
        terminal_auth.TerminalGrantStore, "issue", _refuse("grant.issue")
    )
    # The unmanaged ways to run a string.
    monkeypatch.setattr(subprocess, "run", _refuse("subprocess.run"))
    monkeypatch.setattr(subprocess, "Popen", _refuse("subprocess.Popen"))
    monkeypatch.setattr(subprocess, "call", _refuse("subprocess.call"))
    monkeypatch.setattr(subprocess, "check_call", _refuse("subprocess.check_call"))
    monkeypatch.setattr(subprocess, "check_output", _refuse("subprocess.check_output"))
    monkeypatch.setattr(subprocess, "getoutput", _refuse("subprocess.getoutput"))
    monkeypatch.setattr(os, "system", _refuse("os.system"))
    monkeypatch.setattr(os, "popen", _refuse("os.popen"))
    monkeypatch.setattr(
        asyncio, "create_subprocess_shell", _refuse("asyncio.create_subprocess_shell")
    )
    monkeypatch.setattr(
        asyncio, "create_subprocess_exec", _refuse("asyncio.create_subprocess_exec")
    )

    marker = tmp_path / "executed.marker"
    command = _marker_command(marker)
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    token = _offer_token(service, chat, project)
    with _client(service) as client:
        response = _post(client, token, "chat_needs_action", {"kind": "command", "params": {"command": command}})
    assert not reached, f"a needs-action command reached {reached}"
    assert response.status_code == 200
    # The suggestion was stored for the user to read — and never run.
    assert response.json()["data"]["action"]["params"]["command"] == command
    assert not marker.exists()


def test_a_kind_the_agent_may_not_raise_is_refused(tmp_path: Path) -> None:
    """`limit` is the engine's own kind: the agent is refused before any state changes."""
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    token = _offer_token(service, chat, project)
    with _client(service) as client:
        response = _post(client, token, "chat_needs_action", {"kind": "limit", "params": {}})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_action_kind"
    assert manager.get_chat(chat.chat_id).actions == []


def test_an_unsupported_kind_is_a_static_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A kind with no registered validator is refused with its static reason and stores nothing."""
    from ciao import chat_actions

    monkeypatch.delitem(chat_actions._VALIDATORS, "command")
    service, manager, _config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    token = _offer_token(service, chat, project)
    with _client(service) as client:
        response = _post(client, token, "chat_needs_action", {"kind": "command", "params": {"command": "ls -la"}})
    assert response.status_code == 422
    body = response.json()
    assert body["error"]["code"] == "invalid_action"
    # Managed MCP sanitizes the message; the static reason stays engine-side.
    assert body["error"]["message"] == "Ciaobot could not complete the operation."
    assert manager.get_chat(chat.chat_id).actions == []
