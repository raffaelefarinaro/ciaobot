"""Approval archives a fresh task chat through normal intake; older archives stay closed."""

from pathlib import Path
from types import SimpleNamespace

import pytest

from ciao.control_plane import CiaoControlPlane
from ciao.memory_queue_intake import registered_queue
from ciao.models import AgentRequest, ChatContext
from ciao.task_attempts import task_delegation_helper
from ciao.web.project_chats import ChatInfo
from tests.test_workspace_archive import _app
from tests.legacy_memory import legacy_memory_project


@pytest.mark.asyncio
@pytest.mark.parametrize("already_archived", [False, True])
async def test_approved_task_chat_only_admits_a_new_archive(tmp_path: Path, monkeypatch, already_archived: bool):
    _, config, manager, _ = _app(tmp_path)
    config.persist_workspace_registry()
    manager._transcripts.set_archive_root_resolver(manager.chat_archive_root)
    project = manager.create_project("Fixture project", workspace="work")
    helper = task_delegation_helper(task_id="a" * 32, task_revision="b" * 64, attempt_id="c" * 32)
    chat = manager.create_chat(project.project_id, title="Fixture task chat", helper=helper)
    manager._transcripts.record_turn(
        AgentRequest(prompt="Check the release gate.", model=chat.model, mode=chat.mode),
        ctx=ChatContext.for_web(chat.chat_id), response_text="Done.", effective_model=chat.model,
        session_id=None, usage={}, quota={}, input_kind="text",
    )
    if already_archived:
        assert await manager.archive_chat(chat.chat_id) is not None

    plane = CiaoControlPlane(config, project_chat_manager=manager, schedule_manager=None)
    plane._archive_approved_task_chat(SimpleNamespace(
        task_id=helper["task_id"], attempt_id=helper["attempt_id"], chat_id=chat.chat_id,
    ))
    for work in tuple(plane._watchers):
        await work
    assert chat.archived
    workspace = config.workspace("work")
    assert workspace is not None
    with registered_queue(config, workspace) as queue:
        rows, _ = queue.review_page()
    assert [row.evidence for row in rows] == ([] if already_archived else ["Check the release gate."])


@pytest.mark.asyncio
async def test_a_saved_legacy_memory_pass_cannot_accept_a_turn(tmp_path: Path) -> None:
    _, _, manager, _ = _app(tmp_path)
    project = legacy_memory_project(manager, "work")
    chat = ChatInfo(
        chat_id="chat-retired", project_id=project.project_id, title="Old pass",
        helper={"kind": "memory_pass", "state": "queued", "source_chat_id": "chat-source",
                "archive_path": "old.md", "archive_policy": "when_clean"},
    )
    manager._chats[chat.chat_id] = chat
    original = dict(chat.helper)
    with pytest.raises(ValueError, match="retired memory session is read-only"):
        manager.start_stream(chat.chat_id, "Continue")
    assert chat.helper == original
