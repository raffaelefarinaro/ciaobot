"""A bounded, read-only projection of a workspace's registered shared brains."""

from __future__ import annotations

import hashlib
import os
import re
import stat
from dataclasses import dataclass, field
from itertools import islice
from pathlib import Path
from typing import Iterator, Literal, TypedDict
from urllib.parse import unquote

from ciao import shared_brain, vault_index
from ciao.config import CiaoConfig, SharedBrainLink, WorkspaceConfig
from ciao.fts_search import ConnectedRegistration, ConnectedWorkspaceChanged
from ciao.os_support import folder_io
from ciao.vault_links import MARKDOWN_LINK_RE, is_escaped, is_link_start

MAX_SHARED_NOTES = 96
MAX_OWN_NOTES = 192
MAX_ENTRIES = 2048
MAX_DEPTH = 12
MAX_FILE_BYTES = 32 * 1024
MAX_FRONTMATTER_CHARS = 8192
MAX_LINK_LINE_CHARS = 2048
MAX_PATH_CHARS = 512
MAX_IGNORE_RULES = 64
MAX_EDGES = 192
MAX_CITATIONS = 192
_SUFFIXES = (".md", ".markdown")
_UNSAFE_PATH = re.compile(r"[\x00-\x1f\x7f\\]")
_SOURCE_LINE = re.compile(r" {0,3}(?:[-*] )?Source: (?P<code>`(?P<ref>[^`\n]+)`)[ \t]*")
_FENCE_LINE = re.compile(r" {0,3}(`{3,}|~{3,})(.*)")
_BACKTICKS = re.compile(r"`+")


class Edge(TypedDict):
    source: str
    target: str


class Node(TypedDict):
    id: str
    title: str
    type: str
    degree: int


class Brain(TypedDict):
    id: str
    name: str
    kind: str
    status: Literal["available", "disabled", "unavailable"]
    truncated: bool
    nodes: list[Node]
    edges: list[Edge]


class Graph(TypedDict):
    workspace: str
    brains: list[Brain]
    connections: list[Edge]
    citations: list[Edge]
    citations_truncated: bool


@dataclass
class Note:
    id: str
    title: str
    type: str
    related: list[str]
    destinations: list[str]
    citations: list[str]


@dataclass
class Scan:
    notes: dict[str, Note] = field(default_factory=dict)
    truncated: bool = False
    entries: int = 0
    files: int = 0


def _opaque_id(kind: str, scope: str, relative: str = "") -> str:
    digest = hashlib.sha256(f"{scope}\0{relative}".encode(errors="surrogatepass")).hexdigest()
    return f"{kind}:{digest}"


def _path_parts(value: str) -> list[str]:
    parts = value.split("/")
    return parts if not (_UNSAFE_PATH.search(value) or any(p in {"", ".", ".."} for p in parts)) else []


def _display(value: str, limit: int) -> str:
    return " ".join(value.encode("utf-8", errors="replace").decode().split())[:limit]


def _related(metadata: dict) -> list[str]:
    refs: list[str] = []
    for key in ("related", "relatedTo"):
        values = metadata.get(key)
        if isinstance(values, str):
            values = [values]
        if isinstance(values, list):
            refs.extend(value.strip() for value in values if isinstance(value, str))
    return refs


def _prose_lines(body: str) -> Iterator[str]:
    fence = ""
    for line in body.split("\n"):
        line = line.removesuffix("\r")
        match = _FENCE_LINE.fullmatch(line)
        if fence:
            if match and match[1].startswith(fence) and not match[2].strip():
                fence = ""
                yield ""
        elif match:
            fence = match[1]
            yield ""
        elif not line.startswith(("    ", "\t")):
            yield line if line.strip() else ""


def _inline_code_spans(prose: str) -> Iterator[tuple[int, int]]:
    # CommonMark pairs backtick runs of exactly the same length, even across
    # lines. Look up the next matching run in one pass instead of rescanning.
    runs = list(_BACKTICKS.finditer(prose))
    next_run: dict[int, int] = {}
    partners: dict[int, int] = {}
    for index in reversed(range(len(runs))):
        width = len(runs[index][0])
        if width in next_run:
            partners[index] = next_run[width]
        next_run[width] = index
    index = 0
    while index < len(runs):
        closing = partners.get(index)
        run = runs[index]
        if closing is not None and not is_escaped(prose, run.start()):
            yield run.start(), runs[closing].end()
            index = closing + 1
        else:
            index += 1


def _body_refs(body: str, scan: Scan) -> tuple[list[str], list[str]]:
    destinations: list[str] = []
    citations: list[str] = []
    for prose in "\n".join(_prose_lines(body)).split("\n\n"):
        spans = dict(_inline_code_spans(prose))
        # Mask the code while preserving line and source positions. The lone
        # exception is an explicitly labelled citation whose span is its own.
        masked = list(prose)
        for start, end in spans.items():
            masked[start:end] = (char if char == "\n" else " " for char in prose[start:end])
        offset = 0
        for original, line in zip(prose.split("\n"), "".join(masked).split("\n"), strict=True):
            if len(line) > MAX_LINK_LINE_CHARS:
                scan.truncated = True
            else:
                source = _SOURCE_LINE.fullmatch(original)
                if source is not None and spans.get(offset + source.start("code")) == offset + source.end("code"):
                    citations.append(source["ref"])
                for match in MARKDOWN_LINK_RE.finditer(line):
                    if is_link_start(line, match.start()) and original[match.start():match.end()] == match[0]:
                        destinations.append(match["angle"] or match["bare"] or "")
            offset += len(line) + 1
    return destinations, citations


def _parse_note(text: str, path: Path, node_id: str, own: bool, scan: Scan) -> Note | None:
    frontmatter = vault_index.FRONTMATTER_RE.match(text)
    metadata: dict = {}
    if frontmatter:
        if frontmatter.end(1) - frontmatter.start(1) > MAX_FRONTMATTER_CHARS:
            scan.truncated = True
        else:
            try:
                metadata = vault_index._parse_frontmatter(text)
            except (RecursionError, ValueError, TypeError):
                scan.truncated = True
    heading = vault_index._first_h1(text)
    if own and not (metadata or heading):
        return None
    title = next(
        (value.strip() for key in ("title", "name")
         if isinstance(value := metadata.get(key), str) and value.strip()),
        heading or path.stem,
    )
    kind = metadata.get("type")
    body = text[frontmatter.end():] if frontmatter else text
    destinations, citations = _body_refs(body, scan)
    return Note(
        node_id, _display(title, 160), (_display(kind, 48) or "note") if isinstance(kind, str) else "note",
        _related(metadata), destinations, citations,
    )


def _ignore_rules(root_fd: int) -> vault_index.VaultIgnore:
    try:
        name = vault_index.VAULT_IGNORE_FILE
        info = os.stat(name, dir_fd=root_fd, follow_symlinks=False)
    except FileNotFoundError:
        return vault_index.VaultIgnore()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_FILE_BYTES:
        raise ValueError("invalid ignore file")
    raw, opened = folder_io.read_regular(root_fd, name, MAX_FILE_BYTES + 1)
    if opened.st_nlink != 1 or opened.st_size > MAX_FILE_BYTES or len(raw) > MAX_FILE_BYTES:
        raise ValueError("invalid ignore file")
    rules: list[vault_index._IgnoreRule] = []
    for line in raw.decode("utf-8-sig").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        # The stock glob compiler uses backtracking regexes. Bound its
        # variable-length searches before matching an untrusted pattern.
        if (len(rules) >= MAX_IGNORE_RULES or len(line) > 128
                or line.count("**") > 1 or line.replace("**", "").count("*") > 1
                or "***" in line):
            raise ValueError("ignore rules exceed graph limits")
        if rule := vault_index._parse_ignore_line(line):
            rules.append(rule)
    return vault_index.VaultIgnore(tuple(rules))


def _scan_directory(
    fd: int, prefix: Path, scan: Scan, limit: int, lifetime: str,
    own_prefix: Path | None, ignore: vault_index.VaultIgnore,
) -> None:
    remaining = MAX_ENTRIES - scan.entries
    with os.scandir(fd) as entries:
        names = [entry.name for entry in islice(entries, remaining + 1)]
    scan.entries += min(len(names), remaining)
    scan.truncated |= len(names) > remaining
    for name in sorted(names[:remaining]):
        if name.startswith(".") or not _path_parts(name):
            continue
        path = prefix / name
        try:
            name.encode()
            relative = path.as_posix()
            if len(relative) > MAX_PATH_CHARS:
                scan.truncated = True
                continue
            if vault_index.is_excluded(path) or ignore.matches(path):
                continue
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if stat.S_ISDIR(info.st_mode):
                if len(path.parts) > MAX_DEPTH or scan.entries >= MAX_ENTRIES or scan.files >= limit * 2:
                    scan.truncated = True
                    continue
                child = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=fd)
                try:
                    _scan_directory(child, path, scan, limit, lifetime, own_prefix, ignore)
                finally:
                    os.close(child)
            elif stat.S_ISREG(info.st_mode) and path.suffix in ((".md",) if own_prefix else _SUFFIXES):
                if vault_index.is_generated_vault_file(name) or info.st_nlink > 1:
                    continue
                if len(scan.notes) >= limit or scan.files >= limit * 2 or info.st_size > MAX_FILE_BYTES:
                    scan.truncated = True
                    continue
                scan.files += 1
                raw, info = folder_io.read_regular(fd, name, MAX_FILE_BYTES + 1)
                if len(raw) > MAX_FILE_BYTES or info.st_size > MAX_FILE_BYTES:
                    scan.truncated = True
                    continue
                if info.st_nlink > 1:
                    continue
                node_id = (own_prefix / path).as_posix() if own_prefix else _opaque_id("shared-note", lifetime, relative)
                row = _parse_note(raw.decode(), path, node_id, own_prefix is not None, scan)
                if row is not None:
                    scan.notes[relative] = row
        except (OSError, UnicodeError):
            scan.truncated = True


def _scan(root: Path, *, lifetime: str = "", own_prefix: Path | None = None, git: bool = False) -> Scan:
    # Starting at "/" makes O_NOFOLLOW apply to the absolute path's ancestors as well.
    parts = (*root.parts[1:], ".")
    fd, chain = folder_io.open_chain("/", parts)
    scan = Scan()
    try:
        if git and not stat.S_ISDIR(os.stat(".git", dir_fd=fd, follow_symlinks=False).st_mode):
            raise ValueError("not a checkout")
        limit = MAX_OWN_NOTES if own_prefix else MAX_SHARED_NOTES
        _scan_directory(fd, Path("."), scan, limit, lifetime, own_prefix, _ignore_rules(fd))
        folder_io.revalidate_chain("/", parts, chain)
    finally:
        os.close(fd)
    return scan


def _local_target(ref: str, notes: dict[str, Note], complete: bool) -> Note | None:
    if ref.endswith(_SUFFIXES):
        return notes.get(ref)
    if not complete:
        return None  # The missing part of the scan could contain an ambiguous extension.
    candidates = [notes[ref + suffix] for suffix in _SUFFIXES if ref + suffix in notes]
    return candidates[0] if len(candidates) == 1 else None


def _local_refs(path: str, note: Note) -> Iterator[str]:
    for ref in note.related:
        if ":" not in ref and _path_parts(ref):
            yield ref
    for destination in note.destinations:
        if vault_index.vault_link_ref(destination):
            ref = unquote(destination.split("#", 1)[0].split("?", 1)[0])
            target = vault_index.resolve_vault_link(path, ref)
            if _path_parts(target):
                yield target


def _brain_edges(scan: Scan) -> tuple[list[Edge], dict[str, int]]:
    pairs: set[tuple[str, str]] = set()
    degree = dict.fromkeys((note.id for note in scan.notes.values()), 0)
    edges: list[Edge] = []
    for path, note in scan.notes.items():
        for ref in _local_refs(path, note):
            target = _local_target(ref, scan.notes, not scan.truncated)
            if target is None or target.id == note.id:
                continue
            pair = (note.id, target.id)
            if pair in pairs or (target.id, note.id) in pairs:
                continue
            if len(edges) == MAX_EDGES:
                scan.truncated = True
                return edges, degree
            pairs.add(pair)
            edges.append({"source": note.id, "target": target.id})
            degree[note.id] += 1
            degree[target.id] += 1
    return edges, degree


def _citations(sources: dict[str, Scan], targets: dict[str, Scan]) -> tuple[list[Edge], bool]:
    seen: set[tuple[str, str]] = set()
    edges: list[Edge] = []
    for source_brain, scan in sources.items():
        for note in scan.notes.values():
            for ref in (*note.related, *note.destinations, *note.citations):
                brain, _, path = ref.partition(":")
                tree = targets.get(brain)
                # Exact path and extension only. No stem/suffix guessing and
                # no filesystem reads from a citation, even for a missing target.
                if tree is None or brain == source_brain or not _path_parts(path):
                    continue
                target = tree.notes.get(path)
                if target is None or (note.id, target.id) in seen:
                    continue
                if len(edges) == MAX_CITATIONS:
                    return edges, True
                seen.add((note.id, target.id))
                edges.append({"source": note.id, "target": target.id})
    return edges, any(scan.truncated for scan in sources.values())


def _registered_links(registration: ConnectedRegistration, workspace: WorkspaceConfig) -> list[SharedBrainLink]:
    registration.verify()
    persisted = (registration.workspaces or {}).get(workspace.name)
    if registration.workspaces is not None and (
        persisted is None
        or (workspace._lifetime_persisted and workspace.lifetime_id != persisted.lifetime_id)
    ):
        raise ConnectedWorkspaceChanged("Workspace registration changed")
    disk = persisted.shared_brains if persisted else []
    live = workspace.shared_brains
    # Equality deliberately leaves out lifetime_id; compare it too. Reusing
    # a name/path after unlink must never authorize the old link's graph.
    if disk != live or [link.lifetime_id for link in disk] != [link.lifetime_id for link in live]:
        raise ConnectedWorkspaceChanged("Shared brain registration changed")
    return disk[:shared_brain.MAX_BRAINS_PER_WORKSPACE]


def build_graph(config: CiaoConfig, workspace: WorkspaceConfig, registration: ConnectedRegistration) -> Graph:
    brains: list[Brain] = []
    connections: list[Edge] = []
    targets: dict[str, Scan] = {}
    name = workspace.name
    for link in _registered_links(registration, workspace):
        scope = f"{name}\0{link.name}\0{link.lifetime_id}"
        brain_id = _opaque_id("shared-brain", scope)
        brain: Brain = {
            "id": brain_id, "name": link.name, "kind": link.kind,
            "status": "unavailable" if link.enabled else "disabled",
            "truncated": False, "nodes": [], "edges": [],
        }
        brains.append(brain)
        if not link.enabled:
            continue
        connections.append({"source": name, "target": brain_id})
        registration.verify()
        if shared_brain.overlaps_protected(config, link.path):
            continue
        try:
            scan = _scan(Path(link.path), lifetime=scope, git=link.kind == "git")
        except (OSError, ValueError):
            continue
        edges, degree = _brain_edges(scan)
        brain["status"] = "available"
        brain["truncated"] = scan.truncated
        brain["edges"] = edges
        brain["nodes"] = [
            {"id": note.id, "title": note.title, "type": note.type, "degree": degree[note.id]}
            for note in scan.notes.values()
        ]
        targets[link.name] = scan

    sources = dict(targets)
    if any(scan.notes for scan in targets.values()):
        try:
            root = config.agent_vault_root(name)
            registration.authorize(root, name, config.workspace_root, config.vault_root)
            sources[""] = _scan(root, own_prefix=Path(name) / root.name)
        except FileNotFoundError:
            pass  # A newly registered workspace may have no notes folder yet.
        except (OSError, ValueError):
            sources[""] = Scan(truncated=True)
    citations, citations_truncated = _citations(sources, targets)
    registration.verify()
    return {
        "workspace": name, "brains": brains, "connections": connections,
        "citations": citations, "citations_truncated": citations_truncated,
    }
