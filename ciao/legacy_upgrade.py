"""Offline 1.x upgrades inside the Mac takeover transaction.

Only the app's code runs. Never load scripts from the installation, invoke
Git, or ask the retired updater for an intermediate release.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path

from ciao import legacy_backup, legacy_layout, legacy_logs, upgrade_preflight
from ciao.os_support.definition import DefinitionReadError, read_definition


def valid_registry(registry: object) -> bool:
    """Reject rows the engine would silently omit, replace or merge at startup."""
    from ciao.workspaces import WORKSPACE_NAME_RE

    if not isinstance(registry, (list, dict)) or not registry:
        return False
    seen: set[str] = set()
    for key, row in (registry.items() if isinstance(registry, dict) else enumerate(registry)):
        if not isinstance(row, dict):
            return False
        name = row.get("name", key)
        if (not isinstance(name, str) or not WORKSPACE_NAME_RE.fullmatch(name)
                or name.casefold() in seen or (isinstance(registry, dict) and key != name)
                or not isinstance(row.get("vault_root", name), str)):
            return False
        seen.add(name.casefold())
    return True


def _inputs(root: Path, runtime: Path) -> str:
    """Fingerprint approval-relevant metadata, not changing chat contents."""
    if runtime != root / ".runtime" or runtime.is_symlink():
        raise ValueError("The old runtime must be inside the workspace before upgrading.")
    migration = runtime / "migration"
    if migration.is_symlink() or (migration.exists() and not migration.is_dir()):
        raise ValueError("The migration history needs to be a local folder.")
    digest = hashlib.sha256()
    for path in (root, runtime):
        info = path.stat()
        digest.update(f"{info.st_dev}:{info.st_ino}:".encode())
    paths = [runtime / "workspaces.json", runtime / "node_state.json", root / ".env"]
    if migration.is_dir():
        paths.extend(sorted(migration.glob("*.json")))
    for path in paths:
        if not os.path.lexists(path):
            continue
        try:
            record = read_definition(path, max_bytes=1024 * 1024)
        except DefinitionReadError as exc:
            raise ValueError("Check that the workspace settings and migration history are readable.") from exc
        digest.update(os.fsencode(path.relative_to(root)) + b"\0" + record.sha256.encode())
        if path == runtime / "workspaces.json":
            registry = json.loads(record.data)
            if not valid_registry(registry):
                raise ValueError("Open the old Ciaobot and check that it lists your workspaces.")
    return digest.hexdigest()


def approval(root: Path, runtime: Path, entry: Path, version: str, plist_sha: str, chats: int) -> str:
    """A fresh, read-only plan. The app must pass this value back on consent."""
    if not re.fullmatch(r"1\.[0-9]{1,2}\.[0-9]{1,3}", version):
        raise ValueError("Open the old Ciaobot so its 1.x version can be verified.")
    legacy_backup.validate(root, entry)
    inputs = _inputs(root, runtime)
    finding = upgrade_preflight.check(root, runtime)
    if finding and finding.problem == "former_client":
        raise ValueError("This Mac used another Ciaobot server. Connect to that server to avoid two copies editing the same notes.")
    if finding and finding.problem == "unreadable":
        raise ValueError("The old migration history is damaged or unreadable. Restore it from your backup before upgrading.")
    # A pending re-root can mask another incomplete operation. In particular,
    # do not make a partial re-home invisible by moving the shared vault.
    other = upgrade_preflight.check_remaining(runtime / "migration", (root / "memory-vault").is_dir())
    if other:
        raise ValueError(other.message)
    legacy_layout.validate(root, runtime)
    legacy_logs.validate(root, runtime)
    return _token(version, plist_sha, chats, inputs)


def _token(version: str, plist_sha: str, chats: int, inputs: str) -> str:
    return hashlib.sha256(f"upgrade-v1:{version}:{plist_sha}:{chats}:{inputs}".encode()).hexdigest()


def confirm_checkpoint(root: Path, runtime: Path, version: str, plist_sha: str, chats: int, token: str) -> None:
    if _token(version, plist_sha, chats, _inputs(root, runtime)) != token:
        raise ValueError("The workspace changed during backup. Check your settings and try again.")


def migrate(root: Path, runtime: Path, entry: Path) -> None:
    """Called with the old service gone, before writing the app pointer."""
    legacy_layout.migrate(root, runtime)
    legacy_layout.validate(root, runtime)
    legacy_logs.migrate(root, runtime)
    remaining = upgrade_preflight.check(root, runtime)
    if remaining:
        raise ValueError(remaining.message)
    legacy_backup.verify(root, entry)


def verify_startup(root: Path, entry: Path) -> None:
    """Prove the new engine kept the original records before offering Trash.

    Startup can normalize settings, schedules and chat records. Compare their
    identities here; the offline check already verified file contents.
    """
    original = entry / "workspace-backup/original/.runtime"
    current = root / ".runtime"
    for directory in (entry / "workspace-backup", original.parent, original, root, current):
        if not directory.is_dir() or directory.is_symlink():
            raise ValueError("The workspace or its backup is missing.")
    legacy_backup.verify_checkpoint(root, entry)
    legacy_layout.validate(root, current)
    registry = "workspaces.json"
    after = legacy_layout._rows(legacy_layout._read(current / registry, "Missing workspace registry"))
    if (original / registry).exists():
        before = legacy_layout._rows(legacy_layout._read(original / registry, "Missing old registry"))
        if not before.keys() <= after.keys():
            raise ValueError("A workspace is missing after startup.")
    else:
        receipt = legacy_layout._read(current / "migration/workspace-rooting.json", "Missing upgrade history")
        if not receipt.get("workspaces") or not set(receipt["workspaces"]) <= after.keys():
            raise ValueError("An inferred workspace is missing after startup.")
    for filename in ("web_projects.json", "schedules.json"):
        if not (original / filename).exists():
            continue
        old = legacy_layout._read(original / filename, "Missing original records")
        new = legacy_layout._read(current / filename, "Missing current records")
        if filename == "web_projects.json":
            for key in ("projects", "chats"):
                if not old.get(key, {}).keys() <= new.get(key, {}).keys():
                    raise ValueError("A project or chat is missing after startup.")
        else:
            ids = {row["schedule_id"] for row in old["schedules"] if row.get("scope") != "system"}
            if not ids.issubset(row["schedule_id"] for row in new["schedules"]):
                raise ValueError("A schedule is missing after startup.")
