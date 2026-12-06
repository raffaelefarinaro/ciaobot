"""Test helper: a saved legacy Memory project, as an older registry holds one.

The memory-pass coordinator that created these projects is gone, but saved
registries still carry them, so the guards that keep them inert need one to
test against. The id is derived from a vault folder that is never written to
disk, the way the coordinator derived it, so a rebuild cannot claim it.
"""

from __future__ import annotations

from ciao.web import chat_service
from ciao.web.memory_pass import MEMORY_PROJECT_KIND, MEMORY_PROJECT_NAME
from ciao.web.project_chats import ProjectChatManager, ProjectInfo

_MEMORY_VAULT_FOLDER = "__memory__"


def legacy_memory_project(manager: ProjectChatManager, workspace: str) -> ProjectInfo:
    """Return *workspace*'s saved Memory project, registering it once."""
    existing = next(
        (
            p
            for p in manager._projects.values()
            if p.kind == MEMORY_PROJECT_KIND and p.workspace == workspace
        ),
        None,
    )
    if existing is not None:
        return existing
    pid = manager._unused_vault_project_id(workspace, _MEMORY_VAULT_FOLDER)
    project = ProjectInfo(
        project_id=pid,
        name=MEMORY_PROJECT_NAME,
        workspace=workspace,
        created_at=chat_service._now_iso(),
        order=len(manager._projects),
        kind=MEMORY_PROJECT_KIND,
    )
    manager._projects[pid] = project
    manager._save()
    return project
