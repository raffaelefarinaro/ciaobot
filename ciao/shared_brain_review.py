"""Bounded evidence reads for Workspace care; no writes to shared brains."""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import stat
import threading
import unicodedata
from collections import Counter
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, ExitStack, contextmanager, nullcontext
from dataclasses import asdict, dataclass, field, replace
from datetime import UTC, date, datetime
from itertools import combinations
from pathlib import Path

from ciao import shared_brain_graph as graph, vault_index
from ciao.config import CiaoConfig, SharedBrainLink, WorkspaceConfig
from ciao.file_kernel import queue_lock, write_queue_atomically
from ciao.fts_search import ConnectedRegistration, ConnectedWorkspaceChanged
from ciao.os_support import folder_io
from ciao.redact import redact_text
from ciao.shared_brain_graph import Directory, read_ignore_rules
from ciao.workspaces import active_registry_owner, registry_owner_scope, workspace_registry_claim

MAX_NOTE_BYTES = 8192
MAX_NOTES_PER_BRAIN = 2
MAX_ENTRIES_PER_BRAIN = 256
MAX_DEPTH = 3
STALE_DAYS = 30
MAX_PATH_CHARS = 200
MAX_REVIEW_CHARS = 360
MAX_REVIEW_BYTES = 4096
_MAX_BUFFER_ENTRIES = 4096
_MAX_RECEIPTS = 64
_BOOKMARK_BYTES = 128 * 1024
_START = "0" * 64
_UNSAFE_TEXT_CATEGORIES = frozenset({"Cc", "Cf", "Cs", "Zl", "Zp"})
# Normalize the non-LF line boundaries recognized by str.splitlines before
# stripping controls, so redaction still sees each complete line.
_NOTE_LINE_BREAKS = re.compile(r"\r\n|[\r\v\f\x1c-\x1e\x85\u2028\u2029]")

RootOpener = Callable[[], AbstractContextManager[Directory]]


@dataclass(frozen=True)
class EvidenceNote:
    path: str
    text: str
    digest: str
    root_identity: tuple[int, int]
    file_identity: tuple[int, int]
    file_version: tuple[int, int, int]  # size, mtime_ns, ctime_ns


class ReviewUnavailable(OSError):
    """This platform or filesystem cannot provide the required evidence."""


@contextmanager
def review_registry_guard(config: CiaoConfig, registration: ConnectedRegistration) -> Iterator[Callable[[], None]]:
    """Hold or reuse the runtime registry claim across synchronous Care handoff."""
    runtime = Path(config.state_path).parent.resolve()
    if registration.registry.parent.resolve() != runtime or registration.registry.name != "workspaces.json":
        raise ConnectedWorkspaceChanged("Review registration belongs to a different runtime")

    active = active_registry_owner(runtime)
    with ExitStack() as stack:
        owner = active
        if owner is None:
            owner = stack.enter_context(workspace_registry_claim(config))
            stack.enter_context(registry_owner_scope(owner))

        def verify() -> None:
            if active_registry_owner(runtime) is not owner:
                raise ConnectedWorkspaceChanged("Review no longer owns the workspace registry")
            registration.verify()

        verify()
        yield verify


def _safe_name(name: str) -> bool:
    return (
        bool(name)
        and not name.startswith(".")
        and all(c.isalnum() or c in " ._-" or unicodedata.category(c).startswith("M") for c in name)
        and redact_text(name) == name
    )


def _parts(path: str) -> list[str]:
    parts = path.split("/")
    if (
        len(path) > MAX_PATH_CHARS or len(parts) > MAX_DEPTH + 1
        or not path.lower().endswith(".md") or not all(map(_safe_name, parts))
    ):
        raise ValueError("Expected a sampled Markdown note path.")
    return parts


def _identity(info: os.stat_result) -> tuple[int, int]:
    return (info.st_dev, info.st_ino)


def _root_pin(directory: Directory) -> folder_io.RegistrationIdentity:
    pin = folder_io.directory_registration_identity(directory.fd)
    if pin is None:
        raise ReviewUnavailable("The sampled root has no persistent directory identity.")
    return pin


def _unsafe_text_char(char: str) -> bool:
    return unicodedata.category(char) in _UNSAFE_TEXT_CATEGORIES


@contextmanager
def _child(directory: Directory, name: str, info: os.stat_result) -> Iterator[Directory]:
    child = directory.child(name, info)
    try:
        yield child
        child.verify()
    finally:
        os.close(child.fd)


def _excluded(path: Path, ignore: vault_index.VaultIgnore, *, is_directory: bool = False) -> bool:
    return vault_index.is_excluded(path) or ignore.matches(path, is_directory=is_directory)


@contextmanager
def _ignore_snapshot(directory: Directory) -> Iterator[vault_index.VaultIgnore]:
    rules = read_ignore_rules(directory)
    yield rules
    if rules != read_ignore_rules(directory):
        raise ReviewUnavailable("The note exclusion rules changed during review.")


def _read(
    directory: Directory, path: str, info: os.stat_result, root_identity: tuple[int, int],
) -> EvidenceNote:
    if (
        not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
        or info.st_size > MAX_NOTE_BYTES or folder_io.is_dataless(info)
    ):
        raise ReviewUnavailable("The note is not a bounded local regular file.")
    raw = directory.read(path.rsplit("/", 1)[-1], info, MAX_NOTE_BYTES)
    decoded = _NOTE_LINE_BREAKS.sub("\n", raw.decode("utf-8"))
    clean = "".join(char for char in decoded if char in "\t\n" or not _unsafe_text_char(char))
    text = redact_text(clean).encode()[:MAX_NOTE_BYTES].decode(errors="ignore")
    return EvidenceNote(
        path, text, hashlib.sha256(raw).hexdigest(), root_identity, _identity(info),
        (info.st_size, info.st_mtime_ns, info.st_ctime_ns),
    )


def read_note(directory: Directory, path: str) -> EvidenceNote:
    """Reread an eligible relative note using an already authorized root."""
    with _ignore_snapshot(directory) as ignore:
        return _read_note(directory, path, ignore)


def _read_note(root: Directory, path: str, ignore: vault_index.VaultIgnore) -> EvidenceNote:
    parts = _parts(path)
    relative = Path(*parts)
    # Some bookkeeping exclusions match only at a specific path depth. The
    # scan never descends through those directories, so a direct read can't either.
    if (
        vault_index.is_generated_vault_file(parts[-1])
        or _excluded(relative, ignore)
        or any(vault_index.is_excluded(parent) for parent in relative.parents if parent.parts)
    ):
        raise ValueError("The note is excluded from review.")
    directory = root
    with ExitStack() as resources:
        for name in parts[:-1]:
            info = os.stat(name, dir_fd=directory.fd, follow_symlinks=False)
            directory = resources.enter_context(_child(directory, name, info))
        info = os.stat(parts[-1], dir_fd=directory.fd, follow_symlinks=False)
        return _read(directory, path, info, _identity(os.fstat(root.fd)))


@dataclass
class _Position:
    path: str
    identity: tuple[int, int]
    version: tuple[int, int] = (0, 0)
    offset: int = 0
    count: int = 0
    digest: str = _START


def _stamp(digest: str, name: str) -> str:
    return hashlib.sha256(bytes.fromhex(digest) + os.fsencode(name)).hexdigest()


class _StalePosition(Exception):
    pass


@contextmanager
def _entries(fd: int, position: _Position) -> Iterator[Iterator[os.DirEntry[str]]]:
    """Resume a kernel directory offset, replaying only its buffered records."""
    try:
        os.lseek(fd, position.offset, os.SEEK_SET)
    except OSError as exc:
        if position.offset:
            raise _StalePosition from exc
        raise ReviewUnavailable("This filesystem does not support directory continuation.") from exc
    replay_count, replay_digest = position.count, position.digest
    position.count, position.digest = 0, _START
    with os.scandir(fd) as stream:

        def take() -> os.DirEntry[str] | None:
            before = os.lseek(fd, 0, os.SEEK_CUR)
            entry = next(stream, None)
            if entry is None:
                return None
            after = os.lseek(fd, 0, os.SEEK_CUR)
            if after != before:
                position.offset, position.count, position.digest = before, 0, _START
            position.count += 1
            if position.count > _MAX_BUFFER_ENTRIES:
                raise ReviewUnavailable("The filesystem did not expose a bounded directory position.")
            position.digest = _stamp(position.digest, entry.name)
            return entry

        digest = _START
        for _ in range(replay_count):
            entry = take()
            if entry is None:
                raise _StalePosition
            digest = _stamp(digest, entry.name)
        if digest != replay_digest:
            raise _StalePosition

        def remaining() -> Iterator[os.DirEntry[str]]:
            while (entry := take()) is not None:
                yield entry

        yield remaining()


def _note(directory: Directory, path: str, ignore: vault_index.VaultIgnore) -> EvidenceNote | None:
    try:
        return _read_note(directory, path, ignore)
    except folder_io.FolderChanged:
        raise
    except (OSError, ValueError):
        return None


def _scan(
    root: Directory, stack: list[_Position], ignore: vault_index.VaultIgnore,
    *, sample_seed: str | None = None,
) -> tuple[list[EvidenceNote], bool]:
    identity = _identity(os.fstat(root.fd))
    pending = MAX_ENTRIES_PER_BRAIN
    limited = False
    notes: list[EvidenceNote] = []
    # Project-restricted scans cannot persist path-bearing continuation stacks.
    # Rank eligible entries per dispatch and open only the winning paths.
    ranked: list[tuple[bytes, str]] = []

    def visit(directory: Directory, depth: int) -> None:
        nonlocal pending, limited
        directory.verify()
        fd = directory.fd
        position = stack[depth]
        info = os.fstat(fd)
        current = _identity(info)
        version = (info.st_mtime_ns, info.st_ctime_ns)
        if position.identity != current:
            position = stack[depth] = _Position(position.path, current)
            del stack[depth + 1:]
            limited = True
        saved_version = position.version
        position.version = version

        def enter(name: str, info: os.stat_result | None = None) -> None:
            nonlocal limited
            path = f"{position.path}/{name}" if position.path else name
            if info is None and _excluded(Path(path), ignore, is_directory=True):
                del stack[depth + 1:]
                return
            with ExitStack() as resources:
                try:
                    expected = info if info is not None else os.stat(name, dir_fd=fd, follow_symlinks=False)
                    child = resources.enter_context(_child(directory, name, expected))
                except folder_io.FolderChanged:
                    raise
                except OSError:
                    limited = True
                    del stack[depth + 1:]
                    return
                if info is not None:
                    stack.append(_Position(path, _identity(os.fstat(child.fd))))
                if pending > 0 and len(notes) < MAX_NOTES_PER_BRAIN:
                    visit(child, depth + 1)

        def inspect(name: str) -> None:
            nonlocal limited
            if not _safe_name(name):
                limited |= not name.startswith(".")
                return
            path = f"{position.path}/{name}" if position.path else name
            if len(path) > MAX_PATH_CHARS:
                limited = True
                return
            if _excluded(Path(path), ignore):
                return
            try:
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            except OSError:
                limited = True
                return
            if stat.S_ISDIR(info.st_mode):
                if _excluded(Path(path), ignore, is_directory=True):
                    return
                if depth < MAX_DEPTH:
                    enter(name, info)
                else:
                    limited = True
            elif name.lower().endswith(".md") and not vault_index.is_generated_vault_file(name):
                if sample_seed is not None:
                    if (
                        not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                        or info.st_size > MAX_NOTE_BYTES or folder_io.is_dataless(info)
                    ):
                        limited = True
                        return
                    rank = hashlib.sha256(f"{sample_seed}\0{path}".encode()).digest()
                    ranked.append((rank, path))
                    if len(ranked) > MAX_NOTES_PER_BRAIN:
                        ranked.remove(max(ranked))
                        limited = True
                    return
                try:
                    notes.append(_read(directory, path, info, identity))
                except folder_io.FolderChanged:
                    raise
                except (OSError, UnicodeError):
                    limited = True

        for attempt in range(2):
            try:
                with _entries(fd, position) as stream:
                    if depth + 1 < len(stack):
                        enter(stack[depth + 1].path.rsplit("/", 1)[-1])
                    if pending <= 0 or len(notes) >= MAX_NOTES_PER_BRAIN:
                        limited = True
                        return
                    for entry in stream:
                        pending -= 1
                        inspect(entry.name)
                        if pending <= 0 or len(notes) >= MAX_NOTES_PER_BRAIN:
                            break
                    if pending <= 0 or len(notes) >= MAX_NOTES_PER_BRAIN:
                        limited = True
                        return
                del stack[depth:]
                return
            except _StalePosition:
                if attempt or saved_version == version:
                    raise ReviewUnavailable("This filesystem did not restore an unchanged directory position.")
                position = stack[depth] = _Position(position.path, current, version)
                del stack[depth + 1:]
                limited = True

    if not stack:
        stack.append(_Position("", identity))
    visit(root, 0)
    for _, path in ranked:
        note = _note(root, path, ignore)
        if note is None:
            limited = True
        else:
            notes.append(note)
    return notes, limited


@dataclass(frozen=True)
class ReviewPage:
    page_id: str
    notes: list[EvidenceNote]
    limited: bool
    unresolved: int = 0
    from_start: bool = False


@dataclass
class PageFindings:
    """Only counts leave the engine. Paths select exact, attended Queue references."""

    counts: Counter[str] = field(default_factory=Counter)
    candidates: set[str] = field(default_factory=set)
    conflicts: set[str] = field(default_factory=set)

    def flag(self, reason: str, *paths: str) -> None:
        self.counts[reason] += 1
        self.candidates.update(paths)
        if reason == "conflict":
            self.conflicts.update(paths)


def _label(value: object) -> str:
    return " ".join(value.casefold().split()) if isinstance(value, str) else ""


def matches_topics(link: SharedBrainLink, note: EvidenceNote) -> bool:
    """Literal phrases only. Folder-level exclusions are enforced earlier by .ciaoignore."""
    def phrases(text: str) -> set[str]:
        return {_label(part) for part in re.split(r"[,;\n]", text) if part.strip()}

    excluded = phrases(link.exclude_topics)
    included = phrases(link.include_topics)
    content = _label(f"{note.path} {note.text}")
    return not any(term in content for term in excluded) and (
        not included or any(term in content for term in included)
    )


def eligible_page(link: SharedBrainLink, page: ReviewPage) -> ReviewPage:
    notes = [note for note in page.notes if matches_topics(link, note)]
    return page if len(notes) == len(page.notes) else replace(page, notes=notes, from_start=False)


def project_health(root: Directory, link: SharedBrainLink, run: str, today: date) -> Counter[str]:
    """Return only aggregate counters. No cursor, locator, signature or evidence leaves this scan."""
    with _ignore_snapshot(root) as ignore:
        notes, limited = _scan(root, [], ignore, sample_seed=run)
        page = eligible_page(link, ReviewPage("", notes, limited, from_start=True))
        counts = inspect_page(page, today).counts
        counts["sampled"] += len(page.notes)
        return counts


def _updated(value: object) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str):
        try:
            return date.fromisoformat(value)
        except ValueError:
            pass
    return None


def inspect_page(page: ReviewPage, today: date) -> PageFindings:
    """Compare within this brain and page only. Never infer a whole graph from a sample."""
    result = PageFindings()
    if page.limited:
        result.flag("limited")
    if not page.notes and page.from_start and not page.limited:
        result.flag("empty")
    scan = graph.Scan(truncated=page.limited or not page.from_start)
    metadata: dict[str, dict] = {}
    for note in page.notes:
        path = note.path
        if not note.text.strip():
            result.flag("blank")
            continue
        front = vault_index.FRONTMATTER_RE.match(note.text)
        body = note.text[front.end():] if front else note.text
        try:
            fields = graph.safe_metadata(note.text)
            heading, destinations, citations = graph._markdown_details(body, scan)
        except (RecursionError, ValueError, TypeError, OverflowError):
            result.flag("limited")
            continue
        if path.casefold() == "readme.md" and heading == "Shared brain" and "INDEX.md" in destinations:
            # The overview alone does not count as a substantive team note.
            if page.from_start and not page.limited and len(page.notes) == 1:
                result.flag("starter")
            continue
        title = _label(fields.get("title")) or _label(fields.get("name")) or heading or Path(path).stem
        kind = _label(fields.get("type"))
        scan.notes[path] = graph.Note(path, title, kind, graph._related(fields), destinations, citations)
        metadata[path] = fields
        if not body.strip():
            result.flag("blank", path)
        updated = _updated(fields.get("updated"))
        if not kind or not updated:
            result.flag("metadata", path)
        observed = updated or datetime.fromtimestamp(note.file_version[1] // 1_000_000_000, UTC).date()
        if (today - observed).days >= STALE_DAYS:
            result.flag("stale", path)

    if scan.truncated and page.from_start and not page.limited:
        result.counts["limited"] = 1
    _, degree = graph._brain_edges(scan)
    for path, node in scan.notes.items():
        if not degree[path] and not node.citations and not any(graph._local_refs(path, node)):
            result.flag("disconnected", path)
    for left, right in combinations((n for n in page.notes if n.path in scan.notes), 2):
        a, b = left.path, right.path
        if a == b:
            continue
        if left.digest == right.digest:
            result.flag("duplicate", a, b)
            continue
        x, y = scan.notes[a], scan.notes[b]
        same_subject = _label(x.title) == _label(y.title)
        if same_subject:
            result.flag("same_title", a, b)
            for key in ("status", "owner", "decision"):
                first, second = _label(metadata[a].get(key)), _label(metadata[b].get(key))
                if first and second and first != second and "[redacted]" not in first + second:
                    result.flag("conflict", a, b)
                    break
        elif not degree[a] and not degree[b]:
            # Require a specific shared topic, not just a common category or folder.
            terms = set(re.findall(r"\w{4,}", _label(x.title))) & set(re.findall(r"\w{4,}", _label(y.title)))
            if len(terms - {"notes", "project", "meeting", "weekly", "update", "review", "team"}) >= 2:
                result.flag("link", a, b)
    return result


_Revision = tuple[str, int, int, int, int, int]  # SHA-256, device, inode, size, mtime, ctime


def _revision(note: EvidenceNote) -> _Revision:
    return (note.digest, *note.file_identity, *note.file_version)


@dataclass
class _Pending:
    page_id: str
    paths: list[str]
    next_stack: list[_Position]
    limited: bool
    revisions: list[_Revision]
    delivered_run: str


@dataclass
class _Link:
    pin: folder_io.RegistrationIdentity
    identity: tuple[int, int]
    stack: list[_Position]
    pending: _Pending | None = None


@dataclass
class _State:
    links: dict[str, _Link] = field(default_factory=dict)
    receipts: dict[str, list[str]] = field(default_factory=dict)


def _sample_page(
    directory: Directory, link: _Link, ignore: vault_index.VaultIgnore, run: str,
) -> tuple[_Pending, list[EvidenceNote]]:
    pending = link.pending
    if pending is not None:
        reread = [_note(directory, path, ignore) for path in pending.paths]
        notes = [note for note in reread if note is not None]
        if len(notes) == len(pending.paths):
            revisions = [_revision(note) for note in notes]
            page_id = pending.page_id if revisions == pending.revisions else secrets.token_hex(16)
            return replace(pending, page_id=page_id, revisions=revisions, delivered_run=run), notes
        # Fall back to the last acknowledged cursor, not this invalid page's
        # continuation. A remaining eligible path still needs to be reviewed.
    stack = [replace(position) for position in link.stack]
    notes, limited = _scan(directory, stack, ignore)
    return _Pending(
        secrets.token_hex(16), [note.path for note in notes], stack, limited,
        [_revision(note) for note in notes], run,
    ), notes


def _positions(raw: list[dict]) -> list[_Position]:
    positions = [
        _Position(**{**item, "identity": tuple(item["identity"]), "version": tuple(item["version"])})
        for item in raw
    ]
    parent = ""
    for level, item in enumerate(positions):
        expected_parent, _, name = item.path.rpartition("/")
        if (
            level > MAX_DEPTH or len(item.path) > MAX_PATH_CHARS
            or (level == 0 and item.path != "")
            or (level > 0 and (not _safe_name(name) or expected_parent != parent))
            or type(item.offset) is not int or not 0 <= item.offset < 2**63
            or type(item.count) is not int or not 0 <= item.count <= _MAX_BUFFER_ENTRIES
            or re.fullmatch(r"[0-9a-f]{64}", item.digest) is None
        ):
            raise ValueError("Invalid directory position.")
        parent = item.path
    return positions


class ReviewRotation:
    """Keep per-workspace review checkpoints in engine-owned runtime storage."""

    def __init__(self, path: Path, *, config: CiaoConfig, registration: ConnectedRegistration):
        self._path = path
        self._config = config
        self._registration = registration
        self._lock = threading.Lock()

    def _load(self) -> _State:
        try:
            fd = os.open(self._path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return _State()
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ReviewUnavailable("The review checkpoint is not a regular file.")
            raw = stream.read(_BOOKMARK_BYTES + 1)
        try:
            if len(raw) > _BOOKMARK_BYTES:
                raise ValueError("Oversized checkpoint.")
            payload = json.loads(raw)
            state = _State(receipts=payload["receipts"])
            for key, item in payload["links"].items():
                page = item["pending"]
                pending = None
                if page is not None:
                    if len(page["paths"]) > MAX_NOTES_PER_BRAIN:
                        raise ValueError("Oversized pending page.")
                    for path in page["paths"]:
                        _parts(path)
                    raw_revisions = page["revisions"]
                    if len(raw_revisions) != len(page["paths"]):
                        raise ValueError("Mismatched pending revisions.")
                    revisions = [
                        (r[0], r[1], r[2], r[3], r[4], r[5])
                        for r in raw_revisions
                    ]
                    pending = _Pending(
                        page["page_id"], page["paths"], _positions(page["next_stack"]), page["limited"],
                        revisions, page["delivered_run"],
                    )
                pin = item["pin"]
                state.links[key] = _Link(
                    (pin[0], pin[1], pin[2]), tuple(item["identity"]), _positions(item["stack"]), pending,
                )
            return state
        except (AttributeError, IndexError, KeyError, RecursionError, TypeError, ValueError) as exc:
            raise ReviewUnavailable("The shared-brain checkpoint could not be read.") from exc

    def _save(
        self, state: _State,
        publish_guard: Callable[[], AbstractContextManager[object]] | None = None,
    ) -> None:
        payload = json.dumps(asdict(state)) + "\n"
        if len(payload.encode()) > _BOOKMARK_BYTES:
            raise ReviewUnavailable("The shared-brain checkpoint would exceed its size cap.")
        write_queue_atomically(self._path, payload, publish_guard=publish_guard)

    def sample(
        self, key: str, open_root: RootOpener, run: str, *, registered_keys: set[str] | None = None,
        deliver: Callable[[ReviewPage], None] | None = None,
    ) -> ReviewPage:
        """Read one page; hand it off synchronously with the registry still owned."""
        with review_registry_guard(self._config, self._registration) as verify:
            with self._lock, queue_lock(self._path):
                state = self._load()
                if run in state.receipts:
                    raise ReviewUnavailable("The care run already acknowledged its pages.")
                removed = state.links.keys() - registered_keys if registered_keys is not None else set()
                if registered_keys is not None and key not in registered_keys:
                    raise ValueError("The sampled link is not registered.")
                for stale_key in removed:
                    del state.links[stale_key]

                with open_root() as directory, _ignore_snapshot(directory) as ignore:
                    pin = _root_pin(directory)
                    identity = _identity(os.fstat(directory.fd))
                    current = state.links.get(key)
                    if current is not None and current.pin != pin:
                        raise ReviewUnavailable("The sampled root pin changed.")
                    if current is None or current.identity != identity:
                        # A verified remount can change the descriptor's device
                        # number. Reopen from the start; old offsets and page
                        # revisions are only valid on the earlier placement.
                        current = state.links[key] = _Link(pin, identity, [])
                    pending, notes = _sample_page(directory, current, ignore, run)

                if current.pending != pending or removed:
                    current.pending = pending

                    @contextmanager
                    def publish() -> Iterator[None]:
                        verify()
                        yield

                    self._save(state, publish)
            page = ReviewPage(pending.page_id, notes, pending.limited, from_start=not current.stack)
            verify()
            if deliver is not None:
                deliver(page)
            return page

    def receipt(self, run: str) -> list[str] | None:
        """Recover the committed acknowledgment without sampling another page."""
        with review_registry_guard(self._config, self._registration) as verify:
            with self._lock, queue_lock(self._path):
                receipt = self._load().receipts.get(run)
            verify()
            return receipt

    def prune_links(self, keep: set[str]) -> None:
        """Forget revoked paths without changing other links or opaque receipts."""
        self._prune_links(lambda keys: keys - keep)

    def forget_links(self, keys: set[str]) -> None:
        """Forget only the specified link entries, including their pending paths."""
        self._prune_links(keys.intersection)

    def _prune_links(self, select_removed: Callable[[set[str]], set[str]]) -> None:
        with (
            review_registry_guard(self._config, self._registration) as verify,
            self._lock,
            queue_lock(self._path),
            ExitStack() as files,
        ):
            parent = folder_io.open_directory_nofollow(str(self._path.parent))
            files.callback(os.close, parent)
            state = self._load()
            removed = select_removed(set(state.links))

            @contextmanager
            def publish() -> Iterator[None]:
                verify()
                yield

            if removed:
                for key in removed:
                    del state.links[key]
                self._save(state, publish)
            # A previous replace may be visible despite a failed directory sync.
            # Confirm durability even when a retry has no entries left to remove.
            verify()
            if _identity(os.fstat(parent)) != _identity(self._path.parent.stat(follow_symlinks=False)):
                raise ReviewUnavailable("The checkpoint directory changed.")
            folder_io.fsync_directory(parent)

    def acknowledge(
        self, run: str, open_roots: dict[str, RootOpener], page_ids: list[str],
        *, publish_guard: Callable[[], AbstractContextManager[object]] | None = None,
    ) -> None:
        """Advance exactly these pages after the caller's Queue capture is durable."""
        with (
            review_registry_guard(self._config, self._registration) as verify,
            self._lock,
            queue_lock(self._path),
        ):
            state = self._load()
            receipt = state.receipts.get(run)
            if receipt is not None and sorted(receipt) == sorted(page_ids):
                return
            delivered = {
                key: link.pending for key, link in state.links.items()
                if link.pending is not None and link.pending.delivered_run == run
            }
            if (
                receipt is not None or not delivered or delivered.keys() - open_roots.keys()
                or sorted(page_ids) != sorted(page.page_id for page in delivered.values())
            ):
                raise ValueError("Acknowledge exactly the pages read by this care run.")
            for key, page in delivered.items():
                state.links[key].stack = page.next_stack
                state.links[key].pending = None
            state.receipts[run] = page_ids
            if len(state.receipts) > _MAX_RECEIPTS:
                del state.receipts[next(iter(state.receipts))]

            @contextmanager
            def validate_sources() -> Iterator[None]:
                with (publish_guard or nullcontext)():
                    for key, page in delivered.items():
                        with open_roots[key]() as directory, _ignore_snapshot(directory) as ignore:
                            link = state.links[key]
                            if _root_pin(directory) != link.pin or _identity(os.fstat(directory.fd)) != link.identity:
                                raise ValueError("The sampled root changed.")
                            notes = [_note(directory, path, ignore) for path in page.paths]
                            revisions = [_revision(note) for note in notes if note is not None]
                            if revisions != page.revisions:
                                raise ValueError("A sampled source changed; read a fresh sample.")
                    verify()
                    yield

            self._save(state, validate_sources)


def review_context(text: str) -> str:
    """Keep useful plain-language details without adding queue fields or known secrets."""
    if len(text) > MAX_REVIEW_BYTES:
        raise ValueError("Review context is too large.")
    if any(_unsafe_text_char(c) and c not in "\t\r\n" for c in text):
        raise ValueError("Review context must be plain text.")
    if len(text.encode("utf-8")) > MAX_REVIEW_BYTES:
        raise ValueError("Review context is too large.")
    lines = text.splitlines()
    safe = [line for line in lines if redact_text(line) == line]
    clean = " ".join(" ".join(safe).split()).translate(str.maketrans(";[]", ",()"))
    hidden = " Sensitive detail omitted." if len(safe) < len(lines) else ""
    if not clean or len(clean) + len(hidden) > MAX_REVIEW_CHARS or redact_text(clean) != clean:
        raise ValueError(f"Use 1–{MAX_REVIEW_CHARS} characters of shareable review context.")
    return clean + hidden


def rotation_key(workspace: str, link: SharedBrainLink) -> str:
    scope = (workspace, link.name, link.lifetime_id, link.kind, link.identity, link.path)
    # Preserve existing receipts for links with no topic rules. A narrower
    # scope must invalidate previously signed locators and pending paths.
    topics = (link.include_topics, link.exclude_topics) if link.include_topics or link.exclude_topics else ()
    return hashlib.sha256(json.dumps((*scope, *topics)).encode()).hexdigest()


def registered_rotation_keys(workspace: WorkspaceConfig) -> set[str]:
    """Keep pending pages for links paused in Settings."""
    return {rotation_key(workspace.name, link) for link in workspace.shared_brains}


def enabled_links(workspace: WorkspaceConfig) -> tuple[SharedBrainLink, ...]:
    """Workspace-wide Care and its Queue have no project authorization."""
    return tuple(link for link in workspace.shared_brains if link.enabled and not link.project_ids)
