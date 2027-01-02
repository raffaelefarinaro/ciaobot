"""Publish one reviewed note and reconcile Git metadata without rewriting working files."""

from __future__ import annotations

import asyncio
import hashlib
import os
import re
import tempfile
from collections.abc import Awaitable, Callable
from contextlib import ExitStack
from pathlib import Path

from ciao import shared_brain as sb
from ciao import shared_brain_graph as graph
from ciao import vault_index
from ciao.config import CiaoConfig, SharedBrainLink
from ciao.fts_search import ConnectedRegistration, ConnectedWorkspaceChanged
from ciao.git_proc import EXACT_BYTES, run_git_bounded
from ciao.local_session import scan_file_for_secrets
from ciao.os_support.folder_io import stat_entry
from ciao.redact import redact_text
from ciao.workspaces import WorkspaceRegistryConflict, persisted_checkout_links

_LIMIT = 1024 * 1024
_CONFLICT = "Conflicting note or upstream history. Human review required; nothing pushed."
_CHANGED = "Brain registration, checkout or note changed. Review and retry."


class BrainPushUnconfirmed(ValueError):
    """The remote may have accepted the commit before transport was lost."""


class BrainGitConflict(ValueError):
    """Safe to surface in the attended tool; never includes Git output or note data."""

    def __init__(self, message: str = _CONFLICT) -> None:
        super().__init__(message)


class BrainLocalCommits(BrainGitConflict):
    """The checkout's history is not on the remote, so no single note can be published."""

    def __init__(self) -> None:
        super().__init__("Local commits are not on the remote. Human review required; nothing pushed.")


def _snapshot(
    config: CiaoConfig, link: SharedBrainLink, path: Path, digest: str,
) -> tuple[str, bytes]:
    registration = ConnectedRegistration.capture(Path(config.state_path).parent)
    workspace = next((
        ws for ws in config.workspaces.values()
        if any(item == link and item.lifetime_id == link.lifetime_id for item in ws.shared_brains)
    ), None)
    if workspace is None or sb.link_problem(config, link):
        raise ValueError(_CHANGED)
    with graph.open_registered_brain(config, workspace, registration, link) as root, ExitStack() as stack:
        rules = graph.read_ignore_rules(root)
        if rules.matches(path) or any(rules.matches(p, is_directory=True) for p in path.parents if p.parts):
            raise ValueError("Ignored notes cannot be published.")
        directory = root
        for name in path.parts[:-1]:
            directory = directory.child(name, os.stat(name, dir_fd=directory.fd, follow_symlinks=False))
            stack.callback(os.close, directory.fd)
        info = os.stat(path.name, dir_fd=directory.fd, follow_symlinks=False)
        raw = directory.read(path.name, info, _LIMIT)
        if hashlib.sha256(raw).hexdigest() != digest or b"\0" in raw:
            raise ValueError(_CHANGED)
        raw.decode("utf-8")
        entries = sb._vetted_entries(Path(link.path))
        origin = sb._origin_from_listing(entries)
        sb._reviewed_destination(origin)
        if not sb._origin_matches(link, origin) or any(
            key == "remote.origin.pushurl" and value != origin for key, value in entries
        ):
            raise ValueError(_CHANGED)
    return origin, raw


async def _git(
    folder: Path, *args: str, origin: str = "", error: str = "Git check failed; nothing pushed.",
    stdin: bytes | None = None,
) -> bytes:
    env = {
        **sb._reviewed_git_env(folder), "GIT_NO_REPLACE_OBJECTS": "1",
        "GIT_LITERAL_PATHSPECS": "1", "GIT_ALLOW_PROTOCOL": "https:ssh" if origin else "",
    }
    if origin:
        env.update(
            GIT_CONFIG_COUNT="2", GIT_CONFIG_KEY_0="remote.reviewed.url", GIT_CONFIG_VALUE_0=origin,
            GIT_CONFIG_KEY_1="http.followRedirects", GIT_CONFIG_VALUE_1="false",
        )
    result = await run_git_bounded(
        folder, *EXACT_BYTES, *sb._HARDEN, "--no-optional-locks", *args, env=env, stdin=stdin,
        timeout=sb.FETCH_TIMEOUT_S if origin else sb.GIT_TIMEOUT_S, max_output=_LIMIT,
    )
    if result.returncode or result.truncated or result.output_limited:
        if error == _CONFLICT:
            raise BrainGitConflict()
        raise ValueError(error)
    return result.stdout


async def _checkout(folder: Path, path: str) -> tuple[str, str, str]:
    branch = (await _git(folder, "symbolic-ref", "HEAD")).decode().rstrip("\n")
    upstream = (await _git(folder, "rev-parse", "--symbolic-full-name", "@{u}")).decode().rstrip("\n")
    name = branch.removeprefix("refs/heads/")
    if name == branch or upstream != f"refs/remotes/origin/{name}":
        raise ValueError("A same-name origin tracking branch is required.")
    head = (await _git(folder, "rev-parse", "--verify", "HEAD")).decode().strip()
    tracking = (await _git(folder, "rev-parse", "--verify", upstream)).decode().strip()
    if not all(re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}", oid) for oid in (head, tracking)):
        raise ValueError(_CHANGED)
    await _git(folder, "diff-index", "--quiet", "--cached", head, "--", path,
               error="Unstage the selected note and resolve any conflicts before publishing.")
    status = await _git(folder, "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", path)
    if status != path.encode() + b"\0":
        raise ValueError("Ignored or ambiguous notes cannot be published.")
    return branch, head, tracking


async def _blob(stage: Path, commit: str, path: str) -> bytes | None:
    entry = await _git(stage, "ls-tree", "-z", commit, "--", path)
    if not entry:
        return None
    if not entry.startswith(b"100644 blob "):
        raise BrainGitConflict()
    return await _git(stage, "cat-file", "blob", f"{commit}:{path}")


def _inspect_note(note: Path, raw: bytes) -> None:
    """Inspect the entire candidate, refusing errors and never returning secret text."""
    if len(raw) > _LIMIT or b"\0" in raw:
        raise ValueError("Expected a bounded UTF-8 Markdown note.")
    if re.search(rb"(?m)^(?:<{7}|>{7})(?: |$)", raw):
        raise BrainGitConflict()
    try:
        text = raw.decode("utf-8")
        # The file scanner also checks provider-specific keys, PEM and service
        # accounts. It tolerates unreadable files, so independently verify bytes.
        blocked = (
            note.read_bytes() != raw or redact_text(text) != text
            or re.search(r"(?i)\bbearer[ \t]+\S+", text)
            or scan_file_for_secrets(note)[0]
        )
    except Exception:
        raise ValueError("Could not inspect the note safely. Nothing pushed.") from None
    if blocked:
        raise ValueError("Possible credentials in the note. Review before publishing.")


async def _prepare(
    stage: Path, origin: str, branch: str, head: str, path: str, raw: bytes,
) -> tuple[str, bool] | None:
    fmt = "sha1" if len(head) == 40 else "sha256"
    await _git(stage, "init", "--bare", "--template=", f"--object-format={fmt}")
    note = stage / "local.md"
    note.write_bytes(raw)
    await asyncio.to_thread(_inspect_note, note, raw)
    await _git(stage, "fetch", "--no-tags", "--no-recurse-submodules", "reviewed", branch,
               origin=origin, error="Could not fetch the approved branch; nothing pushed.")
    tip = (await _git(stage, "rev-parse", "--verify", "FETCH_HEAD")).decode().strip()
    # Only the approved remote can supply history, objects or the parent of our commit.
    try:
        await _git(stage, "merge-base", "--is-ancestor", head, tip, error=_CONFLICT)
    except BrainGitConflict as exc:
        raise BrainLocalCommits() from exc
    base = await _blob(stage, head, path)
    remote = await _blob(stage, tip, path)
    if raw == remote:
        return None
    if raw == base:
        raise ValueError("No local note edit to publish. Update the checkout first.")
    if base != remote:
        if base is None or remote is None:
            raise BrainGitConflict()
        (stage / "base").write_bytes(base)
        (stage / "remote").write_bytes(remote)
        await _git(stage, "merge-file", "local.md", "base", "remote", error=_CONFLICT)
        raw = note.read_bytes()
        await asyncio.to_thread(_inspect_note, note, raw)
        if raw == remote:
            return None
    await _git(stage, "read-tree", tip)
    blob = (await _git(stage, "hash-object", "-w", "--stdin", stdin=raw)).decode().strip()
    await _git(stage, "update-index", "--add", "--cacheinfo", "100644", blob, path)
    tree = (await _git(stage, "write-tree")).decode().strip()
    changed = await _git(stage, "diff-tree", "-r", "--no-renames", "--name-only", "-z", tip, tree)
    if changed != path.encode() + b"\0":
        raise BrainGitConflict()
    commit = await _git(
        stage, "-c", "user.name=Ciaobot", "-c", "user.email=ciaobot@localhost",
        "commit-tree", tree, "-p", tip, "-m", "Update shared note",
    )
    return commit.decode().strip(), base != remote


async def _reconcile(
    stage: Path, pin: sb._CheckoutPin, path: str, checkout: tuple[str, str, str],
    commit: str, verify: Callable[[bool], Awaitable[tuple[str, bytes]]],
) -> str:
    """Return a reason to defer, or advance both refs and install the published index.

    Never check out files. Hold Git's index lock across the final checks and ref
    transaction. A concurrent editor can still write, but its bytes always survive.
    """
    branch, head, tracking = checkout
    folder = pin.folder
    changed = await _git(stage, "diff-tree", "-r", "--no-renames", "--name-only", "-z", head, commit)
    if changed != path.encode() + b"\0":
        return "Upstream changed other files."
    await _git(stage, "merge-base", "--is-ancestor", tracking, commit)
    await _git(stage, "update-ref", sb._STAGED_REF, commit)
    bundle = str(stage / "note.bundle")
    await _git(stage, "bundle", "create", bundle, sb._STAGED_REF, f"^{head}")
    await verify(False)
    if await _checkout(folder, path) != checkout:
        return "Branch or tracking ref changed."
    pin.verify()
    await _git(folder, "bundle", "unbundle", bundle)
    pin.verify()
    fd = os.open("index.lock", os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW,
                 0o600, dir_fd=pin.git_fd)

    def own_lock() -> bool:
        return os.path.samestat(os.fstat(fd), os.stat(
            "index.lock", dir_fd=pin.git_fd, follow_symlinks=False,
        ))

    installed = False
    try:
        # Preserve special index states rather than replacing them with a plain index.
        entries = await _git(folder, "ls-files", "--stage", "-v", "-z")
        if any(not row.startswith((b"H 100644 ", b"H 100755 ")) for row in entries.split(b"\0") if row):
            return "Checkout has special index entries."
        status = await _git(folder, "status", "--porcelain=v1", "-z", "--untracked-files=all")
        if status not in (b" M " + path.encode() + b"\0", b"?? " + path.encode() + b"\0"):
            return "Checkout has other changes."
        if await _checkout(folder, path) != checkout:
            return "Branch or tracking ref changed."
        # read-tree + update-index + write-tree in _prepare produced exactly this
        # commit's index. A zeroed stat cache makes Git re-read the working files.
        with os.fdopen(fd, "wb", closefd=False) as stream:
            stream.write((stage / "index").read_bytes())
            stream.flush()
            os.fsync(fd)
        await verify(True)
        if (await _git(folder, "symbolic-ref", "HEAD")) != f"{branch}\n".encode():
            return "Checked-out branch changed."
        pin.verify()
        if not own_lock():
            return "Git index lock changed."
        upstream = "refs/remotes/origin/" + branch.removeprefix("refs/heads/")
        # Git implicitly locks HEAD for an update to its branch. Naming HEAD
        # again in the same transaction is a duplicate update and is refused.
        transaction = (
            f"option no-deref\nupdate {branch} {commit} {head}\n"
            f"option no-deref\nupdate {upstream} {commit} {tracking}\n"
        )
        await _git(folder, "update-ref", "--stdin", stdin=transaction.encode())
        pin.verify()
        if not own_lock():
            return "Refs advanced but the Git index lock changed."
        os.replace("index.lock", "index", src_dir_fd=pin.git_fd, dst_dir_fd=pin.git_fd)
        installed = True
    finally:
        try:
            if not installed and own_lock():
                os.unlink("index.lock", dir_fd=pin.git_fd)
        finally:
            os.close(fd)
    await verify(False)
    if await _checkout(folder, path) != (branch, commit, commit):
        return "Branch or tracking ref changed during reconciliation."
    if await _git(folder, "status", "--porcelain=v1", "-z", "--untracked-files=all"):
        return "Local files changed during reconciliation."
    return ""


async def sync_note(
    config: CiaoConfig, link: SharedBrainLink, relative_path: str, *,
    expected_sha256: str, before_push: Callable[[], None],
) -> str:
    """Publish the entire approved unstaged/new Markdown file, never local commits.

    The attended caller resolves the current workspace's link, supplies the lowercase
    SHA-256 of the reviewed bytes, and rechecks turn and link ownership synchronously
    in before_push. Enter without registry/checkout locks. Refusals raise ValueError;
    callback exceptions propagate. After push, only Git metadata may be advanced.
    """
    path = Path(relative_path)
    parts = graph._path_parts(relative_path)
    if (
        not parts or any(p.startswith(".") for p in parts) or len(relative_path) > graph.MAX_PATH_CHARS
        or path.suffix.lower() not in (".md", ".markdown") or vault_index.is_excluded(path)
        or not re.fullmatch("[0-9a-f]{64}", expected_sha256)
    ):
        raise ValueError("Expected one relative Markdown note path and its SHA-256.")
    if (
        link.kind != "git" or link.enabled is not True or link.git_push is not True
        or not link.sync_approval or link.directory_identity is None
        or not Path(link.path).is_absolute()
    ):
        raise ValueError("Git push is not approved for this brain.")
    folder = Path(link.path)
    async with sb._checkout_lock(link.path), sb._checkout_claim(link.path, config):
        await asyncio.to_thread(sb.probe_folder, link.path)
        with sb._pin_checkout(folder) as pin, tempfile.TemporaryDirectory(prefix="ciao-note-") as tmp:
            stage = Path(tmp).resolve()

            async def snapshot(own_index_lock: bool = False) -> tuple[str, bytes]:
                owner = await sb._acquire_registry_claimed(config)
                try:
                    current = owner.current
                    if current is None or current != config._workspace_registry_bytes or not any(
                        sb._same_registration(row, link) and row.get("git_push") is True
                        and row.get("enabled", True) is True
                        for _, row in persisted_checkout_links(current, link.path)
                    ):
                        raise ValueError(_CHANGED)
                    pin.verify()
                    result = await asyncio.to_thread(_snapshot, config, link, path, expected_sha256)
                    pin.verify()
                    if any(stat_entry(pin.git_fd, name) is not None for name in (
                        "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply",
                        "rebase-merge", "sequencer",
                    )) or (not own_index_lock and stat_entry(pin.git_fd, "index.lock") is not None):
                        raise ValueError("Finish the in-progress Git operation before publishing.")
                    return result
                finally:
                    owner.close()

            try:
                origin, raw = await snapshot()
                checkout = await _checkout(folder, relative_path)
                branch, head, _ = checkout
                pin.verify()
                prepared = await _prepare(stage, origin, branch, head, relative_path, raw)
                if await snapshot() != (origin, raw):
                    raise ValueError(_CHANGED)
                if await _checkout(folder, relative_path) != checkout or await snapshot() != (origin, raw):
                    raise ValueError(_CHANGED)
            except (OSError, UnicodeError, WorkspaceRegistryConflict, ConnectedWorkspaceChanged):
                raise ValueError(_CHANGED) from None
            if prepared is None:
                return "Note already present upstream. No push needed. Check local state before further edits."
            commit, merged = prepared
            # Fail closed if a dynamically dispatched caller passes an async guard.
            guard: Callable[[], object] = before_push
            if guard() is not None:
                raise ValueError("The turn guard must be synchronous and return None.")
            try:
                await _git(
                    stage, "push", "--no-follow-tags", "--recurse-submodules=no", "reviewed",
                    f"{commit}:{branch}", origin=origin,
                    error="Push not confirmed. Check upstream for concurrent edits before retrying.",
                )
            except (OSError, ValueError) as exc:
                raise BrainPushUnconfirmed("Push not confirmed. Check upstream for concurrent edits before retrying.") from exc
            action = "Merged upstream edits and pushed" if merged else "Pushed"
            try:
                reason = "Upstream edits changed the note." if merged else await _reconcile(
                    stage, pin, relative_path, checkout, commit, snapshot,
                )
            except (OSError, ValueError, WorkspaceRegistryConflict, ConnectedWorkspaceChanged):
                reason = "Local note, Git state or registration could not be verified or updated."
            if reason:
                return (
                    f"{action} {commit}. {reason} Local reconciliation required. "
                    "Do not push again; review the checkout against this commit."
                )
            return f"{action} {commit}. Local checkout synchronized."
