"""Postprocessing captures freshly selected evidence and keeps search indexing."""

import asyncio
import threading
from pathlib import Path

import pytest

from ciao.memory_queue_intake import registered_queue
from ciao.web.project_chats import ArchiveOutcome
from tests.test_workspace_archive import _app


@pytest.mark.asyncio
@pytest.mark.parametrize("source", ["human", "empty", "care", "memory"])
async def test_postprocess_captures_only_eligible_evidence_off_loop(tmp_path: Path, monkeypatch, source: str):
    _, config, manager, _ = _app(tmp_path)
    config.persist_workspace_registry()
    project = manager.create_project("Fixture project", workspace="work")
    chat = manager.create_chat(project.project_id, title="Fixture archive")
    chat.archived = True
    if source == "care":
        chat.schedule_id = "system-memory-curation@work"
    if source == "memory":
        project.kind = "memory"
    # Postprocessing takes evidence from the archive outcome. It must not
    # reopen the transcript to guess whether a turn is eligible.
    path = tmp_path / "archive.md"
    outcome = ArchiveOutcome(path, 0 if source == "empty" else 1, queue_evidence="Human evidence.")
    loop_thread = threading.get_ident()
    order: list[str] = []

    from ciao import memory_queue_intake
    real_capture = memory_queue_intake.capture_chat_archive

    def capture(*args, **kwargs):
        assert threading.get_ident() != loop_thread
        order.append("capture")
        return real_capture(*args, **kwargs)

    async def index(chat_id, archived, operation):
        assert chat_id == chat.chat_id and archived is outcome
        order.append("index")

    monkeypatch.setattr(memory_queue_intake, "capture_chat_archive", capture)
    monkeypatch.setattr(manager, "_index_archive_file_off_loop", index)
    await manager.run_archive_postprocess(chat.chat_id, outcome, chat, project)
    await asyncio.sleep(0)

    workspace = config.workspace("work")
    assert workspace is not None
    with registered_queue(config, workspace) as queue:
        rows, _ = queue.review_page()
    assert [row.evidence for row in rows] == (["Human evidence."] if source == "human" else [])
    assert order == (["capture", "index"] if source == "human" else ["index"])
    assert chat.archive_path == "archive.md"


def test_legacy_postprocess_can_still_publish_its_record(tmp_path: Path, monkeypatch):
    _, _, manager, _ = _app(tmp_path)
    project = manager.create_project("Fixture project", workspace="work")
    chat = manager.create_chat(project.project_id, title="Fixture archive")
    chat.postprocess = {"steps": {"memory_pass": {"status": "ok", "extra": {"chat_id": "legacy"}}}}
    published = []
    monkeypatch.setattr(manager.events, "publish", published.append)

    manager._publish_postprocess(chat)

    assert published == [{
        "type": "chat_postprocess", "chat_id": chat.chat_id,
        "project_id": project.project_id, "postprocess": chat.postprocess,
    }]
