"""Shared brains: Git checkouts a workspace links for read access.

The user clones a team's notes folder; Ciaobot only links it (by absolute path),
names it, reads its state and keeps it current with a fast-forward-only pull.
Every update vets the checkout and verifies its exact approved destination.
Network fetches run in a private temporary Git repository, and only an offline
bundle import and fast-forward-only merge write to the linked checkout.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import re
import secrets
import stat
import subprocess
import tempfile
import unicodedata
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from contextlib import ExitStack, asynccontextmanager, contextmanager
from typing import Any, Callable, Iterable, Iterator, Literal, TypedDict
from urllib.parse import urlsplit, urlunsplit

from ciao import job_runs
from ciao.config import SHARED_BRAIN_NAME_PATTERN, SharedBrainLink, brain_settings_changes
from ciao.git_proc import EXACT_BYTES, GIT_TIMEOUT_DETAIL, git_output_line, run_git, run_git_sync_bounded
from ciao.os_support import folder_io
from ciao.os_support.files import open_fd
from ciao.os_support.locks import await_exclusive, lock_exclusive
from ciao.os_support.private import (
    is_private_descriptor_strict,
    make_private_dir,
)
from ciao.os_support.child_env import child_env
from ciao.os_support.folder_io import directory_registration_identity, open_linked_chain, revalidate_chain
from ciao.redact import redact_text

logger = logging.getLogger(__name__)

UPDATE_INTERVAL_S = 1800
FIRST_UPDATE_DELAY_S = 60
FETCH_TIMEOUT_S = 60.0
GIT_TIMEOUT_S = 5.0
_FETCH_STAMP = "ciaobot-fetch"
_STAGED_REF = "refs/heads/ciao-incoming"
MAX_REASON_CHARS = 300
MAX_CONFIG_BYTES = 64 * 1024
MAX_BRAINS_PER_WORKSPACE = 5
MAX_BRAINS_PER_PASS = 20
NAME_PATTERN = SHARED_BRAIN_NAME_PATTERN
OPERATOR_ONLY_KEYS = ("shared_brains",)

Outcome = Literal["updated", "up_to_date", "skipped", "failed"]

_NAME_RE = re.compile(NAME_PATTERN)
#: Prepended to every git call here. ``core.hooksPath`` points at the null device
#: so a checkout's own hooks never run; the credential helper is emptied so no
#: helper from the checkout's config runs; maintenance and gc never start; only
#: https and ssh transports are allowed, so ext::, fd:: and file:// never run.
_HARDEN: tuple[str, ...] = (
    "-c", "protocol.ext.allow=never",
    "-c", "protocol.allow=never",
    "-c", "protocol.https.allow=always",
    "-c", "protocol.ssh.allow=always",
    "-c", "core.fsmonitor=false",
    "-c", f"core.hooksPath={os.devnull}",
    "-c", "maintenance.auto=false",
    "-c", "gc.auto=0",
    "-c", "credential.helper=",
)
#: The only settings a folder's own config (local or worktree scope) may hold.
#: Anything else can run a program, redirect a URL or read more config on git's
#: behalf, and the folder is refused. Exact-case keys: git keeps subsection case,
#: so ``remote.ORIGIN.url`` is a different remote and is refused.
_SAFE_PLAIN = frozenset({
    "core.repositoryformatversion", "core.filemode", "core.bare", "core.logallrefupdates",
    "core.ignorecase", "core.precomposeunicode", "core.symlinks",
    "fetch.prune",
    "extensions.worktreeconfig", "extensions.objectformat", "extensions.refstorage",
})
_ORIGIN_FETCH = "+refs/heads/*:refs/remotes/origin/*"
_WORKTREE_CONFIG_KEY = "extensions.worktreeconfig"
_BRANCH_KEY_RE = re.compile(r"branch\..+\.(remote|merge)")

_locks: dict[str, asyncio.Lock] = {}
_last_update: dict[str, dict[str, Any]] = {}
_pending: dict[str, asyncio.Task[Any]] = {}
_cursor = 0
_updates_closed = False
_update_loop_task: asyncio.Task[None] | None = None
_shutdown_task: asyncio.Task[None] | None = None


def _git_env(folder: Path) -> dict[str, str]:
    """Child environment for git on a shared brain.

    Every inherited ``GIT_*`` variable is dropped first (GIT_DIR, GIT_WORK_TREE,
    GIT_CONFIG_*, ...): they would point git at another repository or config.
    ``GIT_CEILING_DIRECTORIES`` stops discovery at the folder's parent, so a
    folder whose own ``.git`` is gone is not read as part of a parent repository.
    ``GIT_SSH_COMMAND`` outranks a checkout's ``core.sshCommand``; prompts are off.
    """
    env = child_env()
    for name in [key for key in env if key.startswith("GIT_")]:
        del env[name]
    env["GIT_CEILING_DIRECTORIES"] = str(folder.parent)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_SSH_COMMAND"] = "ssh -o BatchMode=yes"
    env["GIT_ASKPASS"] = ""
    env.pop("SSH_ASKPASS", None)
    return env


def _reviewed_git_env(folder: Path) -> dict[str, str]:
    """Use the reviewed endpoint, without inherited Git redirects or SSH aliases."""
    return {
        **_git_env(folder),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_SSH_COMMAND": f"ssh -F {os.devnull} -o BatchMode=yes",
    }


def _git(path: Path, *args: str) -> tuple[int, str]:
    """(returncode, stdout) of a quick sync git call; (1, "") on spawn failure or timeout."""
    try:
        proc = subprocess.run(
            ["git", *EXACT_BYTES, *_HARDEN, "-C", str(path), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            stdin=subprocess.DEVNULL,
            env=_git_env(path),
            timeout=GIT_TIMEOUT_S,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return 1, ""
    return proc.returncode, proc.stdout


async def _git_async(
    folder: Path, *args: str, timeout: float = GIT_TIMEOUT_S, env: dict[str, str] | None = None,
) -> tuple[int, str, str]:
    if env is None:
        env = {**_reviewed_git_env(folder), "GIT_ALLOW_PROTOCOL": "", "GIT_NO_REPLACE_OBJECTS": "1"}
    return await run_git(
        folder, *_HARDEN, *args, timeout=timeout, env=env,
    )


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


_SCP_RE = re.compile(r"(?:[^@/\\:\s]+@)?[^@/\\:\s]+:[^\s]+")


def canonical_identity(remote_url: str) -> str:
    """``host/owner/repo`` for a remote address; the same repository gives the same string.

    Only ``https://``, ``ssh://`` and scp-like ``[user@]host:path`` are accepted.
    Anything with ``::`` (remote helpers such as ext:: and fd::), any other
    scheme (file://, http://, git://) and a bare local path are refused.
    """
    text = remote_url.strip()
    if not text:
        raise ValueError("shared brain has no remote called origin")
    shown = redact_text(text)
    if "::" in text:
        raise ValueError(f"unsupported remote address: {shown}")
    lowered = text.lower()
    if "://" in lowered:
        scheme, _, rest = lowered.partition("://")
        if scheme not in ("https", "ssh"):
            raise ValueError(f"unsupported remote address: {shown}")
        authority, _, path = rest.partition("/")
        host = authority.rsplit("@", 1)[-1]
    else:
        if not _SCP_RE.fullmatch(lowered):
            raise ValueError(f"unsupported remote address: {shown}")
        rest = lowered.rsplit("@", 1)[-1]
        host, _, path = rest.partition(":")
    path = path.rstrip("/")
    if path.endswith(".git"):
        path = path[: -len(".git")]
    path = path.strip("/")
    if not host or not path:
        raise ValueError(f"unrecognised remote address: {shown}")
    return f"{host}/{path}"


def overlaps_protected(config: Any, path: str) -> bool:
    """True when ``path`` (after following symlinks) is, holds, or sits inside the
    install, a vault or the runtime directory. Pure path arithmetic, no git call."""
    target = Path(os.path.realpath(path))
    protected = [Path(config.workspace_root), Path(config.state_path).parent]
    for name in config.workspace_names():
        try:
            protected.append(Path(config.workspace_vault_root(name)))
        except ValueError:
            continue
    for root in protected:
        root = root.resolve()
        if target == root or target.is_relative_to(root) or root.is_relative_to(target):
            return True
    return False


def _brain_paths(path: str) -> set[tuple[str, ...]]:
    # Check the stored location too: a moved child must not expose its old
    # location through a still-registered parent.
    return {
        tuple(unicodedata.normalize("NFC", part.casefold()) for part in Path(p).parts)
        for p in (os.path.normpath(path), os.path.realpath(path))
    }


def nested_brain_paths(path: str, others: Iterable[str]) -> bool:
    """Strict ancestry only: the same root may be registered in several workspaces."""
    targets = _brain_paths(path)
    return any(
        len(a) != len(b) and (a[:len(b)] == b or b[:len(a)] == a)
        for other in others if other != path
        for b in _brain_paths(other) for a in targets
    )


def _registered_paths(config: Any, exclude: str | None = None) -> Iterator[str]:
    for name, record in getattr(config, "workspaces", {}).items():
        if name != exclude:
            for link in getattr(record, "shared_brains", ()):
                yield link.path


def nested_brain_problem(config: Any, link: SharedBrainLink) -> str:
    """Block both sides of a legacy overlap, including paused or project-only links."""
    return "nested_brain" if nested_brain_paths(link.path, _registered_paths(config)) else ""


def probe_folder(path: str) -> None:
    """Raise ``OSError`` unless the folder can be listed, within the open time limit."""
    folder_io.bounded(path, lambda: os.scandir(path).close(), folder_io.FOLDER_OPEN_TIMEOUT_S)


def validate_folder_path(config: Any, raw: str) -> str:
    """Resolve an accessible ordinary folder outside every protected root."""
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise ValueError("Shared brain path contains a control character")
    expanded = os.path.expanduser(raw)
    if not expanded or not os.path.isabs(expanded):
        raise ValueError("Shared brain folder path must be absolute")
    resolved = os.path.realpath(expanded)
    if not os.path.isdir(resolved):
        raise ValueError(f"Shared brain folder does not exist: {resolved}")
    if not os.access(resolved, os.R_OK | os.X_OK):
        raise ValueError(f"Shared brain folder is not accessible: {resolved}")
    try:
        probe_folder(resolved)
    except OSError as exc:
        raise ValueError(f"Shared brain folder is not accessible: {resolved}") from exc
    if overlaps_protected(config, resolved):
        raise ValueError(
            f"Shared brain folder must be outside the Ciaobot install and its vaults: {resolved}"
        )
    return resolved


def _read_config(parent: int, name: str) -> bytes | None:
    info = folder_io.stat_entry(parent, name)
    if info is None:
        return None
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
            or info.st_size > MAX_CONFIG_BYTES or folder_io.is_dataless(info)):
        raise ValueError("Git configuration cannot be read safely")
    raw, opened = folder_io.read_regular(parent, name, MAX_CONFIG_BYTES + 1)
    if (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino) or len(raw) > MAX_CONFIG_BYTES:
        raise ValueError("Git configuration changed while opening")
    return raw


def _query_config(raw: bytes, *query: str) -> bytes:
    # Let Git parse only the checked bytes, with includes off and no repository discovery.
    with tempfile.TemporaryFile() as snapshot:
        snapshot.write(raw)
        snapshot.seek(0)
        result = run_git_sync_bounded(
            Path("/"), "config", "--file", "-", "--null", "--no-includes", *query,
            timeout=GIT_TIMEOUT_S, max_output=MAX_CONFIG_BYTES, env=_reviewed_git_env(Path("/")),
            stdin=snapshot.fileno(),
        )
    if result.returncode or result.truncated or (result.stdout and not result.stdout.endswith(b"\0")):
        raise ValueError("Git configuration cannot be read safely")
    return result.stdout


def _parse_config(raw: bytes) -> list[tuple[str, str]]:
    entries = []
    for entry in _query_config(raw, "--list").decode("utf-8").split("\0")[:-1]:
        key, _, value = entry.partition("\n")
        entries.append((key, value))
    return entries


def _config_entries(read: Callable[[str], bytes | None]) -> list[tuple[str, str]]:
    """Interpret the same active, bounded config files for graph and update."""
    main = read("config")
    if main is None:
        raise ValueError("Git configuration is missing")
    entries = _parse_config(main)
    count = sum(key == _WORKTREE_CONFIG_KEY for key, _ in entries)
    if not count:
        return entries
    if count != 1:
        raise ValueError("Git worktree configuration is ambiguous")
    # --list alone loses the distinction between a bare key and an explicit
    # empty value. Let Git apply its boolean semantics to the same snapshot.
    enabled = _query_config(main, "--type=bool", "--get-all", _WORKTREE_CONFIG_KEY)
    if enabled == b"false\0":
        return entries
    if enabled != b"true\0":
        raise ValueError("Git worktree configuration cannot be read safely")
    supplemental = read("config.worktree")
    if supplemental is not None:
        extra = _parse_config(supplemental)
        if any(key == _WORKTREE_CONFIG_KEY for key, _ in extra):
            raise ValueError("Git worktree configuration is ambiguous")
        entries += extra
    return entries


def _own_entries(folder: Path) -> list[tuple[str, str]]:
    """Read only the selected checkout's own configuration files."""
    _require_own_git_dir(str(folder))
    parts = (*folder.parts[1:], ".git", ".")
    fd, chain = folder_io.open_linked_chain(parts)
    try:
        if folder_io.stat_entry(fd, "commondir") is not None:
            raise ValueError("Automatic updates need a standalone Git checkout")
        local = _config_entries(lambda name: _read_config(fd, name))
        folder_io.revalidate_chain("/", parts, chain)
        return local
    finally:
        os.close(fd)


def _vetted_entries(folder: Path) -> list[tuple[str, str]]:
    entries = _own_entries(folder)
    if (key := _first_unsafe_key(entries)) is not None:
        raise ValueError(_refusal_message(key))
    return entries


def _entry_allowed(key: str, value: str) -> bool:
    if key in {"remote.origin.url", "remote.origin.pushurl"}:
        # Their values are checked against the fenced origin observation, not
        # here. A divergent push URL must be visible so publish can refuse it,
        # not hidden behind a generic unsafe-config refusal.
        return True
    if key == "remote.origin.fetch":
        return value == _ORIGIN_FETCH
    return key in _SAFE_PLAIN or _BRANCH_KEY_RE.fullmatch(key) is not None


def _first_unsafe_key(entries: list[tuple[str, str]]) -> str | None:
    """The first of the folder's own settings outside the allowlist, or None."""
    for key, value in entries:
        if not _entry_allowed(key, value):
            return key
    return None


def _origin_from_listing(entries: list[tuple[str, str]]) -> str:
    """The folder's own ``remote.origin.url``, or "" when missing or ambiguous."""
    urls = [value for key, value in entries if key == "remote.origin.url"]
    return urls[0] if len(urls) == 1 else ""


def _safe_identity(url: str) -> str:
    try:
        return canonical_identity(url)
    except ValueError:
        return ""


def _branch_remote_ok(entries: list[tuple[str, str]], branch: str) -> bool:
    """A branch whose remote is set must fetch from ``origin`` and nothing else."""
    return all(value == "origin" for key, value in entries if key == f"branch.{branch}.remote")


def _refusal_message(key: str) -> str:
    return (
        "this folder's git settings can run programs; use a fresh clone "
        f"(refused setting: {redact_text(key)})"
    )


def _require_own_git_dir(path: str) -> None:
    """A linked worktree or submodule keeps ``.git`` as a pointer file; refuse it."""
    marker = Path(path) / ".git"
    if marker.is_symlink() or not marker.is_dir():
        raise ValueError("this folder is a linked worktree or submodule; use a fresh clone")


def _link_origin(path: str) -> str:
    """Vet a new link's own config and return its origin URL (``ValueError`` on refusal)."""
    entries = _vetted_entries(Path(path))
    for push_url in (
        value for key, value in entries if key == "remote.origin.pushurl"
    ):
        try:
            canonical_identity(push_url)
        except ValueError as exc:
            raise ValueError("remote.origin.pushurl must be an https, ssh or scp address") from exc
    return _origin_from_listing(entries)


def _checkout_origin(path: str) -> str:
    origin = _link_origin(path)
    code, top = _git(Path(path), "rev-parse", "--show-toplevel")
    if code or not _is_own_checkout(Path(path), top):
        raise ValueError("Automatic updates need the root of a Git checkout")
    return origin


def git_config_matches(
    link: SharedBrainLink, read: Callable[[str], bytes | None],
) -> bool:
    """Check the exact approved origin from an already fenced metadata reader."""
    if link.sync_approval is None:
        return False
    entries = _config_entries(read)
    return _first_unsafe_key(entries) is None and _origin_matches(link, _origin_from_listing(entries))


def _derived_name(identity: str, taken: set[str]) -> str:
    repo = identity.rsplit("/", 1)[-1]
    base = re.sub(r"[^a-z0-9-]+", "-", repo).strip("-")[:32].strip("-") or "brain"
    candidate, n = base, 2
    while candidate in taken:
        suffix = f"-{n}"
        candidate = f"{base[: 32 - len(suffix)].rstrip('-')}{suffix}"
        n += 1
    return candidate


class SyncPreview(TypedDict):
    origin: str
    approval: str


class LinkPreview(TypedDict):
    path: str
    name: str
    kind: Literal["folder", "git", "git_metadata"]
    sync: SyncPreview | None
    sync_unavailable: str


def _sync_approval(path: str, origin: str) -> str:
    return hashlib.sha256(os.fsencode(path) + b"\0" + origin.encode()).hexdigest()


def _origin_matches(link: SharedBrainLink, origin: str) -> bool:
    return (
        _safe_identity(origin) == link.identity
        and (link.sync_approval is None or _sync_approval(link.path, origin) == link.sync_approval)
    )


def _reviewed_destination(origin: str) -> str:
    """The actual configured transport, host, port and case-sensitive path."""
    if any(not char.isprintable() or char.isspace() for char in origin) or any(c in origin for c in "?#\\"):
        raise ValueError("Automatic updates need an origin without spaces, queries or fragments")
    try:
        canonical_identity(origin)
        if "://" not in origin:
            host, _, path = origin.partition(":")
            return f"{host.rsplit('@', 1)[-1]}:{path}"
        parts = urlsplit(origin)
        _ = parts.port  # malformed host or port must not produce a preview
        if not parts.hostname or not parts.path or parts.path == "/":
            raise ValueError
        return urlunsplit((parts.scheme, parts.netloc.rsplit("@", 1)[-1], parts.path, "", ""))
    except ValueError:
        raise ValueError("Automatic updates need a valid HTTPS or SSH origin") from None


def _folder_name(path: str, taken: set[str]) -> str:
    name = Path(path).name
    ascii_name = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode().lower()
    if not re.search(r"[a-z0-9]", ascii_name):
        ascii_name = f"brain-{hashlib.sha256(os.fsencode(name)).hexdigest()[:8]}"
    return _derived_name(ascii_name, taken)


def preview_link(config: Any, raw: str, existing: list[SharedBrainLink]) -> LinkPreview:
    """Detect the selected folder and derive its name without linking or fetching."""
    path = validate_folder_path(config, raw)
    if nested_brain_paths(path, [*_registered_paths(config), *(link.path for link in existing)]):
        raise ValueError("Shared brain folders cannot be nested")
    if any(os.path.realpath(link.path) == path for link in existing):
        raise ValueError("This folder is already linked")
    if len(existing) >= MAX_BRAINS_PER_WORKSPACE:
        raise ValueError(f"A workspace can link at most {MAX_BRAINS_PER_WORKSPACE} shared brains")
    preview: LinkPreview = {
        "path": path,
        "name": _folder_name(path, {link.name for link in existing}),
        "kind": "folder",
        "sync": None,
        "sync_unavailable": "",
    }
    marker = Path(path) / ".git"
    if not marker.exists() and not marker.is_symlink():
        return preview
    from ciao.workspaces import WorkspaceRegistryConflict, persisted_shared_links, workspace_registry_claim

    try:
        with checkout_claims_nowait([path], config), workspace_registry_claim(config) as owner:
            if owner.current != getattr(config, "_workspace_registry_bytes", None):
                raise WorkspaceRegistryConflict("Workspace registry changed; try again")
            if conflicts_with_link_kind(config, "", path, "git") or (
                owner.current is not None and any(
                    row.get("kind", "git") == "folder" for _, row in persisted_shared_links(owner.current, path)
                )
            ):
                raise ValueError("This path is already registered for local access only")
            preview["kind"] = "git_metadata"
            origin = _checkout_origin(path)
            preview["kind"] = "git"
            destination = _reviewed_destination(origin)
            identity = canonical_identity(origin)
            if any(link.kind == "git" and link.identity == identity for link in existing):
                raise ValueError("This repository already has a Git link in this workspace")
            preview["sync"] = {"origin": destination, "approval": _sync_approval(path, origin)}
    except (ValueError, WorkspaceRegistryConflict) as exc:
        preview["sync_unavailable"] = str(exc)
    return preview


def conflicts_with_link_kind(config: Any, workspace: str, path: str, kind: str) -> bool:
    key = os.path.realpath(path)
    return any(
        link.kind != kind and os.path.realpath(link.path) == key
        for name, record in getattr(config, "workspaces", {}).items() if name != workspace
        for link in getattr(record, "shared_brains", ())
    )


def _push_origin(link: SharedBrainLink, config: Any) -> str:
    """Credential-free reviewed destination, including before the operator opts in."""
    if (link.kind != "git" or not link.sync_approval
            or link.directory_identity is None or link_problem(config, link)):
        return ""
    parts = (*Path(link.path).parts[1:], ".")
    try:
        fd, chain = open_linked_chain(parts)
        try:
            if directory_registration_identity(fd) != link.directory_identity:
                return ""
            entries = _vetted_entries(Path(link.path))
            origin = _origin_from_listing(entries)
            revalidate_chain("/", parts, chain)
            if not _origin_matches(link, origin) or any(
                value != origin for key, value in entries if key == "remote.origin.pushurl"
            ):
                return ""
            return _reviewed_destination(origin)
        finally:
            os.close(fd)
    except (OSError, ValueError):
        return ""


def git_push_allowed(link: SharedBrainLink, config: Any) -> bool:
    return link.git_push is True and bool(_push_origin(link, config))


def resolve_links(
    config: Any,
    workspace: str,
    raw: list[dict[str, Any]],
    existing: list[SharedBrainLink],
) -> list[SharedBrainLink]:
    """Resolve new links and recheck any retained push opt-in under the checkout claim."""
    if len(raw) > MAX_BRAINS_PER_WORKSPACE:
        raise ValueError(f"A workspace can link at most {MAX_BRAINS_PER_WORKSPACE} shared brains")
    by_path = {os.path.realpath(link.path): link for link in existing}
    names: set[str] = set()
    identities: dict[str, str] = {}
    paths: set[str] = set()
    out: list[SharedBrainLink] = []
    for row in raw:
        changes = brain_settings_changes(row)
        requested = str(row.get("name") or "").strip()
        raw_path = str(row.get("path", ""))
        # Exact, like the Settings row: trimming could resolve to another folder.
        key = os.path.realpath(os.path.expanduser(raw_path))
        kind = row.get("kind")
        if kind is None:
            kind = by_path[key].kind if key in by_path else "folder"
        if kind not in ("git", "folder"):
            raise ValueError("shared brain kind must be 'git' or 'folder'")
        if conflicts_with_link_kind(config, workspace, key, kind):
            raise ValueError("shared brain path is linked with another kind in a different workspace")
        if key in paths:
            raise ValueError(f"Shared brain folder is listed twice: {key}")
        if nested_brain_paths(key, [*paths, *_registered_paths(config, workspace)]):
            raise ValueError("Shared brain folders cannot be nested")
        paths.add(key)
        kept = by_path.get(key)
        if kept is not None:
            if kind != kept.kind:
                raise ValueError(
                    f"Shared brain '{kept.name}' is already linked as {kept.kind}; unlink and add it again to change kind"
                )
            if requested and requested != kept.name:
                raise ValueError(
                    f"Shared brain '{kept.name}' is already linked; remove and add it again to rename it"
                )
            if kept.name in names or kept.identity in identities:
                raise ValueError("retained shared brain name or identity is duplicated")
            names.add(kept.name)
            identities[kept.identity] = kept.name
            if "sync_approval" in row and row["sync_approval"] != kept.sync_approval:
                raise ValueError("Git approval changed; unlink and review the folder again")
            if "enabled" in row:
                changes["enabled"] = row["enabled"]
            # Care locators include the link lifetime. Never revive a receipt
            # when scope changes back, even after interrupted Queue cleanup.
            if "project_ids" in changes and set(changes["project_ids"]) != set(kept.project_ids):
                changes["lifetime_id"] = secrets.token_urlsafe(24)
            edited = replace(kept, **changes) if changes else kept
            if edited.git_push and not git_push_allowed(edited, config):
                if row.get("git_push"):
                    raise ValueError("Git push requires the approved checkout and exact origin")
                edited = replace(edited, git_push=False)
            out.append(edited)
            continue
        path = validate_folder_path(config, raw_path)
        parts = (*Path(path).parts[1:], ".")
        try:
            folder_fd, chain = open_linked_chain(parts)
            try:
                directory_identity = directory_registration_identity(folder_fd)
                approval = None
                if kind == "folder":
                    identity = f"folder:{path}"
                else:
                    origin = _checkout_origin(path)
                    try:
                        identity = canonical_identity(origin)
                    except ValueError as exc:
                        raise ValueError(f"{path}: {exc}") from exc
                    _reviewed_destination(origin)
                    approval = _sync_approval(path, origin)
                    if row.get("sync_approval", approval) != approval:
                        raise ValueError("The folder or Git origin changed; review it before enabling updates")
                revalidate_chain("/", parts, chain)
            finally:
                os.close(folder_fd)
        except OSError as exc:
            raise ValueError("Shared brain directory changed while linking; try again") from exc
        if identity in identities:
            raise ValueError(
                f"{path} is the same repository as shared brain '{identities[identity]}'"
            )
        if requested:
            if not _NAME_RE.match(requested):
                raise ValueError("shared brain name must be 1 to 32 lowercase letters, digits or dashes")
            if requested in names:
                raise ValueError(f"shared brain name '{requested}' is already used in this workspace")
            name = requested
        else:
            name = _derived_name(identity, names)
        names.add(name)
        identities[identity] = name
        link = SharedBrainLink(
            name=name, path=path, identity=identity, kind=kind, enabled=row.get("enabled", True),
            sync_approval=approval,
            directory_identity=directory_identity,
            **changes,
        )
        if link.git_push and ("sync_approval" not in row or not git_push_allowed(link, config)):
            raise ValueError("Git push requires the approved checkout and exact origin")
        out.append(link)
    return out


def fetched_at(path: str) -> str | None:
    """Most recent successful fetch stamp, including Git's own ``FETCH_HEAD``."""
    git_dir = Path(path) / ".git"
    if git_dir.is_symlink() or not git_dir.is_dir():
        return None
    times = []
    for name in (_FETCH_STAMP, "FETCH_HEAD"):
        try:
            info = (git_dir / name).lstat()
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode):
            times.append(info.st_mtime)
    return datetime.fromtimestamp(max(times), UTC).strftime("%Y-%m-%dT%H:%M:%SZ") if times else None


def path_problem(config: Any, path: str) -> str:
    """Why the folder cannot be used right now, or "" (no git call).

    ``path`` is the stored absolute path, not resolved, so a symlink swapped in
    after linking shows up as ``moved``.
    """
    if os.path.islink(path) or os.path.realpath(path) != path:
        return "moved"
    if overlaps_protected(config, path):
        return "outside_install"
    if not os.path.isdir(path):
        return "missing"
    marker = Path(path) / ".git"
    if marker.is_symlink() or not marker.is_dir():
        return "not_a_checkout"  # a pointer file, or no repository of its own
    return ""


def link_problem(config: Any, link: SharedBrainLink) -> str:
    """Current filesystem problem for either kind, without starting Git."""
    if problem := nested_brain_problem(config, link):
        return problem
    if link.kind == "git":
        return path_problem(config, link.path)
    path = link.path
    if os.path.realpath(path) != path or not os.path.isdir(path):
        return "missing" if not os.path.exists(path) else "moved"
    if overlaps_protected(config, path):
        return "outside_install"
    if not os.access(path, os.R_OK | os.X_OK):
        return "inaccessible"
    try:
        probe_folder(path)
    except OSError:
        return "inaccessible"
    return ""


def _is_own_checkout(folder: Path, top: str) -> bool:
    top_path = git_output_line(top)
    return bool(top_path) and os.path.realpath(top_path) == os.path.realpath(folder)


def _initial_state(link: SharedBrainLink) -> dict[str, Any]:
    return {
        **link.settings(),
        "git_push": False,
        "name": link.name,
        "kind": link.kind,
        "enabled": link.enabled,
        "identity": link.identity,
        "path": link.path,
        "origin_changed": False,
        "missing": False,
        "problem": "",
        "branch": "",
        "head": "",
        "head_date": "",
        "dirty": False,
        "upstream": False,
        "fetched_at": None,
        "last_update": _last_update.get(_lock_key(link.path)) if link.kind == "git" else None,
    }


def brain_state(link: SharedBrainLink, config: Any, workspace: str) -> dict[str, Any]:
    """Inspect a registered checkout only while its path and registry are owned."""
    from ciao.workspaces import WorkspaceRegistryConflict, persisted_checkout_links, workspace_registry_claim

    if link.kind == "folder":
        return _brain_state_owned(link, config)
    try:
        with checkout_claims_nowait([link.path], config), workspace_registry_claim(config) as owner:
            if owner.current is None or owner.current != config._workspace_registry_bytes:
                raise WorkspaceRegistryConflict("workspace registry changed")
            matches = persisted_checkout_links(owner.current, link.path)
            if not any(
                name == workspace and _same_registration(row, link)
                for name, row in matches
            ):
                raise WorkspaceRegistryConflict("shared brain link changed")
            return _brain_state_owned(link, config)
    except (OSError, ValueError, WorkspaceRegistryConflict):
        state = _initial_state(link)
        state["problem"] = "registry_unavailable"
        # Nothing was inspected. Settings sends this value back when it saves another
        # brain, and that save rechecks it, so report the choice and not a refusal.
        state["git_push"] = link.git_push
        return state


def _brain_state_owned(link: SharedBrainLink, config: Any) -> dict[str, Any]:
    """Read live status inside the caller's checkout or registry transaction."""
    state = _initial_state(link)
    if link.kind == "folder" or nested_brain_problem(config, link):
        state["problem"] = link_problem(config, link)
        state["missing"] = state["problem"] == "missing"
        return state
    state["fetched_at"] = fetched_at(link.path)
    problem = path_problem(config, link.path)
    if problem:
        state["problem"] = problem
        state["missing"] = problem == "missing"
        return state
    folder = Path(link.path)
    try:
        entries = _vetted_entries(folder)
    except folder_io.FolderUnresponsive:
        state["problem"] = "inaccessible"
        return state
    except (ValueError, OSError):
        state["problem"] = "unsafe_config"
        return state
    code, top = _git(folder, "rev-parse", "--show-toplevel")
    if code != 0 or not _is_own_checkout(folder, top):
        state["problem"] = "not_a_checkout"
        return state
    _code, branch = _git(folder, "branch", "--show-current")
    state["branch"] = branch.strip()
    if not _branch_remote_ok(entries, state["branch"]):
        state["problem"] = "unsafe_config"
        return state
    state["origin_changed"] = not _origin_matches(link, _origin_from_listing(entries))
    if state["origin_changed"]:
        state["problem"] = "origin_changed"
    elif link.sync_approval is None:
        state["problem"] = "approval_needed"
    elif destination := _push_origin(link, config):
        state["push_origin"] = destination
        state["git_push"] = link.git_push
    code, head = _git(folder, "log", "-1", "--format=%h%x00%cs")
    if code == 0 and head.strip():
        sha, _, day = head.strip().partition("\x00")
        state["head"], state["head_date"] = sha, day
    code, status = _git(folder, "--no-optional-locks", "status", "--porcelain", "--untracked-files=no")
    state["dirty"] = code == 0 and bool(status.strip())
    code, _ = _git(folder, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")
    state["upstream"] = code == 0
    return state


def _result(outcome: Outcome, reason: str = "", detail: str = "") -> dict[str, Any]:
    return {
        "outcome": outcome,
        "reason": reason,
        "detail": redact_text(detail)[:MAX_REASON_CHARS],
        "at": _now(),
    }


def _lock_key(path: str) -> str:
    """Absolute path with ``~`` expanded but symlinks NOT followed: a swapped link must show."""
    return os.path.abspath(os.path.expanduser(path))


def _checkout_lock(path: str) -> asyncio.Lock:
    """One in-process lock for every operation that changes a shared checkout."""
    key = _lock_key(path)
    return _locks.setdefault(key, asyncio.Lock())


@contextmanager
def _checkout_descriptor(path: str, config: Any):
    root = Path(config.state_path).parent / "locks" / "shared-brains"
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    make_private_dir(root)
    key = _lock_key(path)
    lock_path = root / (hashlib.sha256(key.encode()).hexdigest() + ".lock")
    fd = open_fd(lock_path, os.O_CREAT | os.O_RDWR, 0o600, follow_symlinks=False)
    try:
        if not is_private_descriptor_strict(fd):
            raise OSError("shared brain lock is not private")
        yield fd
    finally:
        os.close(fd)


@contextmanager
def checkout_claims_nowait(paths, config: Any):
    from ciao.workspaces import WorkspaceRegistryBusy
    with ExitStack() as stack:
        for path in sorted({_lock_key(path) for path in paths}):
            fd = stack.enter_context(_checkout_descriptor(path, config))
            try:
                lock_exclusive(fd, blocking=False)
            except BlockingIOError as exc:
                raise WorkspaceRegistryBusy("shared checkout is busy") from exc
        yield


@asynccontextmanager
async def _checkout_claim(path: str, config: Any):
    """Serialize checkout network and ref changes across engine processes."""
    with _checkout_descriptor(path, config) as fd:
        await await_exclusive(fd)
        yield


async def update_brain(link: SharedBrainLink, config: Any) -> dict[str, Any]:
    """Fetch and fast-forward one linked folder, one case from the matrix (see the issue)."""
    if link.kind != "git":
        return _result("skipped", "folder")
    key = _lock_key(link.path)
    lock = _checkout_lock(key)
    async with lock:
        try:
            async with _checkout_claim(key, config):
                from ciao.workspaces import WorkspaceRegistryConflict, persisted_checkout_links

                owner = None
                try:
                    owner = await _acquire_registry_claimed(config)
                    raw = owner.current
                    if raw != getattr(config, "_workspace_registry_bytes", None):
                        return _result("skipped", "registry_changed")
                    registrations = [
                        candidate
                        for workspace in getattr(config, "workspaces", {}).values()
                        for candidate in getattr(workspace, "shared_brains", ())
                        if candidate.path == link.path and candidate.kind == "git"
                    ]
                    if raw is not None:
                        links = persisted_checkout_links(raw, key)
                        if not any(
                            _same_registration(row, link)
                            for _, row in links
                        ):
                            return _result("skipped", "registry_changed")
                        registrations = [
                            candidate for candidate in registrations
                            if any(_same_registration(row, candidate) for _, row in links)
                        ]
                    if conflicts_with_link_kind(config, "", key, "git"):
                        return _result("skipped", "folder")
                    if nested_brain_problem(config, link):
                        return _result("skipped", "nested_brain")
                except WorkspaceRegistryConflict:
                    return _result("skipped", "registry_busy")
                finally:
                    if owner is not None:
                        owner.close()
                result = await _update_unlocked(config, Path(key), [link, *registrations])
        except folder_io.FolderChanged:
            result = _result("failed", "moved")
        except folder_io.FolderUnresponsive:
            result = _result("failed", "inaccessible")
        except OSError:
            result = _result("failed", "lock_unavailable")
    _last_update[key] = result
    return result


async def _acquire_registry_claimed(config: Any, *, blocking: bool = True):
    """Cancellation-safe ownership acquisition; never leaves an orphan owner."""
    from ciao.workspaces import acquire_workspace_registry

    acquire_task = asyncio.create_task(
        asyncio.to_thread(acquire_workspace_registry, config, blocking=blocking)
    )
    try:
        return await asyncio.shield(acquire_task)
    except asyncio.CancelledError:
        while not acquire_task.done():
            try:
                await asyncio.shield(acquire_task)
            except asyncio.CancelledError:
                continue
            except Exception:
                break
        if not acquire_task.cancelled() and acquire_task.exception() is None:
            acquire_task.result().close()
        raise


def _same_registration(row: dict[str, Any], link: SharedBrainLink) -> bool:
    return (
        row.get("name") == link.name and row.get("identity") == link.identity
        and row.get("lifetime_id", link.lifetime_id) == link.lifetime_id
        and row.get("sync_approval") == link.sync_approval
        and row.get("directory_identity") == (
            list(link.directory_identity) if link.directory_identity is not None else None
        )
    )


@dataclass(frozen=True, slots=True)
class _CheckoutPin:
    folder: Path
    git_fd: int
    chain: list[folder_io.DirectoryIdentity]

    def verify(self) -> None:
        folder_io.revalidate_chain("/", (*self.folder.parts[1:], ".git", "."), self.chain)


@contextmanager
def _pin_checkout(folder: Path) -> Iterator[_CheckoutPin]:
    """Keep the worktree and its Git directory inodes alive across transport."""
    with ExitStack() as cleanup:
        root_fd, chain = folder_io.open_linked_chain((*folder.parts[1:], ".git"))
        cleanup.callback(os.close, root_fd)
        try:
            git_fd = os.open(".git", os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=root_fd)
        except (FileNotFoundError, NotADirectoryError) as exc:
            raise folder_io.FolderChanged("the checkout's Git directory changed") from exc
        cleanup.callback(os.close, git_fd)
        pin = _CheckoutPin(folder, git_fd, [*chain, folder_io.DirectoryIdentity.from_stat(os.fstat(git_fd))])
        pin.verify()
        yield pin


def _stamp_fetch(git_fd: int) -> None:
    stamp = os.open(
        _FETCH_STAMP, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=git_fd,
    )
    try:
        info = os.fstat(stamp)
        if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
            os.utime(stamp)
    finally:
        os.close(stamp)


async def _fetch_reviewed(
    config: Any, pin: _CheckoutPin, origin: str, upstream: str, previous: str,
) -> tuple[int, str, str]:
    """Fetch one branch with trusted metadata, then import its bundle offline."""
    folder = pin.folder
    code, object_format, err = await _git_async(folder, "rev-parse", "--show-object-format")
    object_format = object_format.strip()
    if code or object_format not in ("sha1", "sha256"):
        return code or 1, "", err or "Unknown Git object format"
    with tempfile.TemporaryDirectory(prefix="ciaobot-brain-fetch-") as staging:
        stage = Path(staging).resolve()
        env = _reviewed_git_env(stage)
        code, _, err = await _git_async(
            stage, "init", "--bare", "--template=", f"--object-format={object_format}", env=env,
        )
        if code:
            return code, "", err
        network = {
            **env,
            "GIT_CONFIG_COUNT": "2",
            "GIT_CONFIG_KEY_0": "remote.ciao-reviewed.url",
            "GIT_CONFIG_VALUE_0": origin,
            "GIT_CONFIG_KEY_1": "http.followRedirects",
            "GIT_CONFIG_VALUE_1": "false",
        }
        branch = upstream.removeprefix("refs/remotes/origin/")
        remote_ref = f"refs/heads/{branch}"
        code, advertised, err = await _git_async(
            stage, "ls-remote", "--exit-code", "--refs", "ciao-reviewed", remote_ref,
            timeout=FETCH_TIMEOUT_S, env=network,
        )
        if code:
            return code, "", err
        fetched = previous
        if advertised.strip() != f"{previous}\t{remote_ref}":
            code, _, err = await _git_async(
                stage, "fetch", "--no-tags", "--no-recurse-submodules", "ciao-reviewed",
                f"{remote_ref}:{_STAGED_REF}", timeout=FETCH_TIMEOUT_S, env=network,
            )
            if code:
                return code, "", err
            code, fetched, err = await _git_async(stage, "rev-parse", "--verify", _STAGED_REF, env=env)
            fetched = fetched.strip()
            if code or not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", fetched):
                return code or 1, "", err or "The fetched commit could not be verified"
        bundle = str(stage / "incoming.bundle")
        if fetched != previous:
            code, _, err = await _git_async(
                stage, "bundle", "create", bundle, _STAGED_REF, timeout=FETCH_TIMEOUT_S, env=env,
            )
            if code:
                return code, "", err

        # The checkout was not involved in transport. Recheck local policy
        # before any import; a change during the fetch must not write to it.
        pin.verify()
        try:
            if path_problem(config, str(folder)) or _origin_from_listing(
                await asyncio.to_thread(_vetted_entries, folder),
            ) != origin:
                return 1, "", "The checkout or its origin changed during the fetch"
        except (ValueError, OSError):
            return 1, "", "The checkout settings changed during the fetch"
        if fetched != previous:
            pin.verify()
            code, _, err = await _git_async(
                folder, "bundle", "unbundle", bundle, timeout=FETCH_TIMEOUT_S,
            )
            if code:
                return code, "", err
            pin.verify()
            code, _, err = await _git_async(
                folder, "update-ref", "--no-deref", upstream, fetched, previous,
            )
            if code:
                return code, "", err
        pin.verify()
        try:
            _stamp_fetch(pin.git_fd)
        except OSError:
            logger.warning("Could not record a shared brain's fetch time")
        return 0, fetched, ""


async def _update_unlocked(
    config: Any, folder: Path, registrations: list[SharedBrainLink],
) -> dict[str, Any]:
    if not folder.is_dir():
        return _result("failed", "missing")
    problem = path_problem(config, str(folder))
    if problem:
        return _result("failed", problem)
    # A slow open waits here, off the event loop; the pin then opens at once.
    await asyncio.to_thread(probe_folder, str(folder))
    with _pin_checkout(folder) as pin:
        return await _update_pinned(config, pin, registrations)


async def _update_pinned(
    config: Any, pin: _CheckoutPin, registrations: list[SharedBrainLink],
) -> dict[str, Any]:
    folder = pin.folder
    try:
        entries = await asyncio.to_thread(_vetted_entries, folder)
    except folder_io.FolderUnresponsive:
        return _result("failed", "inaccessible")
    except (ValueError, OSError):
        return _result("failed", "unsafe_config")
    origin = _origin_from_listing(entries)
    matching = [link for link in registrations if _origin_matches(link, origin)]
    if not matching:
        return _result("failed", "origin_changed")
    if not any(link.sync_approval is not None for link in matching):
        return _result("skipped", "approval_needed")
    code, top, _ = await _git_async(folder, "rev-parse", "--show-toplevel")
    if code != 0 or not _is_own_checkout(folder, top):
        return _result("failed", "not_a_checkout")
    code, branch, _ = await _git_async(folder, "branch", "--show-current")
    if code != 0 or not branch.strip():
        return _result("skipped", "detached")
    if not _branch_remote_ok(entries, branch.strip()):
        return _result("failed", "unsafe_config")
    code, upstream, _ = await _git_async(
        folder, "rev-parse", "--symbolic-full-name", "@{u}"
    )
    upstream = git_output_line(upstream)
    if code or not upstream.startswith("refs/remotes/origin/") or not upstream.removeprefix("refs/remotes/origin/"):
        return _result("skipped", "no_upstream")
    code, previous, _ = await _git_async(folder, "rev-parse", "--verify", upstream)
    previous = previous.strip()
    if code or not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", previous):
        return _result("skipped", "no_upstream")
    pin.verify()
    code, fetched, err = await _fetch_reviewed(config, pin, origin, upstream, previous)
    if code == -1 and err == GIT_TIMEOUT_DETAIL:
        return _result("failed", "timeout", err)
    if code != 0:
        return _result("failed", "fetch_failed", err)
    code, counts, err = await _git_async(
        folder, "rev-list", "--left-right", "--count", f"HEAD...{fetched}"
    )
    parts = counts.split()
    if code != 0 or len(parts) != 2:
        return _result("failed", "fetch_failed", err)
    ahead, behind = int(parts[0]), int(parts[1])
    if behind == 0:
        return _result("up_to_date")
    if ahead > 0:
        return _result("failed", "diverged")
    code, status, _ = await _git_async(
        folder, "--no-optional-locks", "status", "--porcelain", "--untracked-files=no"
    )
    if code != 0 or status.strip():
        return _result("skipped", "local_changes")
    code, current_branch, _ = await _git_async(folder, "branch", "--show-current")
    if code or current_branch != branch:
        return _result("skipped", "branch_changed")
    code, current_upstream, _ = await _git_async(folder, "rev-parse", "--symbolic-full-name", "@{u}")
    if code or git_output_line(current_upstream) != upstream:
        return _result("skipped", "branch_changed")
    pin.verify()
    code, _, err = await _git_async(folder, "merge", "--ff-only", "--no-overwrite-ignore", fetched)
    if code != 0:
        return _result("failed", "merge_failed", err)
    return _result("updated")


def schedule_update(link: SharedBrainLink, config: Any) -> None:
    """Start one background update for ``link`` unless one is already pending."""
    if link.kind != "git" or _updates_closed:
        return
    key = _lock_key(link.path)
    if key in _pending:
        return
    task = asyncio.create_task(update_brain(link, config))
    _pending[key] = task
    task.add_done_callback(
        lambda done: _pending.pop(key, None) if _pending.get(key) is done else None
    )


async def _run_pass(config: Any, links: list[SharedBrainLink]) -> dict[str, int]:
    """Update each link once, one after another; a failure counts and moves on."""
    counts: dict[str, int] = {}
    for link in links:
        try:
            outcome = (await update_brain(link, config))["outcome"]
        except Exception:
            logger.exception("Shared brain update failed")
            outcome = "failed"
        counts[outcome] = counts.get(outcome, 0) + 1
    return counts


def _linked_links(config: Any) -> list[SharedBrainLink]:
    """One link per distinct path; links into the install or a vault are kept but not updated."""
    seen: dict[str, SharedBrainLink] = {}
    for workspace in getattr(config, "workspaces", {}).values():
        for link in getattr(workspace, "shared_brains", []):
            if link.kind == "git" and not overlaps_protected(config, link.path):
                seen.setdefault(link.path, link)
    return list(seen.values())


def _forget_unlinked(keep: set[str]) -> None:
    """Drop lock and result entries for folders no workspace links any more.

    A lock that is held belongs to a running update and stays.
    """
    for key in [k for k in _locks if k not in keep and not _locks[k].locked()]:
        _locks.pop(key, None)
    for key in [k for k in _last_update if k not in keep]:
        _last_update.pop(key, None)


def _next_batch(links: list[SharedBrainLink]) -> list[SharedBrainLink]:
    """Up to MAX_BRAINS_PER_PASS links, continuing where the last pass stopped."""
    global _cursor
    if not links:
        return []
    _cursor %= len(links)
    count = min(MAX_BRAINS_PER_PASS, len(links))
    batch = [links[(_cursor + i) % len(links)] for i in range(count)]
    _cursor = (_cursor + count) % len(links)
    return batch


async def update_loop(config: Any) -> None:
    """Background loop: every UPDATE_INTERVAL_S, update the linked folders once each."""
    await asyncio.sleep(FIRST_UPDATE_DELAY_S)
    while True:
        try:
            async with job_runs.track(
                "shared_brain_update", "Shared brain update", category="system",
            ) as run:
                links = _linked_links(config)
                _forget_unlinked({_lock_key(link.path) for link in links})
                counts = await _run_pass(config, _next_batch(links))
                run.extra["outcomes"] = counts
        except asyncio.CancelledError:
            break
        except Exception:
            logger.exception("Shared brain update loop failed")
        await asyncio.sleep(UPDATE_INTERVAL_S)


def start_update_loop(config: Any) -> asyncio.Task[None]:
    """Start and retain the engine's periodic shared brain updater."""
    global _update_loop_task
    if _updates_closed:
        raise RuntimeError("shared brain updates are shut down")
    if _update_loop_task is None or _update_loop_task.done():
        _update_loop_task = asyncio.create_task(update_loop(config))
    return _update_loop_task


def begin_update_lifecycle() -> None:
    """Open update admission for a new server lifetime after its predecessor drained."""
    global _updates_closed, _update_loop_task, _shutdown_task
    if not _updates_closed:
        return
    if _shutdown_task is None or not _shutdown_task.done():
        raise RuntimeError("previous shared brain updates are still shutting down")
    _shutdown_task.result()
    if any(not task.done() for task in _pending.values()):
        raise RuntimeError("previous shared brain updates are still running")
    if _update_loop_task is not None and not _update_loop_task.done():
        raise RuntimeError("previous shared brain update loop is still running")
    _pending.clear()
    _update_loop_task = None
    _shutdown_task = None
    _updates_closed = False


async def shutdown_updates() -> None:
    """Close update admission, then cancel and await every owned update task."""
    global _updates_closed, _shutdown_task
    _updates_closed = True
    if _shutdown_task is None:
        tasks = set(_pending.values())
        if _update_loop_task is not None:
            tasks.add(_update_loop_task)

        async def cancel_and_wait() -> None:
            for task in tasks:
                if not task.done():
                    task.cancel()
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)

        _shutdown_task = asyncio.create_task(cancel_and_wait())
    cancelled = False
    while True:
        try:
            await asyncio.shield(_shutdown_task)
            break
        except asyncio.CancelledError:
            cancelled = True
            if _shutdown_task.done():
                break
    _shutdown_task.result()
    if cancelled:
        raise asyncio.CancelledError
