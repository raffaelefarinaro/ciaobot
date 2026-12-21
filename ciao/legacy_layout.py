"""Offline conversion of the shared vault. The caller owns exclusion and rollback.

Use the same read-only plan for eligibility and application. Directory renames
carry ignored files and empty folders too. Only actual moves go in ``applied``:
config uses that evidence when deciding who may write an aggregate index.
"""

from __future__ import annotations

import json
import os
import re
import stat
import secrets
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import UTC, datetime
from io import StringIO
from pathlib import Path
from typing import Any

from ciao.os_support.folder_io import DirectoryIdentity, open_chain, revalidate_chain

_VAULT = "memory-vault"
_GLOBAL = {"Logs": "Logs", "Templates": "templates-src", ".obsidian": ".obsidian"}
_STASH = {"INDEX.md", "VOCABULARY.md", "MEMORY.md", ".DS_Store"}
_CATALOG = ("skills", "commands", "subagents")
_GUIDES = ("AGENTS.md", "CLAUDE.md")
_RESERVED = {s.casefold() for s in (*_GLOBAL, *_GLOBAL.values(), *_CATALOG, _VAULT, "skills-src")}
_UNSAFE = "Check the workspace folders for symbolic links or special files before upgrading."
_REGISTRY = "Check workspace names and vault paths in .runtime/workspaces.json before upgrading."
_LAYOUT = "Check for missing or overlapping workspace folders before upgrading; keep one vault per workspace."
_RECEIPT = "Check .runtime/migration/workspace-rooting.json and restore a consistent layout before upgrading."


# Share directory identities for one validation/apply pass, including nested
# helper calls. A separate invocation re-plans from the stopped installation.
_SEEN: ContextVar[dict[Path, DirectoryIdentity] | None] = ContextVar("layout_dirs", default=None)


@contextmanager
def pinned_directory(path: Path, *, create: bool = False) -> Iterator[int]:
    """Pin every component without following links; detect a detached parent on exit."""
    if not path.is_absolute() or ".." in path.parts:
        raise ValueError(_UNSAFE)
    parts = (*path.parts[1:], ".")
    try:
        fd, chain = open_chain("/", parts)
    except FileNotFoundError:
        if not create or path == path.parent:
            raise
        with pinned_directory(path.parent, create=True) as parent:
            os.mkdir(path.name, 0o700, dir_fd=parent)
        fd, chain = open_chain("/", parts)
    try:
        seen = _SEEN.get()
        if seen is not None:
            for folder, identity in zip((*reversed(path.parents), path), chain, strict=True):
                if seen.setdefault(folder, identity) != identity:
                    raise ValueError(_UNSAFE)
        yield fd
        revalidate_chain("/", parts, chain)
    finally:
        os.close(fd)


def _stat(path: Path) -> os.stat_result:
    with pinned_directory(path.parent) as fd:
        return os.stat(path.name or ".", dir_fd=fd, follow_symlinks=False)


def _entries(path: Path) -> list[Path]:
    with pinned_directory(path) as fd:
        return [path / item for item in os.listdir(fd)]


def _bytes(path: Path) -> bytes:
    with pinned_directory(path.parent) as fd:
        with os.fdopen(os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb") as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                raise ValueError(_UNSAFE)
            return f.read()


def _kind(path: Path) -> str:
    try:
        mode = _stat(path).st_mode
    except FileNotFoundError:
        return ""
    if stat.S_ISDIR(mode):
        return "dir"
    if stat.S_ISREG(mode):
        return "file"
    raise ValueError(_UNSAFE)


def _check_tree(fd: int) -> None:
    for name in os.listdir(fd):
        mode = os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode
        if stat.S_ISDIR(mode):
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            try:
                _check_tree(child)
            finally:
                os.close(child)
        elif not stat.S_ISREG(mode):
            raise ValueError(_UNSAFE)


def _unique(items: list[tuple[str, Any]]) -> dict[str, Any]:
    result = dict(items)
    if len(result) != len(items):
        raise ValueError
    return result


def _read(path: Path, message: str) -> Any:
    if _kind(path) != "file":
        raise ValueError(message)
    try:
        data = json.loads(_bytes(path).decode("utf-8"), object_pairs_hook=_unique)
        # Reject non-JSON numeric values before rewriting unrelated fields.
        json.dumps(data, allow_nan=False)
        return data
    except (ValueError, RecursionError):
        raise ValueError(message) from None


def _rows(data: Any) -> dict[str, dict[str, Any]]:
    from ciao.config import _clean_relative_path, _parse_workspaces_json
    from ciao.workspaces import WORKSPACE_NAME_RE

    if not isinstance(data, (list, dict)) or not data:
        raise ValueError(_REGISTRY)
    rows = {}
    seen = set(_RESERVED)
    for key, row in (data.items() if isinstance(data, dict) else enumerate(data)):
        if not isinstance(row, dict):
            raise ValueError(_REGISTRY)
        name = row.get("name", key)
        if (not isinstance(name, str) or not WORKSPACE_NAME_RE.fullmatch(name)
                or name.casefold() in seen
                or (isinstance(data, dict) and key != name)):
            raise ValueError(_REGISTRY)
        raw = row.get("vault_root", name)
        if (not isinstance(raw, str) or not raw.isprintable() or raw.strip() != raw
                or raw.startswith("~") or ".." in Path(raw).parts or "\\" in raw):
            raise ValueError(_REGISTRY)
        seen.add(name.casefold())
        rows[name] = row
    try:
        parsed = _parse_workspaces_json(json.dumps(data))
        if list(parsed) != list(rows) or any(
            not _clean_relative_path(config.vault_root) for config in parsed.values()
        ):
            raise ValueError
    except (ValueError, TypeError, AttributeError):
        raise ValueError(_REGISTRY) from None
    return rows


@dataclass
class _Plan:
    root: Path
    names: list[str]
    moves: dict[Path, Path] = field(default_factory=dict)
    writes: dict[Path, bytes] = field(default_factory=dict)
    remove_vault: bool = False
    identities: dict[Path, os.stat_result] = field(default_factory=dict)
    review: dict[str, int] = field(default_factory=dict)
    flagged: list[str] = field(default_factory=list)

    def move(self, source: Path, destination: Path) -> None:
        if _kind(destination) or destination in self.moves.values():
            raise ValueError("Move conflicting destination files aside before upgrading; folders cannot be merged.")
        self.moves[source] = destination
        self.identities[source] = _stat(source)

    def write_json(self, path: Path, data: Any) -> None:
        self.writes[path] = (json.dumps(data, indent=2, allow_nan=False) + "\n").encode()


def _guides(plan: _Plan, primary: Path) -> None:
    from ciao.memory_tool import REGIONS, _REGION_META, _region_body, parse_entries

    root = plan.root
    guides = [root / name for name in _GUIDES]
    # Older installs shipped AGENTS.md -> CLAUDE.md. Accept only the literal
    # sibling alias, without ever opening it. Retire it with the old aggregates.
    for link, target in (guides, guides[::-1]):
        try:
            mode = _stat(link).st_mode
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(mode):
            with pinned_directory(root) as fd:
                alias = os.readlink(link.name, dir_fd=fd)
            if alias not in (target.name, str(target)) or _kind(target) != "file":
                raise ValueError(_UNSAFE)
            plan.move(link, root / ".runtime/migration/reroot-regenerated" / link.name)
    files = [p for p in guides if p not in plan.moves and _kind(p)]
    if not files:
        return
    if len(files) != 1 or _kind(files[0]) != "file":
        raise ValueError("Consolidate the shared AGENTS.md and CLAUDE.md into one guide before upgrading.")
    plan.move(files[0], primary / "AGENTS.md")
    if len(plan.names) == 1:
        return
    # Shared standing instructions apply everywhere; bounded personal memory,
    # profile and generated vocabulary belong only to the primary workspace.
    text = _bytes(files[0]).decode("utf-8")
    region = re.compile(r"<!--\s*ciao:([\w-]+):start\b[^>]*-->.*?<!--\s*ciao:\1:end\s*-->", re.S)
    body = region.sub("", text)
    if re.search(r"<!--\s*ciao:[^>]*:(?:start|end)", body, re.I):
        raise ValueError("Repair unmatched memory markers in the shared workspace guide before upgrading.")
    # 1.10 copied private entries into every secondary Memory-Proposals.md.
    # That queue is retired. Leave its history intact and record only counts
    # for review against the original guide, never the entries themselves.
    empty = []
    for key in REGIONS:
        content, diagnostics = _region_body(text, key)
        if any(item.code != "missing" for item in diagnostics):
            raise ValueError("Repair duplicate or incomplete markers in the shared workspace guide.")
        plan.review[key] = len(parse_entries(content))
        meta = _REGION_META[key]
        empty.append(f"{meta['start']}\n{meta['end']}")
    secondary = "\n\n".join([body.rstrip(), *empty]) + "\n"
    for name in plan.names:
        if root / name != primary:
            plan.writes[root / name / "AGENTS.md"] = secondary.encode()


def _sessions(plan: _Plan) -> None:
    """Refresh stable context on cwd change without resetting provider history."""
    path = plan.root / ".runtime/web_projects.json"
    if not _kind(path):
        return
    message = "Repair the chat records in .runtime/web_projects.json before upgrading."
    data = _read(path, message)
    if not isinstance(data, dict) or not isinstance(data.get("chats"), dict):
        raise ValueError(message)
    for cid, chat in data["chats"].items():
        if not isinstance(chat, dict):
            raise ValueError(message)
        session = chat.get("session_id") or ""
        if not isinstance(session, str):
            raise ValueError(message)
        if chat.get("archived") or not session.strip() or chat.get("handover_context_pending"):
            continue
        # A completed handover's pack is still kept for display. Re-arming it
        # would send an obsolete prompt. Invalidate just the stable capsule.
        if chat.get("handover_messages"):
            chat["context_digest"] = ""
            chat["context_session_id"] = ""
        else:
            chat["handover_context_pending"] = True
        plan.flagged.append(cid)
    if plan.flagged:
        plan.write_json(path, data)


def _schedules(plan: _Plan) -> None:
    path = plan.root / ".runtime/schedules.json"
    if not _kind(path) or not plan.moves:
        return
    error = "Repair .runtime/schedules.json before upgrading; check schedule IDs and prompts."
    data = _read(path, error)
    if not isinstance(data, dict) or not isinstance(data.get("schedules"), list):
        raise ValueError(error)
    paths = {}
    for src, dst in plan.moves.items():
        if dst.is_relative_to(plan.root / ".runtime"):
            continue
        relative = src.relative_to(plan.root).as_posix()
        # Bare "skills" and "commands" are ordinary prose. Only replace a
        # catalog name followed by a slash.
        if relative not in _CATALOG:
            paths[relative] = dst.relative_to(plan.root).as_posix()
        paths[str(src)] = str(dst)
    if not paths:
        return
    choices = "|".join(map(re.escape, sorted(paths, key=len, reverse=True)))
    for catalog in _CATALOG:
        if plan.root / catalog in plan.moves:
            paths[catalog] = plan.moves[plan.root / catalog].relative_to(plan.root).as_posix()
            choices += "|" + catalog + "(?=/)"
    pattern = re.compile(
        r"""(?P<url>\b[\w+.-]+://[^\s<>"'`]+)|"""
        r"""(?<![^\s()[\]{}<>,;!?='"`])(?:""" + choices + r""")(?=/|$|[ \t\r\n()[\]{}<>,;:!?"'`]|\.(?=\s|$))"""
    )
    changed = False
    seen: set[str] = set()
    for row in data["schedules"]:
        if not isinstance(row, dict):
            raise ValueError(error)
        key = row.get("schedule_id")
        if isinstance(key, str):
            if key in seen:
                raise ValueError(error)
            seen.add(key)
        if row.get("scope") == "system":
            continue
        prompt = row.get("prompt")
        if not isinstance(key, str) or not key or not isinstance(prompt, str):
            raise ValueError(error)
        row["prompt"] = pattern.sub(lambda m: m["url"] or paths[m[0]], prompt)
        changed |= row["prompt"] != prompt
    if changed:
        plan.write_json(path, data)


def _infer(vault: Path, receipt: dict[str, Any]) -> list[dict[str, str]]:
    if "workspaces" in receipt:
        if not isinstance(receipt["workspaces"], list):
            raise ValueError(_RECEIPT)
        return [{"name": n} for n in receipt["workspaces"]]
    from ciao.entity_types import stock_entity_type_registry

    evidence = set(stock_entity_type_registry().entity_folders()) | {"Workspace", "journal", "projects"}
    names = []
    for entry in _entries(vault):
        if entry.name in _GLOBAL or _kind(entry) != "dir":
            continue
        if entry.name in {"personal", "work"} or _kind(entry / "MEMORY.md") == "file" or any(
            child.name in evidence and _kind(child) == "dir" for child in _entries(entry)
        ):
            names.append(entry.name)
    return [{"name": name} for name in sorted(names or ["personal"])]


def _directory_id(path: Path) -> DirectoryIdentity:
    info = _stat(path)
    if not stat.S_ISDIR(info.st_mode):
        raise ValueError(_LAYOUT)
    return DirectoryIdentity.from_stat(info)


def _reserved_ids(parent: Path) -> set[DirectoryIdentity]:
    """Identify protected directories by their actual names, without opening links."""
    protected = set()
    with pinned_directory(parent) as fd:
        for name in os.listdir(fd):
            if not name.startswith(".") and name.casefold() not in _RESERVED:
                continue
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if stat.S_ISDIR(info.st_mode):
                protected.add(DirectoryIdentity.from_stat(info))
    return protected


def _destinations(
    root: Path, rows: dict[str, dict[str, Any]], *,
    creating: bool = False, pruned: frozenset[str] = frozenset(),
) -> None:
    """Verify every registration, including adopted folders kept in place."""
    protected = _reserved_ids(root)
    agents: dict[DirectoryIdentity, str] = {}
    for name in rows:
        agent = root / name
        if creating and not _kind(agent):
            continue
        identity = _directory_id(agent)
        if identity in agents or identity in protected:
            raise ValueError(_LAYOUT)
        agents[identity] = name
        protected.update(_reserved_ids(agent))

    # On APFS two spellings can reach the same directory. Compare each
    # component, in both registration orders; sibling vaults may share parents.
    vaults: set[DirectoryIdentity] = set()
    ancestors: set[DirectoryIdentity] = set()
    for name, row in rows.items():
        agent = root / name
        raw = row.get("vault_root") or name
        target = root / raw
        if raw == name and not creating:
            target = agent / _VAULT
        elif len(Path(raw).parts) == 1:
            raise ValueError(_REGISTRY)
        if not target.is_relative_to(root) or target.is_relative_to(root / _VAULT):
            raise ValueError(_REGISTRY)
        if target == root and len(rows) != 1:
            raise ValueError(_LAYOUT)
        if target != agent / _VAULT and _kind(agent / _VAULT):
            raise ValueError(_LAYOUT)
        # 1.10 removed an empty source instead of creating its destination.
        # This exception is only for that exact canonical vault, never its
        # agent root, an adopted folder, a file, or a symlink.
        if name in pruned and target == agent / _VAULT and not _kind(target):
            continue
        folder = root
        identity = _directory_id(root)
        for part in target.relative_to(root).parts:
            folder /= part
            identity = _directory_id(folder)
            if folder != agent / _VAULT and (
                part.startswith(".") or part.casefold() in _RESERVED or identity in protected
            ):
                raise ValueError(_REGISTRY)
            if identity in agents and (agents[identity] != name or folder == target):
                raise ValueError(_LAYOUT)
            if identity in vaults:
                raise ValueError(_LAYOUT)
            if folder != target:
                ancestors.add(identity)
        if identity in ancestors:
            raise ValueError(_LAYOUT)
        vaults.add(identity)


def _verify(root: Path, receipt: dict[str, Any], *, planned: list[str] | None = None) -> None:
    if _kind(root / _VAULT):
        raise ValueError(_LAYOUT)
    rows = _rows(_read(root / ".runtime/workspaces.json", _REGISTRY))
    # The registry is live; the receipt is a snapshot. Only a migration in
    # progress can require the registry to match the exact set it just moved.
    if planned is not None and list(rows) != planned:
        raise ValueError(_REGISTRY)
    names = receipt.get("workspaces", [])
    if not isinstance(names, list) or not all(isinstance(n, str) for n in names):
        raise ValueError(_RECEIPT)
    empty = receipt.get("pruned_empty", [])
    if not isinstance(empty, list) or not all(isinstance(item, str) for item in empty):
        raise ValueError(_RECEIPT)
    pruned = frozenset(n for n in names if n in rows and f"{_VAULT}/{n}" in empty)
    applied = receipt.get("applied", [])
    if not isinstance(applied, list):
        raise ValueError(_RECEIPT)
    for move in applied:
        if (not isinstance(move, dict) or not isinstance(move.get("source"), str)
                or not isinstance(move.get("destination"), str)):
            raise ValueError(_RECEIPT)
        source = Path(move["source"])
        if source.parent == Path(_VAULT) and source.name in rows:
            if source.name in pruned or move["destination"] != f"{source.name}/{_VAULT}":
                raise ValueError(_RECEIPT)
    _destinations(root, rows, pruned=pruned)


def _check_environment(root: Path, runtime: Path) -> None:
    """Use file values only; never interpolate secrets from the running process."""
    from dotenv import dotenv_values

    from ciao.config import LEGACY_WORKSPACES_IMPORT_MARKER

    env = root / ".env"
    if not _kind(env):
        return
    values = dotenv_values(stream=StringIO(_bytes(env).decode("utf-8")), interpolate=False)
    vault = (values.get("CIAO_VAULT_ROOT") or "").strip()
    if vault and root / vault != root / _VAULT:
        if root / vault != root or _kind(root / _VAULT):
            raise ValueError("Check CIAO_VAULT_ROOT in .env; a custom vault needs manual layout review.")
    if (values.get("CIAO_WORKSPACES") or "").strip() and not _kind(runtime / LEGACY_WORKSPACES_IMPORT_MARKER):
        raise ValueError("Reconcile CIAO_WORKSPACES in .env with .runtime/workspaces.json before upgrading.")


def _plan(root: Path, runtime: Path) -> _Plan | None:
    if not root.is_absolute() or ".." in root.parts or root == root.parent or runtime != root / ".runtime":
        raise ValueError("Choose the original absolute install folder with its own .runtime directory.")
    for parent in (*reversed(root.parents), root):
        if _kind(parent) != "dir":
            raise ValueError(_LAYOUT)
    migration = runtime / "migration"
    for directory in (runtime, migration):
        if _kind(directory) == "file":
            raise ValueError(_LAYOUT)
    _check_environment(root, runtime)
    marker = migration / "workspace-rooting.json"
    receipt = _read(marker, _RECEIPT) if _kind(marker) else {}
    if not isinstance(receipt, dict):
        raise ValueError(_RECEIPT)
    if receipt.get("status") == "migrated":
        _verify(root, receipt)
        return None
    if _kind(marker) and receipt.get("status") not in ("refused", "surveyed", "undone"):
        raise ValueError(_RECEIPT)
    vault = root / _VAULT
    shared = _kind(vault)
    if shared == "file":
        raise ValueError(_LAYOUT)
    registry = runtime / "workspaces.json"
    if _kind(registry):
        data = _read(registry, _REGISTRY)
    elif shared:
        data = _infer(vault, receipt)
    elif not receipt:
        if not any(_kind(root / name) for name in (*_GUIDES, *_CATALOG, ".mcp.json")):
            return None
        if _kind(root / "personal") == "dir" and _kind(root / "personal" / _VAULT) == "dir":
            return None
        raise ValueError(_REGISTRY)
    else:
        raise ValueError(_RECEIPT)
    rows = _rows(data)
    plan = _Plan(root, list(rows))
    primary = root / ("personal" if "personal" in rows else plan.names[0])
    if _kind(migration / "reroot-regenerated") == "file":
        raise ValueError(_LAYOUT)
    for name in rows:
        if _kind(root / name) == "file":
            raise ValueError(_LAYOUT)
    if not shared:
        if not receipt and all(_kind(root / n) == "dir" for n in rows):
            _verify(root, {})
            return None
        _destinations(root, rows, creating=True)
    for name, row in rows.items():
        agent = root / name
        if _kind(agent) and _entries(agent):
            raise ValueError(_LAYOUT)
        raw = row.get("vault_root", name)
        source = vault / name
        if not shared:
            continue
        if raw not in ("", name) and root / raw not in (source, vault):
            raise ValueError(_REGISTRY)
        if _kind(source) == "dir":
            if root / raw == vault:
                raise ValueError(_REGISTRY)
            plan.move(source, agent / _VAULT)
        elif len(rows) == 1 and (root / raw == vault or (
            raw in ("", name) and any(_kind(vault / d) == "dir" for d in ("People", "Projects", "Workspace"))
        )):
            # A single flat vault: move the vault itself after global promotions.
            if root / raw != vault:
                from ciao.entity_types import stock_entity_type_registry

                known = set(stock_entity_type_registry().entity_folders()) | {"Workspace", "journal", "projects"}
                if any(entry.name not in known | _STASH | set(_GLOBAL) for entry in _entries(vault)):
                    raise ValueError(_LAYOUT)
            plan.move(vault, agent / _VAULT)
        else:
            raise ValueError(_LAYOUT)
        row["vault_root"] = f"{name}/{_VAULT}"
    if shared:
        plan.remove_vault = vault not in plan.moves
        for entry in _entries(vault):
            if entry in plan.moves:
                continue
            if entry.name in _GLOBAL and _kind(entry) == "dir":
                plan.move(entry, root / _GLOBAL[entry.name])
            elif plan.remove_vault:
                if entry.name not in _STASH or _kind(entry) != "file":
                    raise ValueError("Register every workspace or move unrecognized items out of memory-vault before upgrading.")
                plan.move(entry, migration / "reroot-regenerated" / entry.name)
        plan.write_json(registry, data)
    _guides(plan, primary)
    for name in (*_CATALOG, ".mcp.json"):
        asset = root / name
        if _kind(asset):
            if _kind(asset) != ("file" if name == ".mcp.json" else "dir"):
                raise ValueError(_LAYOUT)
            plan.move(asset, primary / name)
    for source in plan.moves:
        if stat.S_ISDIR(plan.identities[source].st_mode):
            with pinned_directory(source) as fd:
                _check_tree(fd)
    _schedules(plan)
    _sessions(plan)
    return plan


def _write(path: Path, contents: bytes) -> None:
    with pinned_directory(path.parent, create=True) as fd:
        tmp = ".upgrade-" + secrets.token_hex(16)
        out = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        try:
            with os.fdopen(out, "wb") as stream:
                stream.write(contents)
                stream.flush()
                os.fsync(stream.fileno())
                identity = os.fstat(stream.fileno())
            if _kind(path) == "dir":
                raise ValueError(_LAYOUT)
            os.replace(tmp, path.name, src_dir_fd=fd, dst_dir_fd=fd)
            if not os.path.samestat(identity, os.stat(path.name, dir_fd=fd, follow_symlinks=False)):
                raise ValueError(_UNSAFE)
        finally:
            try:
                os.unlink(tmp, dir_fd=fd)
            except FileNotFoundError:
                pass
    if _bytes(path) != contents:
        raise ValueError("Could not verify the new workspace files. Restore the backup before retrying.")


def _move(src: Path, dst: Path, expected: os.stat_result) -> None:
    with pinned_directory(src.parent) as source, pinned_directory(dst.parent, create=True) as target:
        before = os.stat(src.name, dir_fd=source, follow_symlinks=False)
        if not os.path.samestat(expected, before):
            raise ValueError(_UNSAFE)
        try:
            os.stat(dst.name, dir_fd=target, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise ValueError(_LAYOUT)
        os.rename(src.name, dst.name, src_dir_fd=source, dst_dir_fd=target)
        after = os.stat(dst.name, dir_fd=target, follow_symlinks=False)
        if not os.path.samestat(before, after) or _kind(src):
            raise ValueError("Could not verify a workspace move. Restore the backup before retrying.")


def _apply(plan: _Plan, runtime: Path) -> None:
    root = plan.root
    vault = root / _VAULT
    applied = []
    for name in plan.names:
        with pinned_directory(root / name, create=True) as fd:
            if os.listdir(fd):
                raise ValueError(_LAYOUT)
    for src in sorted(plan.moves, key=lambda p: p == vault):
        dst = plan.moves[src]
        _move(src, dst, plan.identities[src])
        applied.append({"source": src.relative_to(root).as_posix(), "destination": dst.relative_to(root).as_posix()})
    if plan.remove_vault:
        with pinned_directory(root) as fd:
            os.rmdir(vault.name, dir_fd=fd)
    for path, contents in plan.writes.items():
        _write(path, contents)
    receipt = {
        "schema_version": 1, "status": "migrated", "origin": "offline",
        "install_root": str(root), "vault_root": str(vault),
        "workspaces": plan.names, "applied": applied,
        "primary": "personal" if "personal" in plan.names else plan.names[0],
        "guide_split": {"primary_review_counts": plan.review},
        "stranded_sessions": {"flagged": plan.flagged},
        "recorded_at": datetime.now(UTC).isoformat(),
    }
    _verify(root, receipt, planned=plan.names)
    for src, dst in plan.moves.items():
        if not os.path.samestat(plan.identities[src], _stat(dst)):
            raise ValueError(_LAYOUT)
    marker = runtime / "migration/workspace-rooting.json"
    _write(marker, (json.dumps(receipt) + "\n").encode())
    _verify(root, _read(marker, _RECEIPT), planned=plan.names)


def _run(root: Path, runtime: Path, *, apply: bool) -> None:
    token = _SEEN.set({})
    try:
        plan = _plan(root, runtime)
        if apply and plan is not None:
            _apply(plan, runtime)
    except (OSError, UnicodeError, RecursionError):
        raise ValueError("Check workspace file permissions, text encoding and folder depth before upgrading.") from None
    finally:
        _SEEN.reset(token)


def validate(root: Path, runtime: Path) -> None:
    """Check eligibility without creating directories, locks or receipts."""
    _run(root, runtime, apply=False)


def migrate(root: Path, runtime: Path) -> None:
    """Run only against a stopped install with a complete rollback snapshot."""
    _run(root, runtime, apply=True)
