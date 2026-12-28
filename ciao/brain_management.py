"""Attended shared-brain setup. Never import private content or replace existing files."""

from __future__ import annotations

import os
import re
import stat
import tempfile
from collections.abc import Callable
from datetime import date
from pathlib import Path
from typing import Any

from ciao.brain_templates import COLLECTIONS, SUPPORTED_CATEGORIES, PublicSetup, render_shared_note, starter_files
from ciao.config import CiaoConfig, SharedBrainLink, WorkspaceConfig
from ciao.fts_search import ConnectedRegistration, ConnectedWorkspaceChanged
from ciao.note_create import MAX_TITLE_CHARS, normalize_description, parse_tags
from ciao.os_support.files import publish_new_from_fd, write_all
from ciao.os_support.folder_io import fsync_directory, stat_entry
from ciao.redact import redact_text
from ciao.shared_brain_graph import MAX_FILE_BYTES, Directory, is_starter_overview, open_registered_brain


# Fixed text for agents. Nothing read from the shared folder is repeated here.
SETUP_NEXT = {
    "empty": "Nothing is set up yet. Confirm the public purpose, audience, project scope and categories, then offer brain_setup.",
    "unfinished": "Setup stopped before the index was written. Read README.md, then offer brain_setup with the same purpose, "
                  "categories, conventions and examples. Existing files stay as they are.",
    "existing": "Follow the existing index and conventions. Add only missing pieces the user asks for.",
    "unavailable": "Ask the user to check the folder in Settings > Shared brains.",
}


def _ignored(link: SharedBrainLink) -> tuple[str, ...]:
    return (".DS_Store", ".git") if link.kind == "git" else (".DS_Store",)


def _setup_state(root: Directory, link: SharedBrainLink) -> str:
    """Tell an empty folder and an interrupted starter from a collection to adopt."""
    root.verify()
    with os.scandir(root.fd) as entries:
        if all(entry.name in _ignored(link) for entry in entries):
            return "empty"
    if stat_entry(root.fd, "INDEX.md") is None and (info := stat_entry(root.fd, "README.md")) is not None:
        if stat.S_ISREG(info.st_mode) and info.st_size <= MAX_FILE_BYTES:
            text = root.read("README.md", info, MAX_FILE_BYTES).decode("utf-8", "replace")
            if is_starter_overview(text):
                return "unfinished"
    return "existing"


def setup_state(config: CiaoConfig, workspace: WorkspaceConfig, link: SharedBrainLink) -> str:
    """Read-only setup status of one enabled registration, through the protected folder boundary."""
    try:
        registration = ConnectedRegistration.capture(Path(config.state_path).parent)
        with open_registered_brain(config, workspace, registration, link) as root:
            return _setup_state(root, link)
    except (OSError, ValueError, ConnectedWorkspaceChanged):
        return "unavailable"


def project_links(workspace: WorkspaceConfig, project_id: str) -> list[SharedBrainLink]:
    return [link for link in workspace.shared_brains
            if link.enabled and (not link.project_ids or project_id in link.project_ids)]


def select_link(workspace: WorkspaceConfig, project_id: str, brain: str) -> SharedBrainLink:
    for link in project_links(workspace, project_id):
        if link.name == brain:
            return link
    raise ValueError("No enabled brain in this project.")


def _text(value: str, limit: int) -> str:
    if (len(value) > limit or not value.isprintable() or redact_text(value) != value):
        raise ValueError("Use short, single-line public metadata without credentials.")
    return value.strip()


def public_setup(config: CiaoConfig, purpose: str, conventions: list[str], examples: list[str]) -> PublicSetup:
    """Validate the only text a setup may share. Install, vault and home paths are private."""
    public = PublicSetup(
        _text(purpose, 300), tuple(_text(line, 200) for line in conventions), tuple(_text(line, 200) for line in examples),
    )
    lines = (public.purpose, *public.conventions, *public.examples)
    if not all(lines) or max(len(conventions), len(examples)) > 12:
        raise ValueError("Use a short public purpose and at most twelve conventions and examples.")
    private = {str(path) for path in (
        config.workspace_root, config.vault_root, Path(config.state_path).parent, Path.home(),
    ) if len(path.parts) > 1}
    if any(path in line for path in private for line in lines):
        raise ValueError("Leave private paths out of shared text.")
    return public


def template(
    note_type: str, title: str, description: str, tags: list[str], aliases: list[str], related: list[str],
) -> str:
    """Generate a shareable skeleton only. The caller supplies the approved facts separately."""
    if not title.strip() or not note_type.strip() or max(len(tags), len(aliases), len(related)) > 24:
        raise ValueError("A title and category are required. Keep metadata lists short.")
    for path in related:
        if (not path.endswith(".md") or any(part.startswith(".") or not part for part in path.split("/"))
                or ":" in path or "\\" in path):
            raise ValueError("Use exact brain-relative Markdown paths.")
    kind = _text(note_type, 48)
    if kind not in SUPPORTED_CATEGORIES:
        raise ValueError("Unknown template.")
    return render_shared_note(
        kind, _text(title, MAX_TITLE_CHARS), normalize_description(_text(description, 500)),
        parse_tags([_text(tag, 64) for tag in tags], kind), "", today=date.today().isoformat(),
        aliases=[_text(alias, 120) for alias in aliases], related=[_text(path, 240) for path in related],
    )


def find_notes(
    config: CiaoConfig, workspace: WorkspaceConfig, link: SharedBrainLink, query: str, limit: int,
) -> dict[str, Any]:
    """Rank exact aliases and titles first, then return matching notes and direct neighbours."""
    from ciao import shared_brain_graph as graph

    if not 1 <= limit <= 15 or not query.strip() or len(query) > MAX_TITLE_CHARS:
        raise ValueError("Invalid search.")
    registration = ConnectedRegistration.capture(Path(config.state_path).parent)
    with open_registered_brain(config, workspace, registration, link) as root:
        scan = graph.Scan()
        graph._scan_directory(root, Path("."), scan, graph.MAX_SHARED_NOTES, link.lifetime_id, None,
                              graph.read_ignore_rules(root))
        edges, _ = graph._brain_edges(scan)
        paths = {note.id: path for path, note in scan.notes.items()}
        needle = query.strip().casefold()
        terms = set(re.findall(r"\w+", needle))
        matches = []
        for path, note in scan.notes.items():
            labels = [note.title.casefold(), path.casefold(), *(alias.casefold() for alias in note.aliases)]
            score = len(terms.intersection(re.findall(r"\w+", " ".join(labels))))
            if score or needle in labels:
                matches.append((needle not in labels, -score, path))
        rows = []
        for indirect, _, path in sorted(matches)[:limit]:
            note = scan.notes[path]
            neighbours = sorted({
                paths[edge["target"] if edge["source"] == note.id else edge["source"]]
                for edge in edges if note.id in (edge["source"], edge["target"])
            })
            rows.append({"path": path, "title": note.title, "exact": not indirect, "related": neighbours[:8]})
        settings = link.settings()
        settings.pop("project_ids")
        setup = _setup_state(root, link)
        return {"brain": link.name, "setup": setup, "next_step": SETUP_NEXT[setup],
                "private_routing": settings, "matches": rows,
                "truncated": scan.truncated or len(matches) > limit}


def _create(directory: Directory, name: str, content: bytes, check: Callable[[], None]) -> None:
    directory.verify()
    check()
    # Publish complete bytes at an absent name. Never leave a named staging
    # file in the shared tree or unlink a path an external editor could swap.
    if hasattr(os, "O_TMPFILE"):
        stage = os.fdopen(os.open(".", os.O_TMPFILE | os.O_RDWR, 0o600, dir_fd=directory.fd), "w+b")
    else:
        stage = tempfile.TemporaryFile()
    with stage:
        fd = stage.fileno()
        write_all(fd, content)
        os.fsync(fd)
        if os.fstat(fd).st_size != len(content):
            raise OSError("Incomplete starter file.")
        directory.verify()
        check()
        publish_new_from_fd(fd, directory.fd, name)
    fsync_directory(directory.fd)
    directory.verify()


class StarterConflict(ValueError):
    """The folder contains something outside the exact starter manifest."""


def starter_subset(
    root: Directory, public: PublicSetup, kinds: list[str], *, ignored: tuple[str, ...] = (),
) -> tuple[dict[str, str], set[str]]:
    """Verify every entry before retrying, including all empty collection directories."""
    files = starter_files(public, kinds)
    directories = {COLLECTIONS[kind] for kind in kinds} | {"Templates"}
    present: set[str] = set()
    contents: dict[str, bytes] = {}

    def scan(directory: Directory, prefix: str) -> None:
        directory.verify()
        with os.scandir(directory.fd) as entries:
            for entry in entries:
                path = prefix + entry.name
                if not prefix and entry.name in ignored:
                    continue
                info = entry.stat(follow_symlinks=False)
                if path in directories and stat.S_ISDIR(info.st_mode):
                    child = directory.child(entry.name, info)
                    try:
                        scan(child, path + "/")
                    finally:
                        os.close(child.fd)
                elif path in files and stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                    size = len(files[path].encode())
                    if info.st_size != size:
                        raise StarterConflict("Starter file size changed.")
                    contents[path] = directory.read(entry.name, info, size)
                else:
                    raise StarterConflict("Unexpected entry in the starter folder.")
                present.add(path)
        directory.verify()

    scan(root, "")
    # A retry can happen days later. Use the original date only after
    # regenerating and comparing every byte, including both date fields.
    dated = contents.get("README.md") or contents.get("INDEX.md")
    if dated:
        match = re.search(rb"(?m)^created: (\d{4}-\d{2}-\d{2})$", dated)
        if not match:
            raise StarterConflict("Missing starter date.")
        try:
            stamp = date.fromisoformat(match[1].decode()).isoformat()
        except ValueError as exc:
            raise StarterConflict("Invalid starter date.") from exc
        files = starter_files(public, kinds, today=stamp)
    if any(data != files[path].encode() for path, data in contents.items()):
        raise StarterConflict("Starter content changed.")
    return files, present


def initialize(
    config: CiaoConfig, workspace: WorkspaceConfig, link: SharedBrainLink,
    public: PublicSetup, categories: list[str], check: Callable[[], None],
) -> dict[str, Any]:
    """The caller holds the live workspace claim. Existing collections are adopted in place."""
    if len(categories) > 12:
        raise ValueError("Use at most twelve categories.")
    kinds = list(dict.fromkeys(_text(kind, 48) for kind in (categories or SUPPORTED_CATEGORIES)))
    if any(kind not in SUPPORTED_CATEGORIES for kind in kinds):
        raise ValueError("Unknown category.")
    registration = ConnectedRegistration.capture(Path(config.state_path).parent)
    with open_registered_brain(config, workspace, registration, link) as root:
        ignored = _ignored(link)
        existing = {"status": "existing", "created": [], "next_step": SETUP_NEXT["existing"]}
        try:
            files, present = starter_subset(root, public, kinds, ignored=ignored)
        except StarterConflict:
            return existing
        # An unrelated linked collection can have the same folder names.
        # Only the exact purpose-bearing README identifies a resumable setup.
        if present and ("README.md" not in present or "INDEX.md" in present):
            return existing
        created = _write_starters(root, public, kinds, files, present, check, ignored=ignored)
        registration.verify()
        return {"status": "initialized", "created": created, "collections": [COLLECTIONS[kind] for kind in kinds]}


def _write_starters(
    root: Directory, public: PublicSetup, kinds: list[str], files: dict[str, str], present: set[str],
    check: Callable[[], None], *, ignored: tuple[str, ...] = (),
) -> list[str]:
    """Write the stock manifest exclusively under the verified root, index last."""
    paths = {path: path.split("/") for path in files}
    if any(len(parts) > 2 or any(not part or part.startswith(".") or "\\" in part for part in parts)
           for parts in paths.values()):
        raise ValueError("Unsafe template path.")
    created: list[str] = []
    expected = set(files) | {COLLECTIONS[kind] for kind in kinds} | {"Templates"}

    def verify_complete(*, before_index: bool = False) -> None:
        check()
        actual, found = starter_subset(root, public, kinds, ignored=ignored)
        if actual != files or found != (expected - {"INDEX.md"} if before_index else expected):
            raise StarterConflict("Starter files changed during setup.")

    if "README.md" not in present:
        _create(root, "README.md", files["README.md"].encode(), check)
        created.append("README.md")
    folders: dict[str, Directory] = {}
    try:
        for kind in kinds:
            if COLLECTIONS[kind] in present:
                continue
            root.verify()
            check()
            os.mkdir(COLLECTIONS[kind], 0o700, dir_fd=root.fd)
        for path in sorted(files, key=lambda key: key == "INDEX.md"):
            if path in present or path == "README.md":
                continue
            if path == "INDEX.md":
                verify_complete(before_index=True)
            parts = paths[path]
            parent = root
            if len(parts) == 2:
                folder = parts[0]
                if folder not in folders:
                    root.verify()
                    check()
                    if folder not in present:
                        os.mkdir(folder, 0o700, dir_fd=root.fd)
                    info = os.stat(folder, dir_fd=root.fd, follow_symlinks=False)
                    folders[folder] = root.child(folder, info)
                parent = folders[folder]
            _create(parent, parts[-1], files[path].encode("utf-8"), check)
            created.append(path)
    finally:
        for child in folders.values():
            os.close(child.fd)
    verify_complete()
    return created
