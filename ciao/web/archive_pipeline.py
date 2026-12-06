"""Archive post-processing.

``ProjectChatManager`` keeps the chat/project registry, archive write API, and
coordination of provider/chat lifecycle. ``ArchivePipeline`` owns what happens
after an archive is written: capturing human evidence for the Memory Queue
and indexing the archive for search. The manager-facing methods remain thin
delegating seams, and calls back into patched manager methods go through the
explicit host protocol below.
"""

from __future__ import annotations

import asyncio
import logging
import shutil
from collections.abc import Callable, Coroutine
from pathlib import Path
from typing import TYPE_CHECKING, Protocol

from ciao.config import CiaoConfig
from ciao.schedules import is_system_schedule_id
from ciao.web.chat_broker import EventsHub

if TYPE_CHECKING:  # pragma: no cover - typing only
    from ciao.web.project_chats import ArchiveOutcome, ChatInfo, ProjectInfo

logger = logging.getLogger(__name__)


class ArchivePipelineHost(Protocol):
    """The complete typed manager surface used by ``ArchivePipeline``."""

    _config: CiaoConfig
    _chats: dict[str, ChatInfo]
    _projects: dict[str, ProjectInfo]

    @property
    def events(self) -> EventsHub: ...

    def _spawn_detached(
        self, coro: Coroutine[object, object, object], name: str
    ) -> asyncio.Task[object]: ...

    def _make_archive_index_operation(
        self, outcome: ArchiveOutcome
    ) -> Callable[[], None]: ...

    def _index_archive_file_off_loop(
        self, chat_id: str, outcome: ArchiveOutcome, operation: Callable[[], None]
    ) -> Coroutine[object, object, None]: ...


class ArchivePipeline:
    """Capture Queue evidence and index newly archived chats."""

    def __init__(self, host: ArchivePipelineHost) -> None:
        self._host = host

    def _publish_postprocess(self, chat: ChatInfo) -> None:
        self._host.events.publish({
            "type": "chat_postprocess",
            "chat_id": chat.chat_id,
            "project_id": chat.project_id,
            "postprocess": dict(chat.postprocess or {}),
        })

    def _delete_archived_transcript(self, chat_id: str) -> None:
        """Remove a deleted chat's archived transcript directory.

        Without this, an explicit delete does not stick. `_discover_archived_chats`
        treats ``<logs_root>/Chats`` as the source of truth and re-imports any
        directory that is not in the registry, so the very next `list_projects()`
        poll brought the chat back with the same ``chat_id`` and
        ``archive_path``.

        Scoped to this chat's own directory under each chats root
        (``config.chats_roots()``): that tree is Ciaobot-generated, one directory
        per chat, and the user asked for this chat to be deleted. Everything else
        in the vault is left alone.
        """
        for chats_root in self._host._config.chats_roots():
            chat_dir = chats_root / chat_id
            # A symlinked folder names another directory, which may be a sibling
            # chat's archive. Refuse it rather than follow it.
            if chat_dir.is_symlink():
                continue
            # Defend the path: `chat_id` reaching a filesystem join must not escape
            # the archive root, whatever it contains.
            try:
                resolved = chat_dir.resolve()
                if resolved.parent != chats_root.resolve():
                    continue
            except OSError:
                continue
            if not resolved.is_dir():
                continue
            try:
                shutil.rmtree(resolved)
            except OSError:
                logger.warning(
                    "Could not delete archived transcript for %s", chat_id, exc_info=True
                )

    def _insights_model_for(self, chat: ChatInfo, workspace: str) -> str:
        from ciao.insights import resolve_insights_model

        return resolve_insights_model(
            self._host._config, workspace or None, chat.provider or "claude",
            source_model=chat.model,
        )

    async def run_archive_postprocess(
        self,
        chat_id: str,
        outcome: ArchiveOutcome,
        chat_meta: ChatInfo | None,
        project_meta: ProjectInfo | None,
    ) -> None:
        config = self._host._config
        from ciao.web import memory_pass

        chat = self._host._chats.get(chat_id)
        if chat is not None:
            # The archive path may not be on the chat yet (this runs right after
            # `archive_chat` set it, but a caller can pass the outcome directly).
            if not chat.archive_path and outcome.path is not None:
                try:
                    chat.archive_path = outcome.path.relative_to(
                        config.workspace_root
                    ).as_posix()
                except ValueError:
                    chat.archive_path = str(outcome.path)
            workspace = project_meta.workspace if project_meta else ""
            queue_workspace = config.workspace(workspace)
            if (
                queue_workspace is not None and queue_workspace._lifetime_persisted
                and chat.archived and outcome.turn_count > 0
                and not memory_pass.is_memory_pass_chat(chat, project_meta)
                and not is_system_schedule_id(chat.schedule_id)
            ):
                from ciao.memory_queue_intake import capture_chat_archive

                await asyncio.to_thread(
                    capture_chat_archive, config, queue_workspace, chat_id, outcome.queue_evidence,
                    provider=chat.provider, model=chat.model,
                )

        # Index the newly archived file in the FTS5 database. The control
        # plane now runs its own index passes in bounded workers, so this
        # formerly loop-serialized writer can overlap them. Run it through the
        # same off-loop executor and the same per-database `keyed_lock`, or a
        # concurrent scan holds SQLite's write lock past the connection timeout
        # and this write is skipped with "database is locked".
        operation = self._host._make_archive_index_operation(outcome)
        self._host._spawn_detached(
            self._host._index_archive_file_off_loop(chat_id, outcome, operation),
            name=f"archive-index-{chat_id}",
        )

    def _make_archive_index_operation(
        self, outcome: ArchiveOutcome
    ) -> Callable[[], None]:
        """A closure that indexes one archived file under the shared write lock."""
        config = self._host._config

        def _operation() -> None:
            import sqlite3

            from ciao.async_reads import keyed_lock
            from ciao.fts_search import get_db_path, index_file, init_db

            # Install-owned: the same database the MCP tools, the CLI and
            # startup indexing resolve, so an archived chat cannot land in the
            # legacy global `~/.ciao` index that a second install then clears.
            db_path = get_db_path(Path(config.state_path).parent)
            conn = sqlite3.connect(db_path)
            try:
                with keyed_lock(f"fts-index:{db_path}"):
                    init_db(conn)
                    index_file(
                        conn,
                        config.vault_root,
                        outcome.path,
                        path_base=Path(config.workspace_root),
                    )
            finally:
                conn.close()

        return _operation

    async def _index_archive_file_off_loop(
        self, chat_id: str, outcome: ArchiveOutcome, operation: Callable[[], None]
    ) -> None:
        """Run the archive index write in a bounded worker, logging failures."""
        from ciao.async_reads import run_read

        try:
            await run_read(f"archive-index:{outcome.path}", operation)
        except Exception:  # noqa: BLE001 — archiving already succeeded
            logger.exception(
                "FTS search: failed to index archived file %s for chat %s",
                outcome.path,
                chat_id,
            )
