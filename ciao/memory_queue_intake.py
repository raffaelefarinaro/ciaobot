"""Admit newly committed workspace events to the managed Queue."""

from __future__ import annotations

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.insights import resolve_insights_model
from ciao.memory_queue_capture import CaptureStore, ModelRoute, SourceKind, SourceRef
from ciao.workspaces import WorkspaceRegistryConflict, acquire_workspace_registry, ensure_registry_current

logger = logging.getLogger(__name__)


@contextmanager
def registered_queue(config: CiaoConfig, workspace: WorkspaceConfig) -> Iterator[CaptureStore]:
    """Keep registry ownership ahead of the partition lock on reads and writes."""
    with acquire_workspace_registry(config) as owner:
        ensure_registry_current(config)
        current = config.workspace(workspace.name)
        if (
            owner.current is None or current is None or not current._lifetime_persisted
            or current.lifetime_id != workspace.lifetime_id
        ):
            raise WorkspaceRegistryConflict("Memory Queue workspace registration changed.")
        yield CaptureStore(Path(owner.key), current)


def capture_event(
    config: CiaoConfig, workspace: WorkspaceConfig | None, kind: SourceKind, source_id: str, event_id: str,
    text: str, *, private: bool = False, chat_id: str | None = None,
    provider: str = "", source_model: str = "",
) -> None:
    if workspace is None or not workspace._lifetime_persisted:
        return
    try:
        provider = provider or config.default_provider_for_workspace(workspace.name)
        with registered_queue(config, workspace) as store:
            store.capture(
                SourceRef(workspace_lifetime_id=workspace.lifetime_id, kind=kind,
                          source_id=source_id, event_id=event_id, chat_id=chat_id),
                ModelRoute(provider=provider, model=resolve_insights_model(
                    config, workspace.name, provider, source_model=source_model,
                )),
                text, private=private,
            )
    except (OSError, ValueError, WorkspaceRegistryConflict) as exc:
        # The source write already committed; no exception can roll it back.
        logger.warning("Could not capture managed Queue %s (%s)", kind, type(exc).__name__)


def capture_chat_archive(
    config: CiaoConfig, workspace: WorkspaceConfig | None, chat_id: str, evidence: str,
    *, provider: str, model: str,
) -> None:
    if evidence:
        capture_event(config, workspace, "chat_archive", chat_id, chat_id, evidence,
                      chat_id=chat_id, provider=provider, source_model=model)


def revoke_chat_capture(config: CiaoConfig, workspace: WorkspaceConfig, chat_id: str) -> None:
    """Fence archive delivery and worker retries before explicit deletion commits."""
    with registered_queue(config, workspace) as store:
        store.revoke_capture(SourceRef(
            workspace_lifetime_id=workspace.lifetime_id, kind="chat_archive",
            source_id=chat_id, event_id=chat_id, chat_id=chat_id,
        ))
