"""A bounded, read-only projection of a workspace's registered shared brains."""

from __future__ import annotations

import hashlib
import logging
import os
import stat
import threading
import unicodedata
from concurrent.futures import Future
from contextlib import contextmanager
from dataclasses import dataclass, field
from itertools import islice
from pathlib import Path
from typing import Iterator, Literal, TypedDict
from urllib.parse import unquote

import yaml
from markdown_it import MarkdownIt
from markdown_it.token import Token

from ciao import shared_brain, vault_index
from ciao.config import CiaoConfig, SharedBrainLink, WorkspaceConfig
from ciao.fts_search import ConnectedRegistration, ConnectedWorkspaceChanged
from ciao.os_support import folder_io

logger = logging.getLogger(__name__)

# The chat turn asks for this on the event loop, so it bounds the stall there.
CHAT_FOLDER_TIMEOUT_S = 1.0
_stalled_folders: set[str] = set()
_stalled_folders_lock = threading.Lock()

MAX_SHARED_NOTES = 96
MAX_OWN_NOTES = 192
MAX_ENTRIES = 2048
MAX_DEPTH = 12
MAX_FILE_BYTES = 32 * 1024
MAX_FRONTMATTER_CHARS = 8192
MAX_LINK_LINE_CHARS = 2048
MAX_PATH_CHARS = 512
MAX_IGNORE_RULES = 64
MAX_GIT_CONFIG_BYTES = 32 * 1024
MAX_EDGES = 192
MAX_CITATIONS = 192
_SUFFIXES = (".md", ".markdown")
_MARKDOWN = MarkdownIt("commonmark", {"html": True, "linkify": False, "store_labels": True})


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
    aliases: list[str] = field(default_factory=list)


@dataclass
class Scan:
    notes: dict[str, Note] = field(default_factory=dict)
    truncated: bool = False
    entries: int = 0
    files: int = 0


def _absolute_parts(path: Path) -> tuple[str, ...]:
    if not path.is_absolute() or ".." in path.parts or path.anchor != "/":
        raise ValueError("expected a canonical absolute folder")
    return path.parts[1:]


def _casefolded(path: Path) -> tuple[str, ...]:
    return tuple(unicodedata.normalize("NFC", part.casefold()) for part in path.parts)


@dataclass(frozen=True)
class ProtectedRoots:
    paths: tuple[tuple[str, ...], ...]
    roots: frozenset[folder_io.DirectoryIdentity]
    ancestors: frozenset[folder_io.DirectoryIdentity]

    def require_mount_disjoint(self, fd: int, mount: int) -> None:
        for placement in folder_io.full_filesystem_mounts(fd, mount):
            folded = _casefolded(placement)
            if any(folded[:len(protected)] == protected for protected in self.paths):
                raise ValueError("shared filesystem is also mounted inside a protected root")
            parts = _absolute_parts(placement)
            if not parts:
                continue  # Any protected root at "/" already failed the path check.
            parent_fd, chain = folder_io.open_chain("/", parts)
            try:
                ancestry = folder_io.directory_ancestry(parent_fd)
                if ancestry != tuple(reversed(chain)):
                    raise ValueError("mount placement ancestry changed")
                named = os.stat(parts[-1], dir_fd=parent_fd, follow_symlinks=False)
                if (
                    stat.S_ISLNK(named.st_mode)
                    or folder_io.DirectoryIdentity.from_stat(named) in self.roots
                    or not self.roots.isdisjoint(ancestry)
                ):
                    raise ValueError("shared filesystem overlaps a protected mount placement")
            finally:
                os.close(parent_fd)

    def require_disjoint(self, path: Path, ancestry: tuple[folder_io.DirectoryIdentity, ...],
                         *, missing_leaf: bool = False) -> None:
        folded = _casefolded(path)
        if (
            any(folded[:len(protected)] == protected or protected[:len(folded)] == folded
                for protected in self.paths)
            or (not missing_leaf and ancestry[0] in self.ancestors)
            or not self.roots.isdisjoint(ancestry)
        ):
            raise ValueError("shared folder overlaps a protected root")


def _protected_roots(config: CiaoConfig, registration: ConnectedRegistration) -> ProtectedRoots:
    # Only the pinned registry is authority. Include raw and resolved spellings
    # for every root, including one newly registered by another engine process.
    paths = {config.workspace_root, config.vault_root, Path(config.state_path).parent}
    for workspace in (registration.workspaces or {}).values():
        root = Path(workspace.vault_root).expanduser()
        if root.is_absolute():
            paths.add(root)
        else:
            paths.add(config.workspace_root / root)
            if len(root.parts) == 1:
                paths.add(config.vault_root / root)
    try:
        resolved = {path.resolve() for path in paths}
    except RuntimeError as exc:
        raise ValueError("could not resolve protected roots") from exc
    roots: set[folder_io.DirectoryIdentity] = set()
    ancestors: set[folder_io.DirectoryIdentity] = set()
    for path in resolved:
        try:
            fd, chain = folder_io.open_chain("/", (*_absolute_parts(path), "."))
        except FileNotFoundError:
            continue
        try:
            ancestry = folder_io.directory_ancestry(fd)
            if ancestry != tuple(reversed(chain)):
                raise ValueError("protected root changed")
            roots.add(ancestry[0])
            ancestors.update(ancestry)
        finally:
            os.close(fd)
    return ProtectedRoots(tuple(sorted(map(_casefolded, paths | resolved))), frozenset(roots), frozenset(ancestors))


@dataclass(frozen=True)
class Directory:
    fd: int
    parts: tuple[str, ...]
    chain: tuple[folder_io.DirectoryIdentity, ...]
    mount: int
    protected: frozenset[folder_io.DirectoryIdentity] = frozenset()

    def verify(self) -> None:
        folder_io.revalidate_chain("/", (*self.parts, "."), list(self.chain))
        if folder_io.directory_ancestry(self.fd) != self.chain[::-1]:
            raise folder_io.FolderChanged("directory moved out of its approved ancestry")

    def child(self, name: str, expected: os.stat_result) -> Directory:
        if not stat.S_ISDIR(expected.st_mode) or folder_io.is_dataless(expected):
            raise OSError("directory is not locally available")
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=self.fd)
        try:
            opened = os.fstat(fd)
            identity = folder_io.DirectoryIdentity.from_stat(opened)
            if (
                not identity.matches(expected) or identity.dev != self.chain[-1].dev
                or folder_io.mount_identity(fd) != self.mount or identity in self.protected
                or folder_io.is_dataless(opened)
            ):
                raise folder_io.FolderChanged("directory changed or crosses a filesystem")
            child = Directory(fd, (*self.parts, name), (*self.chain, identity), self.mount, self.protected)
            child.verify()
        except BaseException:
            os.close(fd)
            raise
        return child

    def read(self, name: str, expected: os.stat_result, limit: int) -> bytes:
        identity = folder_io.DirectoryIdentity.from_stat(expected)

        def validate(fd: int, opened: os.stat_result) -> None:
            if (
                not identity.matches(opened) or opened.st_nlink != 1 or opened.st_size > limit
                or opened.st_dev != self.chain[-1].dev or folder_io.mount_identity(fd) != self.mount
                or folder_io.is_dataless(opened)
                or opened.st_ctime_ns != expected.st_ctime_ns
                or opened.st_mtime_ns != expected.st_mtime_ns
                or opened.st_size != expected.st_size
            ):
                raise OSError("file is not a single-link note within the approved directory")
            self.verify()

        raw, _ = folder_io.read_regular(self.fd, name, limit + 1, validate_open=validate)
        self.verify()
        named = os.stat(name, dir_fd=self.fd, follow_symlinks=False)
        if (
            not identity.matches(named) or named.st_nlink != 1 or len(raw) != expected.st_size
            or named.st_size != expected.st_size or named.st_ctime_ns != expected.st_ctime_ns
            or named.st_mtime_ns != expected.st_mtime_ns
        ):
            raise OSError("file changed while reading")
        return raw


def _opaque_id(kind: str, scope: str, relative: str = "") -> str:
    digest = hashlib.sha256(f"{scope}\0{relative}".encode(errors="surrogatepass")).hexdigest()
    return f"{kind}:{digest}"


def _path_parts(value: str) -> list[str]:
    parts = value.split("/")
    unsafe = any(ord(char) < 32 or char in "\\\x7f" for char in value)
    return parts if not (unsafe or any(p in {"", ".", ".."} for p in parts)) else []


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


def _markdown_details(body: str, scan: Scan) -> tuple[str, list[str], list[str]]:
    heading = ""
    destinations: list[str] = []
    citations: list[str] = []
    # Tokenize the intact document: dropping a long line before block parsing
    # can remove a fence or comment opener and turn its contents into examples.
    lines = body.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    overlong_lines = {index for index, line in enumerate(lines) if len(line) > MAX_LINK_LINE_CHARS}

    def overlong_span(span: list[int] | None) -> bool:
        return span is not None and any(index in overlong_lines for index in range(span[0], span[1]))

    env: dict = {}
    tokens = _MARKDOWN.parse(body, env)
    overlong_references = {
        label for label, definition in env.get("references", {}).items()
        if overlong_span(definition.get("map"))
    }
    scan.truncated |= bool(overlong_references)
    for index, token in enumerate(tokens):
        if token.type != "inline" or not token.children:
            continue
        parts = token.children
        if index and tokens[index - 1].type == "heading_open" and tokens[index - 1].tag == "h1" and not heading:
            heading = "".join(part.content for part in parts if part.type in {"text", "code_inline", "image"})
        if overlong_span(token.map):
            scan.truncated = True
            continue
        # A Source line is a text label followed by exactly one inline code
        # token. An actual Markdown link can contain code in its label.
        line_parts: list[Token] = []
        for part in parts:
            if (
                part.type == "link_open" and part.markup != "autolink"
                and part.meta.get("label") not in overlong_references
            ):
                href = part.attrGet("href")
                if isinstance(href, str):
                    destinations.append(href)
            if part.type in {"softbreak", "hardbreak"}:
                _source_citation(line_parts, citations)
                line_parts = []
            else:
                line_parts.append(part)
        _source_citation(line_parts, citations)
    return heading, destinations, citations


def is_starter_overview(text: str) -> bool:
    """Recognize the README a setup writes first, whatever its purpose says."""
    front = vault_index.FRONTMATTER_RE.match(text)
    heading, destinations, _ = _markdown_details(text[front.end():] if front else text, Scan())
    return heading == "Shared brain" and "INDEX.md" in destinations


def _source_citation(parts: list[Token], citations: list[str]) -> None:
    if len(parts) == 3 and parts[-1].type == "text" and not parts[-1].content.strip():
        parts = parts[:-1]
    if (
        len(parts) == 2 and parts[0].type == "text" and parts[0].content == "Source: "
        and parts[1].type == "code_inline"
    ):
        citations.append(parts[1].content)


def safe_metadata(text: str) -> dict:
    """Reject YAML expansion before construction in graph, lookup and Care."""
    front = vault_index.FRONTMATTER_RE.match(text)
    if not front:
        return {}
    if front.end(1) - front.start(1) > MAX_FRONTMATTER_CHARS:
        raise ValueError("Oversized metadata")
    try:
        if any(isinstance(token, yaml.tokens.AliasToken)
               for token in yaml.scan(front.group(1), Loader=vault_index.SAFE_YAML_LOADER)):
            raise ValueError("Unsupported YAML alias")
        return vault_index._parse_frontmatter(text)
    except (yaml.YAMLError, RecursionError, TypeError, OverflowError) as exc:
        raise ValueError("Invalid metadata") from exc


def _parse_note(text: str, path: Path, node_id: str, own: bool, scan: Scan) -> Note | None:
    frontmatter = vault_index.FRONTMATTER_RE.match(text)
    metadata: dict = {}
    if frontmatter:
        try:
            metadata = safe_metadata(text)
        except ValueError:
            scan.truncated = True
    body = text[frontmatter.end():] if frontmatter else text
    heading, destinations, citations = _markdown_details(body, scan)
    if own and not (metadata or heading):
        return None
    title = next(
        (value.strip() for key in ("title", "name")
         if isinstance(value := metadata.get(key), str) and value.strip()),
        heading or path.stem,
    )
    kind = metadata.get("type")
    aliases = metadata.get("aliases")
    return Note(
        node_id, _display(title, 160), (_display(kind, 48) or "note") if isinstance(kind, str) else "note",
        _related(metadata), destinations, citations,
        [_display(item, 200) for item in aliases[:32] if isinstance(item, str)] if isinstance(aliases, list) else [],
    )


def read_ignore_rules(root: Directory) -> vault_index.VaultIgnore:
    """Read bounded ignore rules through a pinned directory."""
    try:
        name = vault_index.VAULT_IGNORE_FILE
        info = os.stat(name, dir_fd=root.fd, follow_symlinks=False)
    except FileNotFoundError:
        return vault_index.VaultIgnore()
    if (
        not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_FILE_BYTES
        or folder_io.is_dataless(info)
    ):
        raise ValueError("invalid ignore file")
    raw = root.read(name, info, MAX_FILE_BYTES)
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
    directory: Directory, prefix: Path, scan: Scan, limit: int, lifetime: str,
    own_prefix: Path | None, ignore: vault_index.VaultIgnore,
) -> None:
    directory.verify()
    fd = directory.fd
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
                if ignore.matches(path, is_directory=True):
                    continue
                if len(path.parts) > MAX_DEPTH or scan.entries >= MAX_ENTRIES or scan.files >= limit * 2:
                    scan.truncated = True
                    continue
                child = directory.child(name, info)
                try:
                    _scan_directory(child, path, scan, limit, lifetime, own_prefix, ignore)
                finally:
                    os.close(child.fd)
            elif stat.S_ISREG(info.st_mode) and path.suffix in ((".md",) if own_prefix else _SUFFIXES):
                if vault_index.is_generated_vault_file(name):
                    continue
                if info.st_nlink != 1 or folder_io.is_dataless(info):
                    scan.truncated = True
                    continue
                if len(scan.notes) >= limit or scan.files >= limit * 2 or info.st_size > MAX_FILE_BYTES:
                    scan.truncated = True
                    continue
                scan.files += 1
                raw = directory.read(name, info, MAX_FILE_BYTES)
                node_id = (own_prefix / path).as_posix() if own_prefix else _opaque_id("shared-note", lifetime, relative)
                row = _parse_note(raw.decode(), path, node_id, own_prefix is not None, scan)
                if row is not None:
                    scan.notes[relative] = row
            elif path.suffix in _SUFFIXES:
                scan.truncated = True
        except folder_io.FolderChanged:
            raise
        except (OSError, UnicodeError):
            scan.truncated = True
    directory.verify()


def _git_config(root: Directory, link: SharedBrainLink) -> tuple[folder_io.DirectoryIdentity, list[bytes | None]]:
    metadata = root.child(".git", os.stat(".git", dir_fd=root.fd, follow_symlinks=False))
    try:
        if folder_io.stat_entry(metadata.fd, "commondir") is not None:
            raise ValueError("the Git directory is not standalone")
        observed: list[bytes | None] = []

        def read(name: str) -> bytes | None:
            info = folder_io.stat_entry(metadata.fd, name)
            data = metadata.read(name, info, MAX_GIT_CONFIG_BYTES) if info is not None else None
            observed.append(data)
            return data

        if not shared_brain.git_config_matches(link, read):
            raise ValueError("the registered origin changed or has no approval")
        return metadata.chain[-1], observed
    finally:
        os.close(metadata.fd)


@contextmanager
def _open_scan_root(
    root: Path, *, link: SharedBrainLink | None = None, protected: ProtectedRoots | None = None,
) -> Iterator[Directory]:
    # Starting at "/" makes O_NOFOLLOW apply to the absolute path's ancestors as well.
    parts = _absolute_parts(root)
    fd, chain = folder_io.open_chain("/", (*parts, "."))
    try:
        if folder_io.is_dataless(os.fstat(fd)):
            raise OSError("directory is not locally available")
        directory = Directory(
            fd, parts, tuple(chain), folder_io.mount_identity(fd),
            protected.roots if protected is not None else frozenset(),
        )
        directory.verify()
        git_config = None
        if link is not None and protected is not None:
            protected.require_disjoint(root, directory.chain[::-1])
            protected.require_mount_disjoint(directory.fd, directory.mount)
            identity = folder_io.directory_registration_identity(fd)
            if identity is None or identity != link.directory_identity:
                raise ValueError("the registered folder was replaced or was never pinned")
            if link.kind == "git":
                git_config = _git_config(directory, link)
        yield directory
        if link is not None and git_config is not None and git_config != _git_config(directory, link):
            raise ValueError("the registered origin config changed during the read")
        directory.verify()
        if protected is not None:
            protected.require_mount_disjoint(directory.fd, directory.mount)
    finally:
        os.close(fd)


def chat_folder_available(link: SharedBrainLink) -> bool:
    """Check the pinned folder and approved Git config without a subprocess."""
    if link.directory_identity is None:
        return False
    try:
        with _open_scan_root(Path(link.path)) as root:
            if folder_io.directory_registration_identity(root.fd) != link.directory_identity:
                return False
            if link.kind == "git" and link.sync_approval:
                _git_config(root, link)
            return True
    except (OSError, ValueError):
        return False


def _chat_folder_state(config: CiaoConfig, link: SharedBrainLink) -> tuple[bool, str]:
    if shared_brain.link_problem(config, link) or not chat_folder_available(link):
        return False, ""
    fetched = shared_brain.fetched_at(link.path) if link.kind == "git" else None
    return True, (fetched or "")[:10]


def chat_folder_state(config: CiaoConfig, link: SharedBrainLink) -> tuple[bool, str]:
    """(available, last fetch date) for one link, within ``CHAT_FOLDER_TIMEOUT_S``.

    Opening a folder can block for as long as macOS waits on a privacy prompt,
    or a cloud or network volume stops answering, and an open cannot be
    cancelled. The check runs on its own daemon thread. A folder that missed
    the limit reads as unavailable at once until that thread returns, so it
    costs one short wait and one thread, never a frozen engine.
    """
    key = link.path
    with _stalled_folders_lock:
        if key in _stalled_folders:
            return False, ""
    future: Future[tuple[bool, str]] = Future()

    def check() -> None:
        try:
            result = _chat_folder_state(config, link)
        except BaseException as exc:  # noqa: BLE001 - re-raised by the caller's result()
            outcome: tuple[tuple[bool, str] | None, BaseException | None] = (None, exc)
        else:
            outcome = (result, None)
        with _stalled_folders_lock:
            _stalled_folders.discard(key)
            if outcome[1] is not None:
                future.set_exception(outcome[1])
            elif outcome[0] is not None:
                future.set_result(outcome[0])

    threading.Thread(target=check, name="shared-brain-check", daemon=True).start()
    try:
        return future.result(CHAT_FOLDER_TIMEOUT_S)
    except TimeoutError:
        with _stalled_folders_lock:
            if not future.done():
                _stalled_folders.add(key)
        logger.warning(
            "Shared brain %r did not open within %.0f s and is unavailable for now. "
            "On macOS, check for an unanswered permission prompt.", link.name, CHAT_FOLDER_TIMEOUT_S,
        )
        return False, ""


def _scan(
    root: Path, *, lifetime: str = "", own_prefix: Path | None = None,
    link: SharedBrainLink | None = None, protected: ProtectedRoots | None = None,
) -> Scan:
    scan = Scan()
    with _open_scan_root(root, link=link, protected=protected) as directory:
        limit = MAX_OWN_NOTES if own_prefix else MAX_SHARED_NOTES
        _scan_directory(directory, Path("."), scan, limit, lifetime, own_prefix, read_ignore_rules(directory))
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


def _citation_refs(note: Note) -> Iterator[str]:
    yield from note.related
    yield from note.citations
    for destination in note.destinations:
        brain, delimiter, path = destination.partition(":")
        if delimiter and "#" not in path and "?" not in path:
            yield f"{brain}:{unquote(path)}"


def _citations(sources: dict[str, Scan], targets: dict[str, Scan]) -> tuple[list[Edge], bool]:
    seen: set[tuple[str, str]] = set()
    edges: list[Edge] = []
    for source_brain, scan in sources.items():
        for note in scan.notes.values():
            for ref in _citation_refs(note):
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
    return disk


def _overlaps_brain(registration: ConnectedRegistration, link: SharedBrainLink) -> bool:
    return shared_brain.nested_brain_paths(
        link.path, (other.path for workspace in (registration.workspaces or {}).values()
                    for other in workspace.shared_brains),
    )


@contextmanager
def open_registered_brain(
    config: CiaoConfig, workspace: WorkspaceConfig, registration: ConnectedRegistration,
    link: SharedBrainLink,
) -> Iterator[Directory]:
    """Open one enabled registration through the shared graph read boundary."""
    registered = next(
        (entry for entry in _registered_links(registration, workspace)
         if entry == link and entry.lifetime_id == link.lifetime_id),
        None,
    )
    if (registered is None or not registered.enabled or registered.directory_identity is None
            or _overlaps_brain(registration, registered)):
        raise ValueError("The linked brain is disabled or not pinned.")
    protected = _protected_roots(config, registration)
    with _open_scan_root(Path(registered.path), link=registered, protected=protected) as directory:
        yield directory
    if protected != _protected_roots(config, registration):
        raise ConnectedWorkspaceChanged("Protected roots changed during the read")
    registration.verify()


def build_graph(config: CiaoConfig, workspace: WorkspaceConfig, registration: ConnectedRegistration) -> Graph:
    brains: list[Brain] = []
    connections: list[Edge] = []
    targets: dict[str, Scan] = {}
    name = workspace.name
    registered = _registered_links(registration, workspace)
    links = registered[:shared_brain.MAX_BRAINS_PER_WORKSPACE]
    protected = _protected_roots(config, registration) if any(
        link.enabled and link.directory_identity is not None for link in links
    ) else None
    incomplete = any(link.enabled for link in registered[len(links):])
    for link in links:
        scope = f"{name}\0{link.name}\0{link.lifetime_id}"
        brain_id = _opaque_id("shared-brain", scope)
        brain: Brain = {
            "id": brain_id, "name": link.name, "kind": link.kind,
            "status": "unavailable" if link.enabled else "disabled",
            "truncated": link.enabled, "nodes": [], "edges": [],
        }
        brains.append(brain)
        if not link.enabled:
            continue
        connections.append({"source": name, "target": brain_id})
        registration.verify()
        if protected is None or link.directory_identity is None or _overlaps_brain(registration, link):
            incomplete = True
            continue
        try:
            scan = _scan(Path(link.path), lifetime=scope, link=link, protected=protected)
        except (OSError, ValueError):
            incomplete = True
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
    if protected is not None and protected != _protected_roots(config, registration):
        raise ConnectedWorkspaceChanged("protected roots changed during the read")
    registration.verify()
    return {
        "workspace": name, "brains": brains, "connections": connections,
        "citations": citations, "citations_truncated": incomplete or citations_truncated,
    }
