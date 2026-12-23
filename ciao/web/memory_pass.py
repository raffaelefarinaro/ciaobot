"""Guards for the retired end-of-conversation memory pass.

The former pass was an attended ``bypass`` chat in a per-workspace system
project called ``Memory``. New source events go to the managed Queue; the pass
coordinator, its queue and its prompts are gone. Saved pass chats and their
Memory projects still load from older registries, stay read-only (a user turn
on one is refused) and stay silent on every notification surface.

The pass predicate falls back on the project kind — a chat in a Memory project
is silenced whatever its helper says, because a helper that failed to normalize
no longer identifies its pass — so an ordinary chat must never land in that
project, or it would lose its notifications without being one. The engine
therefore refuses an ordinary chat there and refuses a move into it
(:class:`MemoryProjectRefused`), and places a fork or a continuation of a pass
in the workspace's General project instead.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from ciao.web import chat_service

if TYPE_CHECKING:  # pragma: no cover - typing only
    from ciao.web.project_chats import ChatInfo, ProjectInfo

MEMORY_PROJECT_NAME = "Memory"
MEMORY_PROJECT_KIND = "memory"
MEMORY_PASS_KIND = "memory_pass"


class MemoryProjectRefused(ValueError):
    """Raised when a caller asks the Memory project to hold an ordinary chat.

    The Memory project is app-owned: it holds the engine's own passes and
    nothing else. The pass predicate falls back on the project kind — a chat
    in that project is silenced whatever its helper says — so an ordinary chat
    must never land there, or it would lose its notifications without being a
    pass. A dedicated type lets every surface that has to refuse this say so
    without reading the message.
    """


def is_memory_pass_chat(chat: ChatInfo, project: ProjectInfo | None) -> bool:
    """True when *chat* is a memory pass, or lives in a Memory project.

    Both halves are the recursion guard and both are needed: the helper kind
    identifies a pass this process created, and the project kind catches one
    whose helper failed closed (a hand-edited registry, an older client) so it
    can never trigger a pass of its own.
    """
    if project is not None and project.kind == MEMORY_PROJECT_KIND:
        return True
    return (
        chat_service._normalize_chat_helper(chat.helper).get("kind")
        == MEMORY_PASS_KIND
    )


def private_memory_chat(chat: ChatInfo, project: ProjectInfo | None) -> bool:
    """Only the engine's read-only sampler may inspect linked folders during Care."""
    from ciao.schedules import is_care_schedule_id

    return is_memory_pass_chat(chat, project) or chat.queue_care or is_care_schedule_id(chat.schedule_id)


def is_memory_pass_project(project: ProjectInfo | None) -> bool:
    """True for the app-owned Memory project, which holds the engine's passes.

    The one place a project is judged by its kind rather than by its name: a
    user project may legitimately be called "Memory", and only the kind is the
    discriminator.
    """
    return project is not None and project.kind == MEMORY_PROJECT_KIND
