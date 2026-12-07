"""Saved legacy memory passes stay loadable, read-only and silent.

The end-of-conversation memory pass ran as an attended chat in a per-workspace
Memory project. Its coordinator is gone and new source events go to the
managed Queue, but older registries still hold pass chats and Memory projects.
These tests pin what keeps them inert: they load, refuse a user turn, never
notify, never recurse on archive, and the Memory project never holds an
ordinary chat.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from ciao.config import CiaoConfig
from ciao.sessions import StateStore
from ciao.transcripts import TranscriptStore
from ciao.web import chat_service, memory_pass
from ciao.web.project_chats import (
    ArchiveOutcome,
    ChatInfo,
    ProjectChatManager,
)

from tests.conftest import attach_stub_mcp
from tests.legacy_memory import legacy_memory_project


# ── Fixtures ──────────────────────────────────────────────────────────────


def _make_manager(tmp_path: Path) -> ProjectChatManager:
    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    config = CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=tmp_path,
        state_path=runtime / "state.json",
        media_root=runtime / "media",
    )
    manager = ProjectChatManager(
        config,
        state_store=StateStore(config.state_path, tmp_path, config.media_root),
        transcript_store=TranscriptStore(runtime, tmp_path / "transcripts"),
        path=runtime / "web_projects.json",
    )
    return attach_stub_mcp(manager)


def _persisted(tmp_path: Path) -> dict:
    return json.loads(
        (tmp_path / ".runtime" / "web_projects.json").read_text(encoding="utf-8")
    )


def _archive_file(tmp_path: Path) -> Path:
    archive = tmp_path / "logs" / "Chats" / "abc" / "transcript.md"
    archive.parent.mkdir(parents=True, exist_ok=True)
    archive.write_text("# Pricing rework\n", encoding="utf-8")
    return archive



def _source(
    manager: ProjectChatManager, title: str = "Pricing rework", workspace: str = "work"
) -> ChatInfo:
    """An archived chat in its own project, as archiving leaves it."""
    project = manager.create_project(f"Src {title}", workspace=workspace)
    chat = manager.create_chat(project.project_id, title=title)
    chat.archived = True
    chat.archive_path = "logs/Chats/abc/transcript.md"
    manager._save()
    return chat



# ── Saved helpers ─────────────────────────────────────────────────────────


def test_helper_normalize_memory_pass() -> None:
    valid = {
        "kind": "memory_pass",
        "source_chat_id": "chat-1",
        "archive_path": "logs/Chats/abc/transcript.md",
        "doc_path": "memory-vault/work/projects/active/shipped/README.md",
        "source_title": "Pricing rework",
        "source_project": "Shipped",
        "state": "running",
        "archive_policy": "when_clean",
    }
    assert chat_service._normalize_chat_helper(valid) == valid

    # Fail closed: an unknown state, a missing source and a wrong policy each
    # erase the helper, because a half-valid one makes a pass unrecognisable.
    assert chat_service._normalize_chat_helper({**valid, "state": "paused"}) == {}
    assert chat_service._normalize_chat_helper({**valid, "source_chat_id": ""}) == {}
    assert (
        chat_service._normalize_chat_helper({**valid, "source_chat_id": "c" * 129})
        == {}
    )
    assert (
        chat_service._normalize_chat_helper({**valid, "archive_policy": "manual"})
        == {}
    )
    # State is optional and defaults to the queue's entry state.
    assert (
        chat_service._normalize_chat_helper(
            {k: v for k, v in valid.items() if k != "state"}
        )["state"]
        == "queued"
    )

    # A kind the engine no longer knows (the retired proposal helper) is dropped.
    assert chat_service._normalize_chat_helper({"kind": "proposal", "proposal_ids": ["p"]}) == {}
    assert chat_service._normalize_chat_helper({**valid, "kind": "nope"}) == {}


def test_a_stored_update_task_helper_is_ignored() -> None:
    """The update-task framework is gone: a chat that still carries its helper
    kind loads as an ordinary chat rather than failing."""
    stored = {
        "kind": "update_task",
        "task_id": "review-legacy-rows",
        "revision": 2,
        "scope": "workspace",
        "prompt_digest": "0123456789abcdef",
    }
    assert chat_service._normalize_chat_helper(stored) == {}


# ── The Memory project ────────────────────────────────────────────────────


def test_a_saved_memory_project_reloads_as_the_system_project(tmp_path: Path) -> None:
    manager = _make_manager(tmp_path)

    first = legacy_memory_project(manager, "work")

    assert first.kind == memory_pass.MEMORY_PROJECT_KIND
    assert first.is_system is True
    # Not `is_auto`: the PWA picks General with that flag, and the Memory
    # project must not be one of the two special cases it knows about.
    assert first.is_auto is False
    # A chat in the Memory project is a pass even when its helper failed
    # closed: the project kind is the recursion guard's fallback. The engine
    # never puts an ordinary chat there — that invariant is what makes the
    # fallback safe — so this is the state a hand-edited registry produces.
    ordinary = manager.create_chat(
        manager.create_project("Shipped", workspace="work").project_id, title="x"
    )
    ordinary.project_id = first.project_id
    assert memory_pass.is_memory_pass_chat(ordinary, first)
    assert not memory_pass.is_memory_pass_chat(ordinary, None)

    reloaded = _make_manager(tmp_path)._projects[first.project_id]
    assert reloaded.kind == memory_pass.MEMORY_PROJECT_KIND
    assert reloaded.name == memory_pass.MEMORY_PROJECT_NAME
    assert reloaded.workspace == "work"
    assert [
        project
        for project in _persisted(tmp_path)["projects"].values()
        if project["kind"]
    ] == [
        {
            "name": memory_pass.MEMORY_PROJECT_NAME,
            "workspace": "work",
            "context": "",
            "created_at": reloaded.created_at,
            "order": reloaded.order,
            "vault_folder": "",
            "vault_folder_only": False,
            "kind": "memory",
        }
    ]


def test_memory_project_is_not_linked_by_vault_discovery_or_deletable(tmp_path: Path) -> None:
    manager = _make_manager(tmp_path)
    memory = legacy_memory_project(manager, "work")

    # A vault entry that happens to be called "Memory" must not bind itself to
    # the system project: the app owns it and it has no canonical doc.
    folder = tmp_path / "memory-vault" / "work" / "projects" / "active" / "memory"
    folder.mkdir(parents=True)
    (folder / "README.md").write_text(
        "---\ntitle: Memory\ndescription: the user's own\n---\n", encoding="utf-8"
    )

    manager.list_projects("work")

    assert manager.get_project(memory.project_id).vault_folder == ""
    assert manager.get_project(memory.project_id).context == ""
    with pytest.raises(ValueError):
        manager.delete_project(memory.project_id)
    assert manager.get_project(memory.project_id) is not None


# ── Archive and turns ─────────────────────────────────────────────────────


async def test_archiving_an_ordinary_chat_starts_no_pass(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manager = _make_manager(tmp_path)
    turns: list[str] = []
    monkeypatch.setattr(manager, "start_stream", lambda chat_id, *a, **k: turns.append(chat_id))
    source = _source(manager)
    project = manager.get_project(source.project_id)
    archive = _archive_file(tmp_path)

    await manager.run_archive_postprocess(
        source.chat_id,
        ArchiveOutcome(archive, 1),
        source,
        project,
    )

    assert turns == []
    assert all(p.kind == "" for p in manager._projects.values())
    assert (
        "memory_pass"
        not in manager.get_chat(source.chat_id).postprocess.get("steps", {})
    )


async def test_archiving_a_saved_pass_does_not_recurse(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manager = _make_manager(tmp_path)
    turns: list[str] = []
    monkeypatch.setattr(manager, "start_stream", lambda chat_id, *a, **k: turns.append(chat_id))
    memory_chat = _pass_chat(manager)
    archive = _archive_file(tmp_path)

    # Archiving the pass itself must not queue a pass of the pass, and must not
    # run the one-shot stages over the pass's own bookkeeping.
    await manager.run_archive_postprocess(
        memory_chat.chat_id,
        ArchiveOutcome(archive, 1),
        memory_chat,
        manager.get_project(memory_chat.project_id),
    )

    memory_project = legacy_memory_project(manager, "work")
    assert turns == []
    assert [
        c.chat_id
        for c in manager._chats.values()
        if c.project_id == memory_project.project_id
    ] == [memory_chat.chat_id]


@pytest.mark.parametrize("state", ["queued", "running", "attention", "done"])
async def test_a_saved_pass_reloads_and_refuses_a_user_turn(tmp_path: Path, state: str) -> None:
    manager = _make_manager(tmp_path)
    pass_chat = manager.create_chat(
        legacy_memory_project(manager, "work").project_id,
        title="Memory pass · Pricing rework",
        helper={**_pass_helper(), "state": state},
    )

    reloaded = _make_manager(tmp_path)
    saved = reloaded.get_chat(pass_chat.chat_id)
    assert saved is not None and saved.helper["state"] == state
    assert memory_pass.is_memory_pass_chat(saved, reloaded.get_project(saved.project_id))
    with pytest.raises(ValueError, match="read-only"):
        reloaded.start_stream(saved.chat_id, "Also remember this")
    assert saved.helper["state"] == state
    assert saved.user_turn_count == 0
    assert reloaded._broker.get(saved.chat_id) is None
    assert reloaded._streaming.drive_task(saved.chat_id) is None


# ── Notifications ─────────────────────────────────────────────────────────


async def test_result_push_suppressed_for_memory_pass_chat(
    tmp_path: Path
) -> None:
    manager = _make_manager(tmp_path)
    sent: list[tuple[str, str, str]] = []
    manager.notify_result_cb = lambda cid, title, snippet, event_id: sent.append((cid, title, snippet))
    source = manager.create_chat(
        manager.create_project("Shipped", workspace="work").project_id,
        title="Pricing rework",
    )
    memory_project = legacy_memory_project(manager, "work")
    memory = manager.create_chat(
        memory_project.project_id,
        title="Memory pass · Pricing rework",
        helper={
            "kind": "memory_pass",
            "source_chat_id": source.chat_id,
            "archive_policy": "when_clean",
        },
    )

    manager._schedule_push(memory.chat_id, "t", "s")
    assert sent == []
    assert memory.chat_id not in manager._pending_push

    manager._schedule_push(source.chat_id, "t", "s")
    assert list(manager._pending_push) == [source.chat_id]
    task = manager._pending_push[source.chat_id]
    task.cancel()


async def test_result_push_suppressed_by_memory_project_fallback(
    tmp_path: Path
) -> None:
    """A hand-edited or older pass helper still stays silent in a Memory project.

    The helper kind is the fast path; the project kind is the recursion guard's
    fallback and must also gate notifications, or an existing pass whose helper
    failed closed would resume notifying the owner.

    The registry is what decides this, not the chat object: the loader
    normalises every stored helper, so a hand-edited one comes back empty and
    the project kind is the only thing left that names the pass.
    """
    manager = _make_manager(tmp_path)
    memory_project = legacy_memory_project(manager, "work")
    pass_chat = manager.create_chat(
        memory_project.project_id,
        title="Memory pass · Pricing rework",
        helper={
            "kind": "memory_pass",
            "source_chat_id": "chat-1",
            "archive_policy": "when_clean",
        },
    )
    # A hand-edited registry: the stored helper no longer normalizes.
    registry = tmp_path / ".runtime" / "web_projects.json"
    stored = json.loads(registry.read_text(encoding="utf-8"))
    stored["chats"][pass_chat.chat_id]["helper"] = {"kind": "legacy-memory-pass"}
    registry.write_text(json.dumps(stored), encoding="utf-8")

    reloaded = _make_manager(tmp_path)
    malformed = reloaded.get_chat(pass_chat.chat_id)
    assert malformed is not None
    # The loader normalised the helper away: nothing identifies the pass but
    # the project it lives in.
    assert malformed.helper == {}
    assert memory_pass.is_memory_pass_chat(
        malformed, reloaded.get_project(malformed.project_id)
    )

    sent: list[tuple[str, str, str]] = []
    reloaded.notify_result_cb = lambda cid, title, snippet, event_id: sent.append((cid, title, snippet))

    reloaded._schedule_push(malformed.chat_id, "t", "s")

    assert sent == []
    assert malformed.chat_id not in reloaded._pending_push


async def test_result_announce_keeps_lifecycle_event_for_memory_pass(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Silence is at the push boundary, not the lifecycle event.

    The PWA and the pass settle still need `chat_result_ready`; only the
    external notification and its delayed task must disappear.
    """
    manager = _make_manager(tmp_path)
    memory_project = legacy_memory_project(manager, "work")
    memory = manager.create_chat(
        memory_project.project_id,
        title="Memory pass · Pricing rework",
        helper={
            "kind": "memory_pass",
            "source_chat_id": "chat-1",
            "archive_policy": "when_clean",
        },
    )
    published: list[dict] = []
    monkeypatch.setattr(manager._events, "publish", published.append)

    manager._announce_result_ready(memory.chat_id, memory.project_id, "t", "s")

    assert [event["type"] for event in published] == ["chat_result_ready"]
    assert published[0]["chat_id"] == memory.chat_id
    assert memory.chat_id not in manager._pending_push


async def test_result_ready_event_marks_only_memory_pass_results(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The Mac notifier needs an explicit marker to stay silent for a pass.

    The payload carries `memory_pass` as a boolean for every result: true only
    for the app-owned pass, false for an ordinary chat and for a chat the
    manager does not know.
    """
    manager = _make_manager(tmp_path)
    shipped = manager.create_project("Shipped", workspace="work")
    ordinary = manager.create_chat(shipped.project_id, title="Pricing rework")
    memory_project = legacy_memory_project(manager, "work")
    memory = manager.create_chat(
        memory_project.project_id,
        title="Memory pass · Pricing rework",
        helper={
            "kind": "memory_pass",
            "source_chat_id": ordinary.chat_id,
            "archive_policy": "when_clean",
        },
    )
    published: list[dict] = []
    monkeypatch.setattr(manager._events, "publish", published.append)

    manager._announce_result_ready(memory.chat_id, memory.project_id, "t", "s")
    manager._announce_result_ready(ordinary.chat_id, ordinary.project_id, "t", "s")
    manager._announce_result_ready("chat-unknown", shipped.project_id, "t", "s")

    assert [(event["chat_id"], event["memory_pass"]) for event in published] == [
        (memory.chat_id, True),
        (ordinary.chat_id, False),
        ("chat-unknown", False),
    ]


async def test_result_push_still_fires_for_ordinary_chat_named_memory(
    tmp_path: Path
) -> None:
    """A user project may be named Memory; only the kind makes a pass."""
    manager = _make_manager(tmp_path)
    sent: list[tuple[str, str, str]] = []
    manager.notify_result_cb = lambda cid, title, snippet, event_id: sent.append((cid, title, snippet))
    project = manager.create_project("Memory", workspace="work")
    chat = manager.create_chat(
        project.project_id,
        title="Memory pass · my own notes",
        helper={},
    )

    manager._schedule_push(chat.chat_id, "Pricing rework", "done")

    assert list(manager._pending_push) == [chat.chat_id]
    task = manager._pending_push[chat.chat_id]
    task.cancel()


# ── The Memory project holds only passes ─────────────────────────────────
# The pass predicate falls back on the project kind: a chat in the Memory
# project is silenced whatever its helper says, because a helper that failed
# to normalize no longer identifies its pass. That fallback is only safe while
# the project holds the engine's own passes and nothing else — these tests are
# the invariant that makes it safe.


def _pass_helper() -> dict[str, Any]:
    return {
        "kind": "memory_pass",
        "source_chat_id": "chat-1",
        "archive_policy": "when_clean",
    }


def test_create_chat_refuses_an_ordinary_chat_in_the_memory_project(
    tmp_path: Path,
) -> None:
    """An ordinary chat must never land in the app-owned Memory project."""
    manager = _make_manager(tmp_path)
    memory_project = legacy_memory_project(manager, "work")

    with pytest.raises(ValueError, match="memory passes only"):
        manager.create_chat(memory_project.project_id, title="Ordinary")

    # A pass helper is what opens a chat there.
    allowed = manager.create_chat(
        memory_project.project_id,
        title="Memory pass · Pricing rework",
        helper=_pass_helper(),
    )
    assert allowed.project_id == memory_project.project_id


def test_update_chat_refuses_to_move_a_chat_into_the_memory_project(
    tmp_path: Path,
) -> None:
    """Moving a chat in would silence it without making it a pass."""
    manager = _make_manager(tmp_path)
    project = manager.create_project("Shipped", workspace="work")
    memory_project = legacy_memory_project(manager, "work")
    chat = manager.create_chat(project.project_id, title="Ordinary")

    with pytest.raises(ValueError, match="Memory project"):
        manager.update_chat(chat.chat_id, project_id=memory_project.project_id)

    assert manager.get_chat(chat.chat_id).project_id == project.project_id


def test_a_fork_of_a_pass_lands_in_the_workspace_general_project(
    tmp_path: Path,
) -> None:
    """A fork is the owner's own conversation, so it must not be a pass."""
    manager = _make_manager(tmp_path)
    general = manager.create_project("General", workspace="work")
    memory_project = legacy_memory_project(manager, "work")
    pass_chat = manager.create_chat(
        memory_project.project_id,
        title="Memory pass · Pricing rework",
        helper=_pass_helper(),
    )

    fork = manager.fork_chat(
        pass_chat.chat_id,
        messages=[
            {"role": "user", "content": "Question"},
            {"role": "assistant", "content": "Answer"},
        ],
        turn_index=0,
    )

    assert fork.project_id == general.project_id
    # An ordinary chat again: it is not a pass, so it notifies.
    assert not memory_pass.is_memory_pass_chat(
        fork, manager.get_project(fork.project_id)
    )


def test_continuing_an_archived_pass_lands_in_the_workspace_general_project(
    tmp_path: Path,
) -> None:
    """A continuation is the owner's own conversation, so it must not be a pass."""
    manager = _make_manager(tmp_path)
    general = manager.create_project("General", workspace="work")
    memory_project = legacy_memory_project(manager, "work")
    pass_chat = manager.create_chat(
        memory_project.project_id,
        title="Memory pass · Pricing rework",
        helper=_pass_helper(),
    )
    transcript = tmp_path / "memory-vault" / "Logs" / "Chats" / "chat-pass.md"
    transcript.parent.mkdir(parents=True, exist_ok=True)
    transcript.write_text(
        "---\n"
        "provider: claude\n"
        "context: Memory pass · Pricing rework\n"
        "active_model: sonnet\n"
        "session_id: sess1\n"
        "---\n\n"
        "## Turn 1\n\n"
        "- Time: 2026-06-10T12:00:00Z\n"
        "### User\n\n"
        "```text\n"
        "What did the pass find?\n"
        "```\n\n"
        "### Assistant\n\n"
        "```text\n"
        "Two observations.\n"
        "```\n",
        encoding="utf-8",
    )
    pass_chat.archived = True
    pass_chat.archive_path = "memory-vault/Logs/Chats/chat-pass.md"

    continued = manager.continue_archived_chat(pass_chat.chat_id)

    assert continued.project_id == general.project_id
    assert not memory_pass.is_memory_pass_chat(
        continued, manager.get_project(continued.project_id)
    )


# ── Guardrails ───────────────────────────────────────────────────────────
# A pass runs under the same denies as an ordinary chat in its workspace.


def _pass_chat(manager: ProjectChatManager) -> ChatInfo:
    """A pass chat in this workspace's Memory project, on the claude provider."""
    project = legacy_memory_project(manager, "work")
    return manager.create_chat(
        project.project_id,
        title="Memory pass · Pricing rework",
        helper={
            "kind": "memory_pass",
            "source_chat_id": "chat-1",
            "archive_policy": "when_clean",
        },
    )


def test_a_memory_pass_request_carries_the_ordinary_chat_denies(tmp_path: Path) -> None:
    manager = _make_manager(tmp_path)
    # A declared server and a shipped gws skill reach an ordinary chat; a pass
    # is not denied them on top.
    (tmp_path / ".mcp.json").write_text(
        json.dumps({"mcpServers": {"n8n": {"command": "n8n"}}}), encoding="utf-8"
    )
    ordinary = _source(manager)
    pass_chat = _pass_chat(manager)

    base = manager.disallowed_tools_for_chat(ordinary)
    assert manager.disallowed_tools_for_chat(pass_chat) == base
    assert "mcp__n8n" not in base
    assert not [tool for tool in base if tool.startswith("Skill(gws-")]
    request = manager.build_agent_request(pass_chat, prompt="p")
    assert request.disallowed_tools == base


# ── A saved task resolution (#1154) ───────────────────────────────────────

def test_a_stored_approved_task_focus_loads_as_an_ordinary_pass() -> None:
    """Nothing queues a focused pass any more; its focus fields are dropped on load."""
    stored = {
        "kind": "memory_pass", "source_chat_id": "chat-1", "state": "done",
        "archive_policy": "when_clean", "focus": "approved_task",
        "task_title": "Ship it", "user_resolution": "Use the gate.",
    }
    helper = chat_service._normalize_chat_helper(stored)
    assert helper["source_chat_id"] == "chat-1"
    assert "focus" not in helper and "user_resolution" not in helper


@pytest.mark.parametrize(
    "helper",
    [
        {"source_kind": "task_completion", "task_path": "Workspace/Tasks/x.md",
         "completion_id": "a" * 32, "resolution": "Use the gate.",
         "resolution_sha256": "0" * 64},
        {"source_kind": "project_closure", "vault_folder": "kite", "outcome": "completed",
         "note": "", "note_sha256": "0" * 64},
    ],
)
def test_a_retired_resolution_or_closure_pass_fails_closed_on_load(helper: dict) -> None:
    """Nothing queues these any more; a persisted one loads as a plain chat."""
    stored = {"kind": "memory_pass", "state": "queued", "archive_policy": "when_clean", **helper}
    assert chat_service._normalize_chat_helper(stored) == {}
