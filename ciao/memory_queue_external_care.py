"""Map protected linked-brain samples to attended, workspace-owned Queue review."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING

from ciao.fts_search import ConnectedRegistration, ConnectedWorkspaceChanged
from ciao.memory_queue_capture import CaptureStore, ExternalCareSource, SourceRef
from ciao.memory_queue_review import ReviewConflict
from ciao.shared_brain import MAX_BRAINS_PER_WORKSPACE

if TYPE_CHECKING:
    from ciao.config import CiaoConfig, SharedBrainLink, WorkspaceConfig
    from ciao.shared_brain_graph import Directory
    from ciao.shared_brain_review import EvidenceNote, RootOpener


def _revision(note: EvidenceNote) -> str:
    value = [note.digest, note.root_identity, note.file_identity, note.file_version]
    return hashlib.sha256(json.dumps(value).encode("ascii")).hexdigest()


def read_external_care(config: CiaoConfig, workspace: WorkspaceConfig, source: SourceRef) -> str:
    """Resolve an exact revision after the caller claims the workspace registry."""
    from ciao.shared_brain_graph import open_registered_brain
    from ciao.shared_brain_review import enabled_links, read_note, rotation_key

    locator = source.external
    if locator is None or source.workspace_lifetime_id != workspace.lifetime_id:
        raise ReviewConflict("The linked source is no longer registered.")
    link = next(
        (link for link in enabled_links(workspace) if rotation_key(workspace.name, link) == locator.link_key),
        None,
    )
    if link is None:
        raise ReviewConflict("The linked source is no longer registered.")
    try:
        registration = ConnectedRegistration.capture(Path(config.state_path).parent)
        with open_registered_brain(config, workspace, registration, link) as directory:
            note = read_note(directory, locator.path)
    except (OSError, ConnectedWorkspaceChanged, ValueError) as exc:
        raise ReviewConflict("The sampled linked note is no longer available.") from exc
    if _revision(note) != source.event_id:
        raise ReviewConflict("The linked note changed since Workspace Care sampled it.")
    return note.text


def capture_external_care(
    config: CiaoConfig, workspace: WorkspaceConfig, store: CaptureStore, run_id: str,
    still_current: Callable[[], bool],
) -> dict[str, object]:
    """Acknowledge a batch only after all exact source references are durable."""
    from ciao.shared_brain_graph import open_registered_brain
    from ciao.shared_brain_review import ReviewRotation, enabled_links, read_note, registered_rotation_keys, rotation_key

    links = enabled_links(workspace)
    if not links or not still_current():
        return {}
    runtime = Path(config.state_path).parent
    scope = hashlib.sha256(workspace.lifetime_id.encode()).hexdigest()
    rotation = ReviewRotation(runtime / f"shared-brain-care-{scope}.json")
    if rotation.receipt(run_id) is not None:
        return {"external_care": "completed"}
    registration = ConnectedRegistration.capture(runtime)
    keys = registered_rotation_keys(workspace)
    roots: dict[str, RootOpener] = {}
    pages: list[str] = []
    findings: list[SourceRef] = []
    unavailable = 0

    @contextmanager
    def open_current_root(link: SharedBrainLink) -> Iterator[Directory]:
        if not still_current():
            raise ReviewConflict("Workspace Care run changed.")
        with open_registered_brain(config, workspace, registration, link) as directory:
            yield directory
        if not still_current():
            raise ReviewConflict("Workspace Care run changed.")

    for link in links[:MAX_BRAINS_PER_WORKSPACE]:
        if not still_current():
            return {}
        key = rotation_key(workspace.name, link)
        open_root = partial(open_current_root, link)
        try:
            page = rotation.sample(key, open_root, run_id, registered_keys=keys)
        except (OSError, ValueError):
            unavailable += 1
            continue
        roots[key] = open_root
        pages.append(page.page_id)
        for note in page.notes:
            if note.text.strip():
                locator = ExternalCareSource(link_key=key, path=note.path)
                findings.append(SourceRef(
                    workspace_lifetime_id=workspace.lifetime_id, kind="external_care",
                    source_id=locator.source_id, event_id=_revision(note), external=locator,
                ))
    if not pages:
        return {"external_care": "unavailable"}

    @contextmanager
    def publish_findings() -> Iterator[None]:
        registration.verify()
        for source in findings:
            locator = source.external
            assert locator is not None
            with roots[locator.link_key]() as directory:
                if _revision(read_note(directory, locator.path)) != source.event_id:
                    raise ReviewConflict("A linked note changed before capture.")
            store.capture(source, None, "", private=False)
        if not still_current():
            raise ReviewConflict("Workspace Care run changed before acknowledgement.")
        yield

    rotation.acknowledge(run_id, roots, pages, publish_guard=publish_findings)
    return {"external_care": "partial" if unavailable else "completed"}
