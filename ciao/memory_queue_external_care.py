"""Map protected linked-brain samples to attended, workspace-owned Queue review."""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import secrets
from collections import Counter
from collections.abc import Callable, Iterator
from contextlib import ExitStack, contextmanager
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING

from ciao.file_kernel import QueueLockError
from ciao.fts_search import ConnectedRegistration, ConnectedWorkspaceChanged
from ciao.memory_queue_capture import (
    CaptureStore, ExternalCareSource, SourceRef, _atomic_replace, _discard_staging, _open_private_file,
)
from ciao.memory_queue_review import ReviewConflict
from ciao.os_support.folder_io import fsync_directory, open_directory_nofollow, open_or_create_private_dir, read_all
from ciao.shared_brain import MAX_BRAINS_PER_WORKSPACE
from ciao.workspaces import active_registry_owner, registry_owner_scope

if TYPE_CHECKING:
    from ciao.config import CiaoConfig, SharedBrainLink, WorkspaceConfig
    from ciao.shared_brain_graph import Directory
    from ciao.shared_brain_review import EvidenceNote, ReviewPage, ReviewRotation, RootOpener
    from ciao.workspaces import WorkspaceRegistryOwnership

logger = logging.getLogger(__name__)


def _revision(note: EvidenceNote) -> str:
    value = [note.digest, note.root_identity, note.file_identity, note.file_version]
    return hashlib.sha256(json.dumps(value).encode("ascii")).hexdigest()


def _proof_key(runtime: Path, *, create: bool = False) -> bytes:
    """Private installation key, opened only under the workspace registry claim."""
    if active_registry_owner(runtime) is None:
        raise OSError("Linked Care proof access requires registry ownership.")
    with ExitStack() as files:
        parent = open_directory_nofollow(str(runtime.resolve()))
        files.callback(os.close, parent)
        directory, _ = open_or_create_private_dir(parent, "external-care", create=create)
        files.callback(os.close, directory)
        if create:
            # Only the registry owner may create a key. Its predecessor can
            # leave this entry behind, but never an authoritative key there.
            _discard_staging(directory)
        try:
            fd = _open_private_file(directory, "proof-key", os.O_RDONLY)
        except FileNotFoundError:
            if not create:
                raise
            key = secrets.token_bytes(32)
            _atomic_replace(directory, "proof-key", key)
        else:
            files.callback(os.close, fd)
            key = read_all(fd, 33)
            if len(key) != 32:
                raise OSError("Invalid linked Care proof key.")
        if create:
            fsync_directory(directory)
            fsync_directory(parent)
        return key


def _source_proof(
    key: bytes, workspace: WorkspaceConfig, link: SharedBrainLink, locator: ExternalCareSource, revision: str,
) -> str:
    payload = ["linked-care-source-v1", workspace.lifetime_id, link.lifetime_id, locator.link_key, locator.path, revision]
    return hmac.digest(key, json.dumps(payload).encode("ascii"), "sha256").hex()


def _checkpoint(runtime: Path, workspace: WorkspaceConfig) -> Path:
    scope = hashlib.sha256(workspace.lifetime_id.encode()).hexdigest()
    return runtime / f"shared-brain-care-{scope}.json"


def _existing_rotation(config: CiaoConfig, workspace: WorkspaceConfig) -> ReviewRotation | None:
    from ciao.shared_brain_review import ReviewRotation

    runtime = Path(config.state_path).parent
    path = _checkpoint(runtime, workspace)
    if os.path.lexists(path):
        registration = ConnectedRegistration.capture(runtime)
        return ReviewRotation(path, config=config, registration=registration)
    return None


def prune_care_checkpoint(config: CiaoConfig, workspace: WorkspaceConfig, keep: set[str]) -> None:
    """Clear revoked checkpoint paths under the active registry claim."""
    rotation = _existing_rotation(config, workspace)
    if rotation is not None:
        rotation.prune_links(keep)


def confirm_rename_destination_cleanup(
    config: CiaoConfig, owner: WorkspaceRegistryOwnership, previous: WorkspaceConfig, updated: WorkspaceConfig,
) -> None:
    """Before a rename, revoke only keys that could become readable at its destination."""
    from ciao.shared_brain_review import enabled_links, registered_rotation_keys, rotation_key

    if not previous._lifetime_persisted:
        return
    dormant = {rotation_key(updated.name, link) for link in enabled_links(updated)} - registered_rotation_keys(previous)
    if dormant:
        with registry_owner_scope(owner):
            rotation = _existing_rotation(config, previous)
            if rotation is not None:
                rotation.forget_links(dormant)
            CaptureStore(Path(owner.key), previous).revoke_external_links(dormant)


def confirm_reenabled_link_cleanup(
    config: CiaoConfig, owner: WorkspaceRegistryOwnership, previous: WorkspaceConfig, updated: WorkspaceConfig,
) -> None:
    """Scrub dormant destinations before resuming a link or returning to older topic rules."""
    from ciao.shared_brain_review import enabled_links, rotation_key

    if not previous._lifetime_persisted:
        return
    enabled_before = {rotation_key(previous.name, link) for link in enabled_links(previous)}
    retained = {link.lifetime_id for link in previous.shared_brains}
    reenabled = {
        rotation_key(updated.name, link) for link in enabled_links(updated) if link.lifetime_id in retained
    } - enabled_before
    if reenabled:
        with registry_owner_scope(owner):
            prune_care_checkpoint(config, previous, enabled_before)
            CaptureStore(Path(owner.key), previous).revoke_external_links(reenabled)


def revoke_removed_links(
    config: CiaoConfig, owner: WorkspaceRegistryOwnership, previous: WorkspaceConfig, updated: WorkspaceConfig,
) -> None:
    """Scrub derived state after a committed link change or workspace rename."""
    from ciao.shared_brain_review import enabled_links, registered_rotation_keys, rotation_key

    if not previous._lifetime_persisted:
        return
    keep = {rotation_key(updated.name, link) for link in enabled_links(updated)}
    removed = registered_rotation_keys(previous) - keep
    if not removed:
        return
    # The registry change already succeeded. Refuse reads against the old
    # registration immediately; maintenance can retry an interrupted scrub.
    with registry_owner_scope(owner):
        try:
            CaptureStore(Path(owner.key), previous).revoke_external_links(removed)
        except (OSError, ValueError) as exc:
            logger.warning("Could not clear revoked Queue locators (%s)", type(exc).__name__)
        try:
            prune_care_checkpoint(config, updated, keep)
        except (OSError, ValueError, ConnectedWorkspaceChanged, QueueLockError) as exc:
            logger.warning("Could not clear revoked Care checkpoint paths (%s)", type(exc).__name__)


@contextmanager
def read_external_care(config: CiaoConfig, workspace: WorkspaceConfig, source: SourceRef) -> Iterator[str]:
    """Resolve an exact revision after the caller claims the workspace registry."""
    from ciao.shared_brain_graph import open_registered_brain
    from ciao.shared_brain_review import enabled_links, matches_topics, read_note, review_registry_guard, rotation_key

    locator = source.external
    if locator is None or locator.proof is None or source.workspace_lifetime_id != workspace.lifetime_id:
        raise ReviewConflict("The linked source is no longer registered.")
    link = next(
        (link for link in enabled_links(workspace) if rotation_key(workspace.name, link) == locator.link_key),
        None,
    )
    if link is None:
        raise ReviewConflict("The linked source is no longer registered.")
    with ExitStack() as claim:
        try:
            registration = ConnectedRegistration.capture(Path(config.state_path).parent)
            verify = claim.enter_context(review_registry_guard(config, registration))
            proof = _source_proof(_proof_key(Path(config.state_path).parent), workspace, link, locator, source.event_id)
            if not hmac.compare_digest(locator.proof, proof):
                raise ReviewConflict("The linked source proof is invalid.")
            with open_registered_brain(config, workspace, registration, link) as directory:
                note = read_note(directory, locator.path)
            verify()
        except (OSError, ConnectedWorkspaceChanged, ValueError) as exc:
            raise ReviewConflict("The sampled linked note is no longer available.") from exc
        if _revision(note) != source.event_id or not matches_topics(link, note):
            raise ReviewConflict("The linked note changed since Workspace Care sampled it.")
        yield note.text


def capture_external_care(
    config: CiaoConfig, workspace: WorkspaceConfig, store: CaptureStore, run_id: str,
    still_current: Callable[[], bool],
) -> dict[str, object]:
    """Acknowledge a batch only after all exact source references are durable."""
    from ciao.shared_brain_graph import open_registered_brain
    from ciao.shared_brain_review import (
        ReviewRotation, eligible_page, inspect_page, project_health, read_note, registered_rotation_keys,
        review_registry_guard, rotation_key,
    )

    links = [link for link in workspace.shared_brains if link.enabled][:MAX_BRAINS_PER_WORKSPACE]
    if not links or not still_current():
        return {}
    runtime = Path(config.state_path).parent
    registration = ConnectedRegistration.capture(runtime)
    rotation = ReviewRotation(_checkpoint(runtime, workspace), config=config, registration=registration)
    keys = registered_rotation_keys(workspace)
    roots: dict[str, RootOpener] = {}
    pages: list[str] = []
    findings: list[tuple[SourceRef, bool]] = []
    counts: Counter[str] = Counter()
    started = datetime.now(UTC)
    unavailable = 0

    @contextmanager
    def open_current_root(link: SharedBrainLink) -> Iterator[Directory]:
        if not still_current():
            raise ReviewConflict("Workspace Care run changed.")
        with open_registered_brain(config, workspace, registration, link) as directory:
            yield directory
        if not still_current():
            raise ReviewConflict("Workspace Care run changed.")

    signing_key: bytes | None = None

    def collect(link: SharedBrainLink, key: str, page: ReviewPage) -> None:
        nonlocal signing_key
        page = eligible_page(link, page)
        review = inspect_page(page, started.date())
        counts.update(review.counts)
        counts["sampled"] += len(page.notes)
        for note in page.notes:
            if note.path in review.candidates:
                if signing_key is None:
                    signing_key = _proof_key(runtime, create=True)
                locator = ExternalCareSource(link_key=key, path=note.path)
                revision = _revision(note)
                locator = locator.model_copy(update={
                    "proof": _source_proof(signing_key, workspace, link, locator, revision),
                })
                findings.append((SourceRef(
                    workspace_lifetime_id=workspace.lifetime_id, kind="external_care",
                    source_id=locator.source_id, event_id=revision, external=locator,
                ), note.path in review.conflicts))

    with review_registry_guard(config, registration) as verify:
        if any(not link.project_ids for link in links) and rotation.receipt(run_id) is not None:
            return {"external_care": "completed"}
        for link in links:
            if not still_current():
                return {}
            open_root = partial(open_current_root, link)
            try:
                if link.project_ids:
                    with open_root() as directory:
                        scoped = project_health(directory, link, run_id, started.date())
                    verify()
                    counts.update(scoped)
                    counts["checked"] += 1
                    if not link.purpose or not link.audience:
                        counts["setup"] += 1
                    continue
                key = rotation_key(workspace.name, link)
                page = rotation.sample(
                    key, open_root, run_id, registered_keys=keys,
                )
            except (OSError, ValueError):
                unavailable += 1
                continue
            if page.unresolved:
                return {"external_care": "unavailable"}
            collect(link, key, page)
            counts["checked"] += 1
            if not link.purpose or not link.audience:
                counts["setup"] += 1
            roots[key] = open_root
            pages.append(page.page_id)
        if not still_current():
            return {}
        if not counts["checked"]:
            return {"external_care": "unavailable"}

        for source, conflicting in findings:
            locator = source.external
            assert locator is not None
            with roots[locator.link_key]() as directory:
                if _revision(read_note(directory, locator.path)) != source.event_id:
                    raise ReviewConflict("A linked note changed before capture.")
            verify()
            row = store.capture(source, None, "", private=False, conflicting=conflicting)
            if row.linked_evidence_available(datetime.now(UTC)):
                counts["ready"] += 1
                if row.evidence_observed_at and row.evidence_observed_at >= started:
                    counts["new"] += 1

        @contextmanager
        def publish_ack() -> Iterator[None]:
            if not still_current():
                raise ReviewConflict("Workspace Care run changed before acknowledgement.")
            verify()
            yield

        if pages:
            rotation.acknowledge(run_id, roots, pages, publish_guard=publish_ack)
        verify()
    if unavailable:
        counts["unavailable"] = unavailable
    return {"external_care": "partial" if unavailable else "completed", "external_care_counts": dict(counts)}
