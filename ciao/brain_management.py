"""Attended shared-brain setup. Never import private content or replace existing files."""

from __future__ import annotations

import os
import re
from collections.abc import Callable
from datetime import date
from pathlib import Path
from typing import Any

from ciao.brain_templates import COLLECTIONS, SUPPORTED_CATEGORIES, render_shared_note, starter_files
from ciao.config import CiaoConfig, SharedBrainLink, WorkspaceConfig
from ciao.fts_search import ConnectedRegistration
from ciao.note_create import MAX_TITLE_CHARS, normalize_description, parse_tags
from ciao.os_support.files import write_all
from ciao.os_support.folder_io import fsync_directory
from ciao.redact import redact_text
from ciao.shared_brain_graph import Directory, open_registered_brain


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
        return {"brain": link.name, "private_routing": settings, "matches": rows,
                "truncated": scan.truncated or len(matches) > limit}


def _create(directory: Directory, name: str, content: bytes, check: Callable[[], None]) -> None:
    directory.verify()
    check()
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory.fd)
    try:
        write_all(fd, content)
        os.fsync(fd)
        if os.fstat(fd).st_size != len(content):
            raise OSError("Incomplete starter file.")
    finally:
        os.close(fd)
    fsync_directory(directory.fd)
    directory.verify()


def initialize(
    config: CiaoConfig, workspace: WorkspaceConfig, link: SharedBrainLink,
    public_purpose: str, categories: list[str], check: Callable[[], None],
) -> dict[str, Any]:
    """The caller holds the live workspace claim. Existing collections are adopted in place."""
    purpose = _text(public_purpose, 300)
    if not purpose or len(categories) > 12:
        raise ValueError("A short public purpose and at most twelve categories are required.")
    kinds = list(dict.fromkeys(_text(kind, 48) for kind in (categories or SUPPORTED_CATEGORIES)))
    files = starter_files(purpose, kinds)
    registration = ConnectedRegistration.capture(Path(config.state_path).parent)
    with open_registered_brain(config, workspace, registration, link) as root:
        with os.scandir(root.fd) as entries:
            if any(entry.name != ".DS_Store" and not (link.kind == "git" and entry.name == ".git")
                   for entry in entries):
                return {"status": "existing", "created": [], "guidance": "Read the existing index and adopt its conventions."}
        created = _write_starters(root, kinds, files, check)
        registration.verify()
        return {"status": "initialized", "created": created, "collections": [COLLECTIONS[kind] for kind in kinds]}


def _write_starters(
    root: Directory, kinds: list[str], files: dict[str, str], check: Callable[[], None],
) -> list[str]:
    """Write the stock manifest exclusively under the verified root, index last."""
    paths = {path: path.split("/") for path in files}
    if any(len(parts) > 2 or any(not part or part.startswith(".") or "\\" in part for part in parts)
           for parts in paths.values()):
        raise ValueError("Unsafe template path.")
    created: list[str] = []
    folders: dict[str, Directory] = {}
    try:
        for kind in kinds:
            root.verify()
            check()
            os.mkdir(COLLECTIONS[kind], 0o700, dir_fd=root.fd)
        for path in sorted(files, key=lambda key: key == "INDEX.md"):
            parts = paths[path]
            parent = root
            if len(parts) == 2:
                folder = parts[0]
                if folder not in folders:
                    root.verify()
                    check()
                    os.mkdir(folder, 0o700, dir_fd=root.fd)
                    info = os.stat(folder, dir_fd=root.fd, follow_symlinks=False)
                    folders[folder] = root.child(folder, info)
                parent = folders[folder]
            _create(parent, parts[-1], files[path].encode("utf-8"), check)
            created.append(path)
    finally:
        for child in folders.values():
            os.close(child.fd)
    return created
