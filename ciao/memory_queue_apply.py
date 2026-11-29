"""User-confirmed creation of one ordinary personal-vault note."""

from __future__ import annotations

import hashlib
import logging
import os
import unicodedata
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.entity_types import load_entity_types
from ciao.memory_queue_capture import CaptureStore, _open_private_file
from ciao.memory_queue_intake import registered_queue
from ciao.memory_queue_review import NOTE_TITLE_CHARS, NoteApplication, Proposal, ReviewConflict, review_proposal
from ciao.note_create import note_stem, render_note, resolve_type
from ciao.os_support.files import write_all
from ciao.os_support.folder_io import (
    DirectoryIdentity, FolderChanged, fsync_directory, open_chain, open_directory_nofollow, read_regular, revalidate_chain,
)
from ciao.redact import redact_text
from ciao.vault_index import load_vault_ignore
from ciao.workspaces import WorkspaceRegistryConflict

logger = logging.getLogger(__name__)
_NOTE_STAGING = ".pending-note"


class NoteApplicationConflict(ReviewConflict):
    """A user-actionable publication or reconciliation refusal."""


def _target(config: CiaoConfig, workspace: str) -> tuple[Path, Path]:
    install = config.workspace_root
    vault = config.workspace_vault_root(workspace)
    peers = [config.workspace_vault_root(name) for name in config.workspace_names() if name != workspace]
    peers.extend(Path(link.path).resolve() for ws in config.workspaces.values() for link in ws.shared_brains)
    vault_key = Path(_fold_name(str(vault)))
    peer_keys = (Path(_fold_name(str(peer))) for peer in peers)
    if (
        not vault.is_relative_to(install) or vault.is_relative_to(config.state_path.parent)
        or any(vault_key.is_relative_to(peer) or peer.is_relative_to(vault_key) for peer in peer_keys)
    ):
        raise NoteApplicationConflict("This workspace does not have a separate personal vault for note creation.")
    return install, vault


def _identity_matches(parent: int, receipt: NoteApplication) -> bool:
    info = os.fstat(parent)
    return (info.st_dev, info.st_ino) == (receipt.device, receipt.directory_inode)


def _matches_note(parent: int, receipt: NoteApplication, *, require_published_inode: bool) -> bool:
    try:
        data, info = read_regular(parent, receipt.filename, 32_768)
        current = os.stat(receipt.filename, dir_fd=parent, follow_symlinks=False)
    except OSError:
        return False
    return (
        (not require_published_inode or (info.st_dev, info.st_ino) == (receipt.device, receipt.note_inode))
        and (info.st_dev, info.st_ino, info.st_ctime_ns) == (current.st_dev, current.st_ino, current.st_ctime_ns)
        and info.st_size == len(data)
        and hashlib.sha256(data).hexdigest() == receipt.digest
    )


def managed_note_receipts(config: CiaoConfig, workspace: WorkspaceConfig) -> list[Proposal] | None:
    """Committed records only. None means the counts cannot be established."""
    try:
        with registered_queue(config, workspace) as store:
            return store.applied_notes()
    except (OSError, ValueError, RecursionError, WorkspaceRegistryConflict) as exc:
        logger.warning("Managed note receipts unavailable (%s)", type(exc).__name__)
        return None


def current_managed_note_matches(vault: Path, receipt: NoteApplication) -> bool:
    """Check current bytes for Changes; a committed receipt no longer pins an inode."""
    try:
        parent = open_directory_nofollow(str(vault))
    except OSError:
        return False
    try:
        return _identity_matches(parent, receipt) and _matches_note(parent, receipt, require_published_inode=False)
    finally:
        os.close(parent)


def create_managed_note(
    config: CiaoConfig, workspace: str, store: CaptureStore, proposal_id: str,
    *, revision: int, title: str, body: str, allowed: Callable[[], bool],
) -> Proposal:
    title = title.strip()
    if not title or len(title) > NOTE_TITLE_CHARS or redact_text(title) != title:
        raise ValueError("Invalid note title.")
    filename = f"Memory - {note_stem(title)}.md"
    if len(filename.encode("utf-8")) > 240:
        raise ValueError("The note name is too long.")
    with store.edit_note_application(proposal_id) as (queue, item, save):
        receipt = item.application
        if item.statement != body or (
            receipt is not None and (revision != receipt.revision or title != receipt.title)
        ):
            raise NoteApplicationConflict("The confirmed note does not match this proposal or its saved operation.")
        if receipt is not None and item.outcome == "applied":
            if _has_publication_pin(queue, receipt):
                # A previous receipt replace may have succeeded before its fsync failed.
                fsync_directory(queue)
                _remove_pin(queue, receipt)
            return item
        if item.status != "approved_unapplied" or item.revision != revision:
            raise NoteApplicationConflict("Approve this exact proposal revision before creating a note.")
        if not allowed():
            raise NoteApplicationConflict("Note application is paused. Try again after the engine resumes.")

        try:
            install, vault = _target(config, workspace)
            parts = (*vault.relative_to(install).parts, receipt.filename if receipt else filename)
            parent, chain = open_chain(str(install), parts)
        except NoteApplicationConflict:
            raise
        except (ValueError, OSError) as exc:
            raise NoteApplicationConflict("The personal vault is unavailable or its location changed.") from exc
        try:
            if receipt is None:
                item = _publish_note(vault, install, parts, chain, queue, parent, item, title, body, save, allowed)
                receipt = item.application
                assert receipt is not None
            fsync_directory(parent)
            if (
                not _has_publication_pin(queue, receipt)
                or not _identity_matches(parent, receipt)
                or not _matches_note(parent, receipt, require_published_inode=True)
            ):
                raise NoteApplicationConflict(
                    "Could not verify the original published note. Nothing will be recreated or overwritten."
                )
            revalidate_chain(str(install), parts, chain)
            committed = review_proposal(
                item, "confirm_applied", expected_revision=revision, now=datetime.now(UTC),
            )
            save(committed)
            _remove_pin(queue, receipt)
            return committed
        except FolderChanged as exc:
            raise NoteApplicationConflict(
                "The personal vault moved during publication. No application was confirmed."
            ) from exc
        finally:
            os.close(parent)


def _publish_note(
    vault: Path, install: Path, parts: tuple[str, ...], chain: list[DirectoryIdentity], queue: int, parent: int,
    item: Proposal, title: str, body: str, save: Callable[[Proposal], None], allowed: Callable[[], bool],
) -> Proposal:
    filename = parts[-1]
    if load_vault_ignore(vault).matches(Path(filename)):
        raise NoteApplicationConflict("This note name is excluded from the vault's knowledge index.")
    category = resolve_type(load_entity_types(vault), "note")
    parent_info = os.fstat(parent)
    if parent_info.st_dev != os.fstat(queue).st_dev:
        raise NoteApplicationConflict("The personal vault must be on the engine's local filesystem.")
    operation_id = uuid4().hex
    text = render_note(
        category.id, title, "", ["note"], body, today=datetime.now().astimezone().date().isoformat(),
    )
    data = f"{text}\n<!-- ciao:managed-note {operation_id} -->\n".encode()
    # Only note application uses this scratch name, under the partition lock.
    # Durable per-operation pins have separate names and are left alone.
    try:
        os.unlink(_NOTE_STAGING, dir_fd=queue)
    except FileNotFoundError:
        pass
    fd = _open_private_file(queue, _NOTE_STAGING, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
    try:
        write_all(fd, data)
        os.fsync(fd)
        receipt = NoteApplication(
            operation_id=operation_id, revision=item.revision, title=title, filename=filename,
            digest=hashlib.sha256(data).hexdigest(), device=parent_info.st_dev,
            directory_inode=parent_info.st_ino, note_inode=os.fstat(fd).st_ino,
        )
        revalidate_chain(str(install), parts, chain)
        folded_name = _fold_name(filename)
        if any(_fold_name(name) == folded_name for name in os.listdir(parent)):
            raise NoteApplicationConflict("A file already uses this note name. Choose another title.")
        prepared = item.model_copy(update={"application": receipt})
        save(prepared)
        pin = _pin_name(receipt)
        os.rename(_NOTE_STAGING, pin, src_dir_fd=queue, dst_dir_fd=queue)
        fsync_directory(queue)
        revalidate_chain(str(install), parts, chain)
        if not _has_publication_pin(queue, receipt):
            raise NoteApplicationConflict("The prepared note changed. No publication was attempted.")
        if not allowed():
            save(item)
            _remove_pin(queue, receipt)
            raise NoteApplicationConflict("Note application is paused. Try again after the engine resumes.")
        try:
            os.link(pin, filename, src_dir_fd=queue, dst_dir_fd=parent, follow_symlinks=False)
        except FileExistsError as exc:
            save(item)  # the exclusive link conclusively published nothing
            _remove_pin(queue, receipt)
            raise NoteApplicationConflict("A file already uses this note name. Choose another title.") from exc
        return prepared
    finally:
        os.close(fd)
        try:
            os.unlink(_NOTE_STAGING, dir_fd=queue)
        except FileNotFoundError:
            pass


def _pin_name(receipt: NoteApplication) -> str:
    return f"{_NOTE_STAGING}-{receipt.operation_id}"


def _has_publication_pin(queue: int, receipt: NoteApplication) -> bool:
    # Keeping the staged inode alive prevents a deleted note's inode from being
    # recycled and mistaken for the original during an uncertain commit.
    try:
        info = os.stat(_pin_name(receipt), dir_fd=queue, follow_symlinks=False)
    except FileNotFoundError:
        return False
    return (info.st_dev, info.st_ino) == (receipt.device, receipt.note_inode)


def _remove_pin(queue: int, receipt: NoteApplication) -> None:
    try:
        os.unlink(_pin_name(receipt), dir_fd=queue)
    except FileNotFoundError:
        pass
    except OSError:
        logger.warning("Could not clean up managed note staging")


def _fold_name(name: str) -> str:
    return unicodedata.normalize("NFC", name).casefold()
