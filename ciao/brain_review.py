"""Short-lived shared-brain proposals. Only Settings sees a confirmation value."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import secrets
import time
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from ciao import shared_brain
from ciao.brain_management import _write_starters, starter_subset
from ciao.brain_templates import SUPPORTED_CATEGORIES, PublicSetup
from ciao.config import CiaoConfig, WorkspaceConfig, shared_brain_row
from ciao.fts_search import ConnectedRegistration
from ciao.os_support import folder_io
from ciao.shared_brain_graph import _open_scan_root, _protected_roots

TTL_SECONDS = 900
MAX_PENDING = 128
STARTER = PublicSetup("Shared notes and templates.")


def revision(workspace: WorkspaceConfig) -> str:
    state = [workspace.name, workspace.lifetime_id, [shared_brain_row(link) for link in workspace.shared_brains]]
    return hashlib.sha256(json.dumps(state, sort_keys=True).encode()).hexdigest()


@dataclass(frozen=True)
class Proposal:
    workspace: str
    revision: str
    action: str
    brain: str
    path: str
    enabled: bool
    project_ids: tuple[str, ...]
    expires: float
    # The owner reviews both. Only ``public`` reaches the shared folder; the
    # audience becomes a private routing field of the link.
    public: PublicSetup = STARTER
    audience: str = ""

    def rows(self, workspace: WorkspaceConfig) -> list[dict[str, Any]]:
        if self.workspace != workspace.name or self.revision != revision(workspace) or time.monotonic() >= self.expires:
            raise ValueError("Stale proposal")
        rows: list[dict[str, Any]] = []
        for link in workspace.shared_brains:
            if link.name == self.brain:
                if link.path != self.path or self.action not in {"brain_scope", "brain_unlink"}:
                    raise ValueError("Registration changed")
                if self.action == "brain_unlink":
                    continue
            elif link.path == self.path:
                raise ValueError("Folder already linked")
            row: dict[str, Any] = {"name": link.name, "kind": link.kind, "path": link.path}
            if link.name == self.brain:
                row.update(enabled=self.enabled, project_ids=list(self.project_ids))
            rows.append(row)
        if self.action in {"brain_create", "brain_link"}:
            if len(rows) >= shared_brain.MAX_BRAINS_PER_WORKSPACE:
                raise ValueError("Too many links")
            rows.append(dict(name=self.brain, path=self.path, kind="folder", audience=self.audience,
                             enabled=self.enabled, project_ids=list(self.project_ids)))
        elif not any(link.name == self.brain for link in workspace.shared_brains):
            raise ValueError("Registration missing")
        return rows

    def verify_candidate(self, before: WorkspaceConfig, after: WorkspaceConfig, pin: str) -> None:
        """Reject incidental changes, including implicit edits to Git permissions."""
        def others(workspace: WorkspaceConfig) -> list[dict[str, Any]]:
            return [shared_brain_row(item) for item in workspace.shared_brains if item.name != self.brain]

        if others(before) != others(after):
            raise ValueError("Other links changed")
        selected = next((item for item in after.shared_brains if item.name == self.brain), None)
        if self.action == "brain_unlink":
            if selected is not None:
                raise ValueError("Registration remains")
            return
        if (selected is None or selected.path != self.path or selected.project_ids != self.project_ids
                or selected.enabled != self.enabled or (pin and pin != "folder:" + str(selected.directory_identity))):
            raise ValueError("Registration changed")
        if self.action == "brain_scope":
            old = next(item for item in before.shared_brains if item.name == self.brain)
            if selected != replace(old, enabled=self.enabled, project_ids=self.project_ids):
                raise ValueError("Only scope may change")
        elif selected.kind != "folder" or selected.git_push or selected.sync_approval:
            raise ValueError("Local folders only")
        elif selected.audience != self.audience:
            raise ValueError("Audience changed")

    def inspect(self, config: CiaoConfig, workspace: WorkspaceConfig, *, create: bool = False,
                expected: str = "", initialize: bool = False) -> str:
        """Pin a folder or its existing parent. Only the claimed save may mkdir."""
        if self.action == "brain_unlink" or (self.action == "brain_scope" and not self.enabled):
            return ""
        target = Path(self.path)
        if os.path.realpath(target) != self.path or shared_brain.overlaps_protected(config, self.path):
            raise ValueError("Invalid folder")
        paths = list(shared_brain._registered_paths(config))
        if shared_brain.nested_brain_paths(self.path, paths):
            raise ValueError("Nested folders")
        registration = ConnectedRegistration.capture(Path(config.state_path).parent)
        current = (registration.workspaces or {}).get(self.workspace)
        if current is None or revision(current) != self.revision:
            raise ValueError("Registration changed")
        protected = _protected_roots(config, registration)
        missing = self.action == "brain_create" and not os.path.lexists(target)
        if self.action == "brain_create" and any(
            shared_brain._brain_paths(path) & shared_brain._brain_paths(self.path) for path in paths
        ):
            raise ValueError("Already registered")
        link = next((item for item in workspace.shared_brains if item.name == self.brain), None)
        if link is None and any(shared_brain._brain_paths(item.path) & shared_brain._brain_paths(self.path)
                                for item in workspace.shared_brains):
            raise ValueError("Folder already linked")
        with _open_scan_root(target.parent if missing else target, link=link, protected=protected) as directory:
            ancestry = directory.chain[::-1]
            protected.require_disjoint(target, ancestry, missing_leaf=missing)
            protected.require_mount_disjoint(directory.fd, directory.mount)
            identity = folder_io.directory_registration_identity(directory.fd)
            if identity is None:
                raise ValueError("Cannot pin folder")
            pin = ("parent:" if missing else "folder:") + str(identity)
            if expected and pin != expected:
                raise ValueError("Folder changed")
            if not missing and self.action == "brain_create":
                kinds = list(SUPPORTED_CATEGORIES)
                files, present = starter_subset(directory, self.public, kinds)
            registration.verify()
            if missing and create:
                if not expected:
                    raise ValueError("Parent review required")
                directory.verify()
                os.mkdir(target.name, mode=0o700, dir_fd=directory.fd)
                created = os.stat(target.name, dir_fd=directory.fd, follow_symlinks=False)
                child = directory.child(target.name, created)
                try:
                    new_identity = folder_io.directory_registration_identity(child.fd)
                    if new_identity is None:
                        raise ValueError("Cannot pin new folder")
                    folder_io.fsync_directory(directory.fd)
                    child.verify()
                    return self.inspect(config, workspace, expected="folder:" + str(new_identity))
                finally:
                    os.close(child.fd)
            if initialize and self.action == "brain_create":
                if missing or not expected:
                    raise ValueError("No reviewed folder")
                _write_starters(directory, self.public, kinds, files, present, registration.verify)
                registration.verify()
            return pin


class Reviews:
    """Owned by the engine event loop. A restart, timeout or consumed review fails closed."""

    def __init__(self) -> None:
        self.pending: dict[str, Proposal] = {}
        self.confirmations: dict[str, tuple[str, str]] = {}
        self._expiry: dict[str, asyncio.TimerHandle] = {}

    def add(self, workspace: WorkspaceConfig, action: str, brain: str, path: str,
            enabled: bool, ids: tuple[str, ...], *, public: PublicSetup = STARTER, audience: str = "") -> str:
        while len(self.pending) >= MAX_PENDING:
            self.drop(next(iter(self.pending)))
        key = secrets.token_hex(16)
        self.pending[key] = Proposal(workspace.name, revision(workspace), action, brain, path,
                                     enabled, ids, time.monotonic() + TTL_SECONDS, public, audience)
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            # Synchronous callers still enforce expiry in Proposal.rows.
            pass
        else:
            self._expiry[key] = loop.call_later(TTL_SECONDS, self.drop, key)
        return f"/settings/workspace?brainReview={key}#settings-shared-brains"

    def drop(self, key: str) -> None:
        if handle := self._expiry.pop(key, None):
            handle.cancel()
        self.pending.pop(key, None)
        self.confirmations.pop(key, None)

    def confirm(self, key: str, value: str) -> tuple[Proposal, str]:
        token, pin = self.confirmations[key]
        if not secrets.compare_digest(token, value):
            raise ValueError("Review required")
        proposal = self.pending[key]
        self.drop(key)
        return proposal, pin
