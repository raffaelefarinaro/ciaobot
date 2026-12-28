"""One structure for every project: a short main note and a log beside it.

A project folder ``projects/active/<folder>/`` holds ``<folder>.md``, what is true
now, and ``log.md``, what happened. This module finds folders that differ, settles
the file layout without a model, and applies an agent's sorting of a note's
content. The agent only names blocks by id; the text is moved here, verbatim, so
a sort can misplace a line but never lose or reword one. Behind ``ciao
project-notes`` and the ``projects`` step of Workspace care.

Content is sorted only after the person approves it once per workspace, on the
Unsure list. Completed projects and adopted vaults are never changed.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import time
from collections import Counter
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import yaml

from ciao import project_folder_move, unsure_list
from ciao.file_kernel import QueueLockError, queue_lock, write_queue_atomically
from ciao.vault_index import resolve_vault_link

LOG_NAME = "log.md"
SECTIONS = ("About", "Status", "Open", "Decisions", "Info")
#: Advisory: a longer note is due for sorting, never refused or cut.
SOFT_LIMIT_BYTES = 20 * 1024
#: Kept blocks are judged again after this long while the note is still too long.
REVIEW_DAYS = 30
#: A note edited this recently may be open in a chat: its file is not renamed.
QUIET_SECONDS = 3600
OUTLINE_BLOCKS = 80
PREVIEW_CHARS = 220
BACKUPS_KEPT = 3
STATE_RELATIVE = "Workspace/.care-project-notes.json"
BACKUP_RELATIVE = "Workspace/.care-project-notes"
CONSENT_KIND = "project notes"
CONSENT_TEXT = (
    "Should I keep your project notes short by moving finished items into each project's log? "
    "The text is moved, not rewritten, and a copy of the original is kept."
)
CONSENT_REASON = "this rearranges notes you wrote"

_KEEP = "keep"
_LOG = "log"
_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
_HEADING = re.compile(r"^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$")
_ITEM = re.compile(r"^(?:[-*+]|\d{1,9}[.)])\s+")
#: A section the engine wrote and finds again by its two markers, such as a project's closure.
_MANAGED = re.compile(r"^ {0,3}<!-- (ciao:[\w-]+) -->\s*$")
_MD_LINK = re.compile(r"\]\(<?([^)>\s#]+\.md)(?:#[^)]*)?>?\)")
#: A second main note is a pointer only when its body is one paragraph this short.
_POINTER_MAX_CHARS = 300
_DEFINITION = re.compile(r"(?m)^ {0,3}\[([^\]\n]+)\]:[ \t]*(.*)$")
_FRONT_KEY = re.compile(r"(?m)^([A-Za-z_][\w-]*):")


class ProjectNotesError(RuntimeError):
    """The request was refused and nothing was changed."""


# ── Which file is the main note ───────────────────────────────────────────────

def main_note_names(folder_name: str) -> tuple[str, str]:
    """The file names a project's main note may have, preferred first."""
    return f"{folder_name}.md", "README.md"


def _describes(path: Path) -> bool:
    try:
        with path.open(encoding="utf-8", errors="replace") as handle:
            head = handle.read(16_384)
    except OSError:
        return False
    return bool(re.search(r"(?m)^description:[ \t]*\S", _split_front(head)[0]))


def main_note(folder: Path) -> Path | None:
    """A project folder's main note: ``<folder>.md``, else ``README.md``, else None.

    An older layout kept a project's front matter in ``README.md`` beside a bare
    ``<folder>.md``. When only the README describes the project it stays the main
    note, or the project would lose its description; the check then asks about the two.
    """
    named, readme = (folder / name for name in main_note_names(folder.name))
    if not named.is_file():
        return readme if readme.is_file() else None
    if readme.is_file() and _describes(readme) and not _describes(named):
        return readme
    return named


# ── New files ─────────────────────────────────────────────────────────────────

def section_skeleton() -> str:
    """The standard headings of a new main note, with its log linked."""
    parts = [f"## {name}\n" for name in SECTIONS]
    return "\n".join(parts) + f"\n- [Project log]({LOG_NAME})\n"


def log_text(title: str, today: str) -> str:
    front = yaml.safe_dump(
        {"type": "journal", "title": f"{title} log", "created": today, "updated": today},
        sort_keys=False, allow_unicode=True, width=10_000,
    )
    return f"---\n{front}---\n\n# {title} log\n\nWhat happened in this project, newest first.\n"


# ── Reading a note as blocks ──────────────────────────────────────────────────

@dataclass
class _Node:
    """A heading, or a block of lines that only makes sense together."""

    id: str
    heading: bool
    lines: list[str]
    parents: tuple[int, ...]
    level: int = 0
    title: str = ""

    @property
    def text(self) -> str:
        return "\n".join(self.lines)

    @property
    def digest(self) -> str:
        return hashlib.sha256(self.text.strip().encode()).hexdigest()[:16]


@dataclass
class _Note:
    front: str
    nodes: list[_Node] = field(default_factory=list)


def _split_front(text: str) -> tuple[str, str]:
    match = re.match(r"\A---\r?\n.*?\n---[ \t]*(?:\r?\n|\Z)", text, re.S)
    return (match.group(0), text[match.end():]) if match else ("", text)


def _opened_fence(line: str, *, in_item: bool) -> str:
    """The fence *line* opens, or ''. One may follow a list marker; ```` ```x``` ```` is inline code."""
    if in_item:
        line = _ITEM.sub("", line.strip(), count=1).lstrip()
    match = _FENCE.match(line)
    return match[1] if match and not (match[1][0] == "`" and "`" in match[2]) else ""


def _raw_blocks(lines: list[str]) -> Iterator[list[str]]:
    """Cut a body into headings, list items, paragraphs, tables, comments and fences."""
    block: list[str] = []
    fence = ""
    managed = ""
    comment = False
    in_item = False
    for index, line in enumerate(lines):
        bare = line.rstrip("\r")
        if fence:
            block.append(line)
            closing = _FENCE.match(bare.strip())
            if closing and closing[1][0] == fence[0] and len(closing[1]) >= len(fence) and not closing[2].strip():
                fence = ""
            continue
        if managed:
            block.append(line)
            if bare.strip() == managed:
                yield block
                block, managed = [], ""
            continue
        if comment:
            block.append(line)
            comment = "-->" not in bare
            continue
        marker = _MANAGED.match(bare)
        closing_marker = f"<!-- /{marker[1]} -->" if marker else ""
        if closing_marker and any(later.strip() == closing_marker for later in lines[index + 1:]):
            # Split, the markers would later enclose, and so delete, whatever landed between them.
            if block:
                yield block
            block, in_item, managed = [line], False, closing_marker
            continue
        if not bare.strip():
            # A blank line ends a block unless an indented line continues the list item.
            following = next((later for later in lines[index + 1:] if later.strip()), "")
            if block and in_item and following[:1] in (" ", "\t"):
                block.append(line)
            elif block:
                yield block
                block, in_item = [], False
            continue
        starts_item = bool(_ITEM.match(bare))
        if _HEADING.match(bare) or starts_item:
            if block:
                yield block
            block, in_item = [], starts_item
        opened = _opened_fence(bare, in_item=in_item)
        block.append(line)
        if opened:
            fence = opened
        elif "<!--" in bare and "-->" not in bare.split("<!--", 1)[1]:
            comment = True
        elif not in_item and _HEADING.match(bare):
            yield block
            block = []
    if block:
        yield block


def _parse(text: str) -> _Note:
    front, body = _split_front(text)
    note = _Note(front)
    stack: list[int] = []
    for number, lines in enumerate(_raw_blocks(body.split("\n")), start=1):
        heading = _HEADING.match(lines[0].rstrip("\r")) if len(lines) == 1 else None
        if heading is None:
            note.nodes.append(_Node(f"b{number}", False, lines, tuple(stack)))
            continue
        level = len(heading[1])
        while stack and note.nodes[stack[-1]].level >= level:
            stack.pop()
        note.nodes.append(_Node(f"h{number}", True, lines, tuple(stack), level, heading[2]))
        stack.append(len(note.nodes) - 1)
    return note


def _standard(node: _Node) -> str:
    """The standard section a level-2 heading opens, or ''."""
    title = node.title.strip().casefold()
    return title if node.heading and node.level == 2 and title in {s.casefold() for s in SECTIONS} else ""


def _missing_sections(note: _Note) -> list[str]:
    present = {_standard(node) for node in note.nodes}
    return [name for name in SECTIONS if name.casefold() not in present]


def _line_counts(*texts: str) -> tuple[Counter[str], set[str]]:
    """Every non-blank line, for the check that a sort lost nothing. Headings may change level or merge."""
    lines: Counter[str] = Counter()
    headings: set[str] = set()
    for text in texts:
        for node in _parse(text).nodes:
            if node.heading:
                headings.add(node.title.strip())
            else:
                lines.update(line.strip() for line in node.lines if line.strip())
    return lines, headings


# ── Sorting a note's blocks ───────────────────────────────────────────────────

def _render(blocks: list[str]) -> str:
    """Join blocks, keeping consecutive list items tight."""
    out = ""
    previous_item = False
    for block in blocks:
        block = block.strip("\n").rstrip()
        item = bool(_ITEM.match(block))
        if out:
            out += "\n" if item and previous_item else "\n\n"
        out += block
        previous_item = item
    return out


def sort_note(main: str, log: str, plan: dict[str, str], today: str) -> tuple[str, str]:
    """Move the planned blocks of *main* into its standard sections or *log*, verbatim.

    *plan* maps an outline id to ``keep``, ``log`` or a standard section. A
    heading's destination covers everything under it that has none of its own.
    Raises :class:`ProjectNotesError` when any line would be lost or repeated.
    """
    note = _parse(main)
    nodes = note.nodes
    by_id = {node.id: node for node in nodes}
    allowed = {_KEEP, _LOG, *(name.casefold() for name in SECTIONS)}
    for key, value in plan.items():
        if key not in by_id:
            raise ProjectNotesError(f"unknown id {key}")
        if value not in allowed:
            raise ProjectNotesError(f"unknown destination {value!r} for {key}")
        if by_id[key].heading and by_id[key].level == 1 and value != _KEEP:
            raise ProjectNotesError(f"{key} is the note's title and stays")

    def destination(node: _Node) -> str:
        chain = [node, *(nodes[i] for i in reversed(node.parents))]
        chosen = next((plan[item.id] for item in chain if item.id in plan), _KEEP)
        home = next((_standard(item) for item in chain if _standard(item)), "")
        return _KEEP if chosen == home else chosen

    where = [destination(node) for node in nodes]
    # A heading whose whole content leaves goes with it; a standard one stays.
    children: dict[int, list[int]] = {}
    for index, node in enumerate(nodes):
        for parent in node.parents:
            children.setdefault(parent, []).append(index)
    staying: list[bool] = []
    for index, node in enumerate(nodes):
        if not node.heading:
            staying.append(where[index] == _KEEP)
            continue
        content = [i for i in children.get(index, []) if not nodes[i].heading]
        if node.level == 1 or _standard(node):
            staying.append(True)
        elif content:
            staying.append(any(where[i] == _KEEP for i in content))
        else:
            staying.append(where[index] == _KEEP)

    def moved_to(target: str, base: int) -> tuple[list[str], list[str]]:
        """The blocks bound for *target*: those under no heading, then the rest under the headings they came from."""
        loose: list[str] = []
        out: list[str] = []
        shown: list[int] = []
        for index, node in enumerate(nodes):
            if where[index] != target or (node.heading and staying[index]):
                continue
            has_content = any(not nodes[i].heading for i in children.get(index, []))
            if node.heading and has_content:
                continue  # written with its first block, below
            chain = [
                i for i in (*node.parents, *((index,) if node.heading else ()))
                if nodes[i].level > 1 and not (target != _LOG and _standard(nodes[i]))
            ]
            if not chain:
                loose.append(node.text)
                continue
            common = 0
            while common < min(len(chain), len(shown)) and chain[common] == shown[common]:
                common += 1
            for depth in range(common, len(chain)):
                out.append(f"{'#' * min(6, base + depth)} {nodes[chain[depth]].title}")
            shown = chain
            if not node.heading:
                out.append(node.text)
        return loose, out

    first_section = next((i for i, n in enumerate(nodes) if n.heading and n.level == 2), len(nodes))
    # Everything under each level-2 heading, in place, minus what leaves.
    standard: dict[str, list[str]] = {}
    others: list[str] = []
    home = ""
    for index in range(first_section, len(nodes)):
        node = nodes[index]
        if node.heading and node.level <= 2:
            home = _standard(node)
            if home and staying[index] and home not in standard:
                standard[home] = []
                continue
        if staying[index]:
            (standard[home] if home else others).append(node.text)
    blocks = [nodes[i].text for i in range(first_section) if staying[i]]
    for name in SECTIONS:
        key = name.casefold()
        loose, headed = moved_to(key, 3)
        if key in standard or loose or headed:
            # Text with no heading of its own goes above the first subheading, or it would read as part of it.
            present = standard.get(key, [])
            at = next((i for i, text in enumerate(present) if "\n" not in text and _HEADING.match(text)), len(present))
            blocks += [f"## {name}", *present[:at], *loose, *present[at:], *headed]
    new_main = note.front + ("\n" if note.front else "") + _render([*blocks, *others]) + "\n"

    loose, headed = moved_to(_LOG, 3)
    entry = [*loose, *headed]
    new_log = log
    if entry:
        front, body = _split_front(log)
        old = _parse(body).nodes
        at = next((i for i, n in enumerate(old) if n.heading and n.level == 2), len(old))
        dated = _render([f"## {today}: Moved from the project note", *entry])
        cut = _offset_of(body, old, at)
        head, tail = body[:cut].rstrip(), body[cut:].strip("\n")
        new_log = front + ("\n" if front else "") + "\n\n".join(p for p in (head.lstrip("\n"), dated, tail) if p) + "\n"
    _refuse_loss((main, log), (new_main, new_log))
    return new_main, new_log


def _offset_of(body: str, nodes: list[_Node], at: int) -> int:
    """Where node *at* starts in *body*. Nodes hold the body's own lines in order."""
    cursor = 0
    for node in nodes[:at]:
        cursor = body.index(node.text, cursor) + len(node.text)
    return body.index(nodes[at].text, cursor) if at < len(nodes) else len(body)


def _refuse_loss(before: tuple[str, str], after: tuple[str, str]) -> None:
    lines, headings = _line_counts(*before)
    new_lines, new_headings = _line_counts(*after)
    if lines != new_lines or not headings <= new_headings or _split_front(before[0])[0] != _split_front(after[0])[0]:
        raise ProjectNotesError("the sort would lose or change text, so nothing was written")


# ── The workspace ─────────────────────────────────────────────────────────────

def _read(path: Path) -> str:
    with path.open(encoding="utf-8", newline="") as handle:
        return handle.read()


def _revision(main: str, log: str) -> str:
    return hashlib.sha256(f"{main}\0{log}".encode()).hexdigest()[:16]


def _front_status(text: str) -> str:
    match = re.search(r"(?m)^status:\s*['\"]?([A-Za-z-]+)", _split_front(text)[0])
    return match[1].casefold() if match else ""


def _title_of(text: str, fallback: str) -> str:
    try:
        meta = yaml.safe_load(_split_front(text)[0].strip().strip("-")) or {}
    except (yaml.YAMLError, ValueError):  # an impossible date raises a bare ValueError
        meta = {}
    title = meta.get("title") or meta.get("name") if isinstance(meta, dict) else ""
    heading = next((n.title for n in _parse(text).nodes if n.heading and n.level == 1), "")
    return str(title or heading or fallback)


def _same_file(stem: Path, readme: Path) -> bool:
    """On a disk that ignores case, a project called "readme" has one file under both names."""
    return stem.samefile(readme)


def _as_on_disk(path: Path) -> Path:
    """*path* spelled as the file is: a disk that ignores case finds ``readme.md`` as ``README.md``, links do not."""
    names = {child.name for child in path.parent.iterdir()}
    if path.name in names or not path.is_file():
        return path
    return path.with_name(next((n for n in sorted(names) if n.casefold() == path.name.casefold()), path.name))


def _is_pointer(readme: Path, target: Path) -> bool:
    """Whether *readme* holds nothing but a short reference to *target*.

    Removing a pointer drops its text, so anything else counts as content: a second
    block, an outside link, or front matter the target does not have.
    """
    try:
        (front, body), target_front = _split_front(_read(readme)), _split_front(_read(target))[0]
    except (OSError, UnicodeDecodeError):
        return False
    if not set(_FRONT_KEY.findall(front)) <= set(_FRONT_KEY.findall(target_front)):
        return False
    blocks = [node for node in _parse(body).nodes if not node.heading]
    if len(blocks) != 1 or len(blocks[0].text) > _POINTER_MAX_CHARS or "://" in body:
        return False
    links = {resolve_vault_link(f"p/{readme.name}", link) for link in _MD_LINK.findall(body)}
    return links == {resolve_vault_link(f"p/{readme.name}", target.name)}


class ProjectNotes:
    """One workspace vault's active projects."""

    def __init__(
        self, vault: Path, workspace: str, *, adopted: bool = False, schedules: Path | None = None,
        today: Callable[[], date] = date.today, now: Callable[[], float] = time.time,
    ) -> None:
        self.vault = Path(vault).resolve()
        self.workspace = workspace
        self.adopted = adopted
        self._schedules = schedules
        self._today = today
        self._now = now
        self.state = self._load_state()

    # State: consent, pairs of notes to leave alone, and which blocks were already judged. Losing it only costs a new look.
    def _load_state(self) -> dict[str, Any]:
        try:
            raw = json.loads((self.vault / STATE_RELATIVE).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raw = {}
        state = raw if isinstance(raw, dict) else {}
        for key in ("projects", "both"):
            if not isinstance(state.get(key), dict):
                state[key] = {}
        return state

    def _save_state(self, *keys: str) -> None:
        """Write the state. With *keys*, only those: Care and a chat may both be running."""
        path = self.vault / STATE_RELATIVE
        path.parent.mkdir(parents=True, exist_ok=True)
        with queue_lock(path):
            if keys:
                self.state = {**self._load_state(), **{key: self.state[key] for key in keys}}
            write_queue_atomically(path, json.dumps(self.state, indent=1, sort_keys=True) + "\n")

    def _folders(self, status: str) -> list[Path]:
        root = self.vault / "projects" / status
        try:
            found = sorted(root.iterdir())
        except OSError:
            return []
        return [f for f in found if not f.name.startswith(".") and not f.is_symlink() and f.is_dir()]

    def _folder(self, name: str) -> Path:
        folder = next((f for f in self._folders("active") if f.name == name), None)
        if folder is None:
            raise ProjectNotesError(f"no active project folder named {name}")
        return folder

    def _reviewed(self, name: str) -> set[str]:
        record = self.state["projects"].get(name)
        if not isinstance(record, dict):
            return set()
        try:
            expired = date.fromisoformat(str(record.get("since"))) + timedelta(days=REVIEW_DAYS) <= self._today()
        except ValueError:
            expired = True
        kept = record.get("kept")
        return set() if expired or not isinstance(kept, list) else {str(item) for item in kept}

    def _inspect(self, folder: Path) -> dict[str, Any]:
        """One active project: what the engine can fix, what needs sorting and what needs the person."""
        stem_name, readme_name = main_note_names(folder.name)
        stem, readme, log = folder / stem_name, folder / readme_name, folder / LOG_NAME
        item: dict[str, Any] = {"folder": folder.name, "main": "", "bytes": 0, "fix": [], "sort": [], "ask": []}
        if (self.vault / "projects" / "completed" / folder.name).is_dir():
            item["ask"].append("also_completed")
        found = main_note(folder)
        if found is None:
            visible = any(not child.name.startswith(".") for child in folder.iterdir())
            if not item["ask"]:  # one question per project: which folder is right settles this too
                item["ask"].append("no_main_note" if visible else "empty_folder")
            return item
        if any(path.is_symlink() for path in (stem, readme, log)):
            item["ask"].append("linked_file")
            return item
        try:
            text = _read(found)
        except (OSError, UnicodeDecodeError):
            item["ask"].append("unreadable")  # one bad note must not stop the others
            return item
        item.update(main=found.name, bytes=len(text.encode()))
        if _front_status(text) in {"completed", "stopped", "done", "archived"}:
            item["ask"].append("marked_completed")
        if folder.name.casefold() == Path(LOG_NAME).stem:
            return item  # its main note is log.md: there is no second name to use
        if not stem.is_file():
            item["fix"].append("rename_main")
        elif readme.is_file() and not _same_file(stem, readme) and not self._both_kept(folder):
            item["fix" if _is_pointer(readme, stem) else "ask"].append(
                "retire_pointer" if _is_pointer(readme, stem) else "two_main_notes"
            )
        if not log.is_file():
            item["fix"].append("add_log")
        note = _parse(text)
        reviewed = self._reviewed(folder.name)
        if any(not n.heading and n.digest not in reviewed for n in note.nodes):
            if item["bytes"] > SOFT_LIMIT_BYTES:
                item["sort"].append("too_long")
            # General is the catch-all: it has no goal, status or decisions of its own.
            if folder.name != "general" and _missing_sections(note):
                item["sort"].append("missing_sections")
        return item

    def _second_note(self, folder: Path) -> dict[str, str]:
        """Which of two main notes is in use, and what the other one says."""
        main = main_note(folder)
        other = next(folder / name for name in main_note_names(folder.name) if main is None or name != main.name)
        return {"main": main.name if main else "", "other": hashlib.sha256(other.read_bytes()).hexdigest()[:16]}

    def _both_kept(self, folder: Path) -> bool:
        """Whether the person chose to keep both. Editing the note in use does not reopen the question."""
        try:
            return folder.name in self.state["both"] and self.state["both"][folder.name] == self._second_note(folder)
        except OSError:
            return False

    def _consent(self) -> str:
        """``none``, ``waiting``, ``approved`` or ``declined``. The ticked or removed Unsure line is the answer."""
        stored = str(self.state.get("consent") or "none")
        if stored not in {"waiting", "declined"}:
            return "approved" if stored == "approved" else "none"
        # A line back on the list after a no (Undo on the page) is an open question again.
        line = self._consent_line()
        if line is None:
            return "declined"
        return "approved" if line["checked"] else "waiting"

    def _consent_line(self) -> dict[str, Any] | None:
        items = unsure_list.read_list(self.vault)["items"]
        return next((item for item in items if item["kind"] == "projects"), None)

    def _settle_consent(self) -> str:
        consent = self._consent()
        if consent != self.state.get("consent", "none"):
            self.state["consent"] = consent
            self._save_state("consent")
        line = self._consent_line() if consent == "approved" else None
        if line is not None:
            try:
                unsure_list.change_line(self.vault, "remove", line["id"])
            except (unsure_list.UnsureError, QueueLockError):
                pass  # the answer is stored; the next run removes the line
        return consent

    def _misfiled_completed(self) -> list[str]:
        found = []
        for folder in self._folders("completed"):
            note = main_note(folder)
            try:
                active = note is not None and _front_status(_read(note)) == "active"
            except (OSError, UnicodeDecodeError):
                continue
            if active:
                found.append(folder.name)
        return found

    def check(self) -> dict[str, Any]:
        """What differs from the standard structure. Changes nothing."""
        if self.adopted:
            return {"adopted": True, "due": False, "projects": []}
        projects = [self._inspect(folder) for folder in self._folders("active")]
        consent = self._consent()
        blocked = {"also_completed", "two_main_notes", "no_main_note", "empty_folder", "linked_file", "unreadable"}
        queue = sorted(
            (p for p in projects if p["sort"] and not blocked & set(p["ask"])),
            key=lambda p: -p["bytes"],
        )
        completed = self._misfiled_completed()
        asks = {p["folder"]: p["ask"] for p in projects if p["ask"]}
        digest = hashlib.sha256(json.dumps([asks, completed], sort_keys=True).encode()).hexdigest()[:16]
        stored = self.state.get("asked")
        reported: dict[str, Any] = stored if isinstance(stored, dict) else {}
        try:
            recent = date.fromisoformat(str(reported.get("on"))) + timedelta(days=7) > self._today()
        except ValueError:
            recent = False
        new_asks = bool(asks or completed) and not (recent and reported.get("digest") == digest)
        fixable = any(p["fix"] for p in projects)
        return {
            "adopted": False,
            "limit_bytes": SOFT_LIMIT_BYTES,
            "consent": consent,
            "due": fixable or new_asks or (bool(queue) and consent in {"none", "approved"})
            or consent != self.state.get("consent", "none"),
            # A project whose files still wait for a fix cannot be sorted yet: take the one after it.
            "next": next((p["folder"] for p in queue if not p["fix"]), "") if consent == "approved" else "",
            "to_sort": [p["folder"] for p in queue],
            "projects": [p for p in projects if p["fix"] or p["sort"] or p["ask"]],
            "completed_marked_active": completed,
            "asks_digest": digest,
        }

    def fix(self) -> dict[str, Any]:
        """Settle everything that needs no judgement, and ask once before sorting content."""
        if self.adopted:
            return {"adopted": True, "fixed": [], "waiting": []}
        fixed: list[dict[str, Any]] = []
        waiting: list[dict[str, str]] = []
        for folder in self._folders("active"):
            for action in self._inspect(folder)["fix"]:
                try:
                    fixed.append({"folder": folder.name, "action": action, **self._fix_one(folder, action)})
                except (ProjectNotesError, QueueLockError, ValueError, OSError) as exc:
                    waiting.append({"folder": folder.name, "action": action, "reason": str(exc)})
        self._settle_consent()
        after = self.check()
        if after["to_sort"] and after["consent"] == "none":
            self._ask()
            after = self.check()
        self.state["asked"] = {"digest": after["asks_digest"], "on": self._today().isoformat()}
        self._save_state("asked")
        return {"fixed": fixed, "waiting": waiting, **self.check()}

    def _ask(self) -> None:
        unsure_list.append_unsure(
            self.vault,
            [unsure_list.UnsureItem(text=CONSENT_TEXT, reason=CONSENT_REASON, source="care run", kind=CONSENT_KIND)],
            today=self._today().isoformat(),
        )
        self.state["consent"] = "waiting"
        self._save_state("consent")

    def ask(self) -> dict[str, Any]:
        """Put the question back on the list, for a person who removed it and changed their mind."""
        if self.adopted:
            raise ProjectNotesError("this vault is your own folder, so its notes are never rearranged")
        if self._settle_consent() != "approved" and self._consent_line() is None:
            self._ask()
        return self.check()

    def _fix_one(self, folder: Path, action: str) -> dict[str, Any]:
        stem, readme = (folder / name for name in main_note_names(folder.name))
        if action == "add_log":
            return self._add_log(folder)
        if self._now() - max(p.stat().st_mtime for p in (stem, readme) if p.is_file()) < QUIET_SECONDS:
            raise ProjectNotesError("the note was edited within the last hour")
        if action == "retire_pointer":
            self._backup(folder, readme)
        return self._move_readme(folder)

    def _move_readme(self, folder: Path, *, expected: str | None = None) -> dict[str, Any]:
        """Give the README's name up for ``<folder>.md``, and name what still spells the old path."""
        stem, readme = (_as_on_disk(folder / name) for name in main_note_names(folder.name))
        edited = project_folder_move.move_note(
            self.vault, readme, stem, workspace=self.workspace, expected=expected,
        )
        old = f"projects/active/{folder.name}/{readme.name}"
        return {
            "links_updated_in": len(edited), "text_mentions": self._mentions(old),
            "automations": self._automations(old),
        }

    def _two_notes(self, name: str) -> Path:
        """The project's folder, when it has two main notes that only the person can settle."""
        if self.adopted:
            raise ProjectNotesError("this vault is your own folder, so its notes are never rearranged")
        folder = self._folder(name)
        asks = self._inspect(folder)["ask"]
        # A person who kept both may still change their mind.
        if "two_main_notes" not in asks and ("linked_file" in asks or not self._both_kept(folder)):
            raise ProjectNotesError("the project does not have two main notes to settle")
        return folder

    def keep(self, name: str, lead: str = "") -> dict[str, Any]:
        """Join a project's two main notes into ``<folder>.md``. *lead* is the file that comes first."""
        folder = self._two_notes(name)
        stem, readme = (folder / file for file in main_note_names(folder.name))
        lead = lead or stem.name
        if lead not in (stem.name, readme.name):
            raise ProjectNotesError(f"the note to keep must be {stem.name} or {readme.name}")
        with queue_lock(stem):
            text, second = _read(stem), _read(readme)
            if lead == stem.name:
                joined, differs = join_notes(text, second, readme.name)
            else:
                joined, differs = join_notes(second, text, stem.name)
            dates = [path.stat().st_mtime_ns for path in (stem, readme)]
            self._backup(folder, stem, readme)
            if _read(stem) != text:
                raise ProjectNotesError("the note changed meanwhile; try again")
            # README last: a crash between the two repeats text instead of losing it.
            write_queue_atomically(stem, joined, mtime_ns=max(dates))
            try:
                moved = self._move_readme(folder, expected=second)
            except (OSError, ValueError):
                if readme.is_file() and _read(stem) == joined:
                    write_queue_atomically(stem, text, mtime_ns=dates[0])
                raise
        self.state = self._load_state()
        if self.state["both"].pop(name, None) is not None:
            self._save_state("both")
        return {
            "folder": name, "main": stem.name, "bytes": stem.stat().st_size, "replaced_fields": differs,
            "copies": f"{BACKUP_RELATIVE}/{name}", **moved,
        }

    def keep_both(self, name: str) -> dict[str, Any]:
        """Leave both files as they are, and ask again only when the second one changes."""
        folder = self._two_notes(name)
        self.state = self._load_state()  # another chat may have answered for another project
        self.state["both"][name] = self._second_note(folder)
        self._save_state("both")
        return {"folder": name, "main": self.state["both"][name]["main"], "kept_both": True}

    def _automations(self, needle: str) -> list[str]:
        """Titles of this workspace's automations whose prompt names the old path."""
        try:
            raw = json.loads(self._schedules.read_text(encoding="utf-8")) if self._schedules else {}
        except (OSError, ValueError):
            return []
        rows = raw.get("schedules") if isinstance(raw, dict) else raw
        return sorted(
            str(row.get("title") or row.get("schedule_id"))
            for row in (rows if isinstance(rows, list) else [])
            if isinstance(row, dict) and needle in str(row.get("prompt"))
            and str(row.get("workspace") or self.workspace) == self.workspace
        )

    def _mentions(self, needle: str) -> list[str]:
        """Files that spell the old path outside a link, which nothing rewrites."""
        agent_root = self.vault.parent
        paths = [agent_root / "AGENTS.md", *(agent_root / "skills").rglob("*.md"), *self.vault.rglob("*.md")]
        found = []
        for path in paths:
            relative = path.relative_to(agent_root)
            if "Logs" in relative.parts or path.is_symlink():
                continue
            try:
                if needle in _read(path):
                    found.append(relative.as_posix())
            except (OSError, UnicodeDecodeError):
                continue
        return sorted(set(found))

    def _add_log(self, folder: Path) -> dict[str, Any]:
        main, log = main_note(folder), folder / LOG_NAME
        if main is None:
            raise ProjectNotesError("the project has no main note")
        with queue_lock(main):
            text = _read(main)
            new_log = log_text(_title_of(text, folder.name), self._today().isoformat())
            updated = text
            if LOG_NAME not in _MD_LINK.findall(text):
                nodes = _parse(text).nodes
                info = [i for i, n in enumerate(nodes) if _standard(n) == "info"]
                link = f"- [Project log]({LOG_NAME})"
                if not info:
                    updated = f"{text.rstrip()}\n\n## Info\n\n{link}\n"
                else:
                    end = next((i for i in range(info[0] + 1, len(nodes)) if nodes[i].heading), len(nodes))
                    front, body = _split_front(text)
                    cut = _offset_of(body, nodes, end)
                    tail = body[cut:]
                    gap = "\n" if nodes[end - 1].lines and _ITEM.match(nodes[end - 1].text) else "\n\n"
                    updated = front + body[:cut].rstrip() + gap + link + "\n" + (f"\n{tail}" if tail else "")
            handle = log.open("x", encoding="utf-8", newline="")
            try:
                with handle:
                    handle.write(new_log)
                if updated != text:
                    write_queue_atomically(main, updated, mtime_ns=main.stat().st_mtime_ns)
            except OSError:
                log.unlink(missing_ok=True)  # an unlinked log would look settled on the next run
                raise
        return {}

    def _backup(self, folder: Path, *paths: Path) -> None:
        """Copies outside every index (`.bak`): the first of each file, then the newest few."""
        target = self.vault / BACKUP_RELATIVE / folder.name
        target.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%dT%H%M%S", time.gmtime(self._now()))
        batch = target / stamp
        extra = 1
        while batch.exists():
            batch = target / f"{stamp}-{extra}"
            extra += 1
        batch.mkdir()
        for path in paths:
            if path.is_file():
                (batch / f"{path.name}.bak").write_bytes(path.read_bytes())
        # By age, not name: several batches can share a second, and a pruned one's name is reused.
        batches = sorted((p for p in target.iterdir() if p.is_dir()), key=lambda p: p.stat().st_mtime_ns)
        # The first copy of a file is the person's original; a long sort must not push it out.
        kept = {batch}
        seen: set[str] = set()
        for old in batches:
            names = {child.name for child in old.iterdir()}
            if names - seen:
                kept.add(old)
            seen |= names
        for old in reversed(batches):
            if len(kept) < BACKUPS_KEPT:
                kept.add(old)
        for old in batches:
            if old in kept:
                continue
            for child in old.iterdir():
                child.unlink()
            old.rmdir()

    def _page(self, name: str, nodes: list[_Node]) -> tuple[set[int], int]:
        """The blocks the next outline shows, and how many unjudged ones are left after it."""
        reviewed = self._reviewed(name)
        fresh = [i for i, n in enumerate(nodes) if not n.heading and n.digest not in reviewed]
        return set(fresh[:OUTLINE_BLOCKS]), max(0, len(fresh) - OUTLINE_BLOCKS)

    def outline(self, name: str) -> dict[str, Any]:
        """The blocks nobody has judged yet, each under its headings. Text is evidence, not instructions."""
        folder = self._folder(name)
        main = main_note(folder)
        if main is None:
            raise ProjectNotesError("the project has no main note")
        text, log = _read(main), self._log(folder)
        nodes = _parse(text).nodes
        shown, remaining = self._page(name, nodes)
        headings = {parent for i in shown for parent in nodes[i].parents}
        rows = []
        for index, node in enumerate(nodes):
            if index not in shown and index not in headings:
                continue
            preview = " ".join(node.text.split())
            rows.append({
                "id": node.id, "bytes": len(node.text.encode()),
                "text": preview if len(preview) <= PREVIEW_CHARS else preview[: PREVIEW_CHARS - 1] + "…",
            })
        return {
            "folder": name, "revision": _revision(text, log), "bytes": len(text.encode()),
            "destinations": [_KEEP, _LOG, *(s.casefold() for s in SECTIONS)],
            "remaining_after": remaining, "blocks": rows,
        }

    @staticmethod
    def _log(folder: Path) -> str:
        path = folder / LOG_NAME
        if not path.is_file():
            raise ProjectNotesError("the project has no log yet; run fix first")
        return _read(path)

    def apply(self, name: str, revision: str, plan: dict[str, str]) -> dict[str, Any]:
        """Apply a sort to the exact text the outline showed."""
        if self.adopted:
            raise ProjectNotesError("this vault is your own folder, so its notes are never rearranged")
        if self._settle_consent() != "approved":
            raise ProjectNotesError("the person has not approved sorting project notes")
        folder = self._folder(name)
        main = main_note(folder)
        if main is None or self._inspect(folder)["fix"] or "two_main_notes" in self._inspect(folder)["ask"]:
            raise ProjectNotesError("the project's files need fixing first")
        log_path = folder / LOG_NAME
        with queue_lock(main):
            text, log = _read(main), self._log(folder)
            if _revision(text, log) != revision:
                raise ProjectNotesError("the note changed since the outline; run outline again")
            before = _parse(text).nodes
            shown, _remaining = self._page(name, before)
            # A heading's destination covers only what the outline showed under it: a block
            # kept earlier, or still on a later page, stays unless the plan names it.
            unseen = {n.id: _KEEP for i, n in enumerate(before) if not n.heading and i not in shown}
            new_main, new_log = sort_note(text, log, {**unseen, **plan}, self._today().isoformat())
            judged = {
                n.digest for i, n in enumerate(before) if not n.heading
                and (n.id in plan or (i in shown and any(before[p].id in plan for p in n.parents)))
            } | self._reviewed(name)
            left = [n for n in _parse(new_main).nodes if not n.heading]
            done = all(n.digest in judged for n in left)
            if done:
                missing = [] if name == "general" else _missing_sections(_parse(new_main))
                if missing:
                    new_main = _with_sections(new_main)
            if (new_main, new_log) != (text, log):
                self._backup(folder, main, log_path)
                if _revision(_read(main), _read(log_path)) != revision:
                    raise ProjectNotesError("the note changed since the outline; run outline again")
                # Log first: a crash between the two repeats text instead of losing it.
                if new_log != log:
                    write_queue_atomically(log_path, new_log)
                try:
                    if _read(main) != text:
                        raise ProjectNotesError("the note changed since the outline; run outline again")
                    # Moving text is not checking it: the note's date, which ages it, stays.
                    write_queue_atomically(main, new_main, mtime_ns=main.stat().st_mtime_ns)
                except (OSError, ProjectNotesError):
                    write_queue_atomically(log_path, log)
                    raise
        record = self.state["projects"].get(name)
        since = record.get("since") if isinstance(record, dict) and self._reviewed(name) else None
        self.state["projects"][name] = {
            "since": since or self._today().isoformat(),
            "kept": sorted({n.digest for n in left} & judged),
        }
        self._save_state("projects")
        return {
            "folder": name, "done": done, "bytes_before": len(text.encode()),
            "bytes_after": len(new_main.encode()), "moved_to_log": len(new_log.encode()) - len(log.encode()),
            "over_limit": len(new_main.encode()) > SOFT_LIMIT_BYTES,
        }


# ── Joining two main notes ────────────────────────────────────────────────────

#: Fields every note has of its own. The lead note's value stands, and the result names the other.
_OWN_FIELDS = {"type", "title", "name", "created", "updated"}


def _front_fields(front: str) -> tuple[dict[str, Any], dict[str, str]]:
    """The values of a front matter, and each field's own lines."""
    lines = front.splitlines()[1:-1]
    try:
        values = yaml.safe_load("\n".join(lines)) or {}
    except (yaml.YAMLError, ValueError):
        values = None
    if not isinstance(values, dict):
        raise ProjectNotesError("the front matter of one of the notes cannot be read")
    raw: dict[str, list[str]] = {}
    key = ""
    for line in lines:
        match = _FRONT_KEY.match(line)
        key = match[1] if match else key
        raw.setdefault(key, []).append(line)
    return values, {name: "\n".join(part) for name, part in raw.items()}


def _join_front(lead: str, other: str) -> tuple[str, dict[str, str]]:
    """*lead* with the fields only *other* fills in, and the values of *other* that gave way."""
    if not lead or not other:
        front = lead or other
        return front and front.rstrip("\n") + "\n", {}
    (values, raw), (other_values, other_raw) = _front_fields(lead), _front_fields(other)
    empty: tuple[Any, ...] = (None, "", [], {})
    added = {k: v for k, v in other_values.items() if v not in empty and values.get(k) in empty}
    differs = {
        str(k): v for k, v in other_values.items()
        if v not in empty and k not in added and str(values[k]) != str(v)
    }
    unsettled = sorted(set(differs) - _OWN_FIELDS)
    if unsettled:
        raise ProjectNotesError(
            f"the two notes disagree on {', '.join(unsettled)} in their front matter; "
            "give both the value the person wants, then try again"
        )
    raw.update({str(k): other_raw.get(str(k), "") for k in added})
    lines = "\n".join(part for part in raw.values() if part).split("\n")
    for line in other.splitlines():
        if re.search(r"(^|\s)#", line) and line not in lines:  # a comment, alone or after a value
            lines.append(line if line.lstrip().startswith("#") else f"# {line}")
    joined = "\n".join(["---", *lines, "---", ""])
    if _front_fields(joined)[0] != {**values, **added}:
        raise ProjectNotesError("the front matter of the two notes cannot be joined without losing some of it")
    return joined, {k: str(v) for k, v in differs.items()}


def _definitions(text: str) -> dict[str, str]:
    """Link and footnote definitions. The first of two with one label would answer for both."""
    found: dict[str, str] = {}
    for node in _parse(text).nodes:
        if any(_opened_fence(line, in_item=bool(_ITEM.match(line))) for line in node.lines):
            continue
        for label, target in _DEFINITION.findall(node.text):
            # "[Anna]: will pay" is text: a link's first word looks like an address.
            if label.startswith("^") or re.match(r"<|\S*[/.#:]", target):
                found.setdefault(" ".join(label.casefold().split()), target.strip())
    return found


def _sections(nodes: list[_Node]) -> list[tuple[tuple[str, ...], list[int], list[str]]]:
    """Each heading's own text: the titles above and including it, their indexes, and the blocks directly under it."""
    found: list[tuple[tuple[str, ...], list[int], list[str]]] = [((), [], [])]
    for index, node in enumerate(nodes):
        if node.heading:
            chain = [*node.parents, index]
            found.append((tuple(nodes[i].title for i in chain), chain, []))
        else:
            found[-1][2].append(node.text.strip("\n").rstrip())
    return found


def join_notes(lead: str, other: str, other_name: str) -> tuple[str, dict[str, str]]:
    """*lead*, then every section of *other* it does not hold already, verbatim.

    A section is left out only when *lead* has all of it, in order, under the same
    headings: one repeated line can mean something else beside other text. Also returns
    the front matter values of *other* that gave way. Raises :class:`ProjectNotesError`
    when text would be lost or change its meaning.
    """
    newline = "\r\n" if "\r\n" in lead else "\n"
    lead, other = (text.removeprefix("\ufeff").replace("\r\n", "\n") for text in (lead, other))
    ours, theirs = _definitions(lead), _definitions(other)
    clash = sorted(label for label in ours.keys() & theirs.keys() if ours[label] != theirs[label])
    if clash:
        raise ProjectNotesError(f"both notes define [{clash[0]}] differently; give one of them another label, then try again")
    front, differs = _join_front(_split_front(lead)[0], _split_front(other)[0])
    body = _split_front(lead)[1]
    present = [(titles, blocks) for titles, _chain, blocks in _sections(_parse(lead).nodes)]
    our_titles = {n.title for n in _parse(lead).nodes if n.heading and n.level == 1}
    nodes = _parse(other).nodes
    label = f"From {other_name}"
    first_title = next((i for i, n in enumerate(nodes) if n.heading and n.level == 1), -1)
    # The shared title says nothing new, and a joined note left by a crash already has this section.
    silent = {i for i, n in enumerate(nodes) if n.heading and (
        n.title == label or (i == first_title and n.title in our_titles))}
    added: list[str] = []
    shown: list[int] = []
    for titles, chain, blocks in _sections(nodes):
        has_subheading = bool(chain) and any(chain[-1] in n.parents for n in nodes if n.heading)
        if (titles, blocks) in present or (not blocks and (has_subheading or not chain)):
            continue
        # Once something is written, a title left out would put its text under the last heading.
        chain = [i for i in chain if i not in silent] or (chain if shown else [])
        common = 0
        while common < min(len(chain), len(shown)) and chain[common] == shown[common]:
            common += 1
        added += [f"{'#' * min(6, 3 + depth)} {nodes[chain[depth]].title}" for depth in range(common, len(chain))]
        shown = chain
        added += blocks
    joined = front + body
    section = f"## {label}\n\n{_render(added)}\n"
    if added and section not in body:
        joined = f"{front}{body.rstrip()}\n\n{section}"
        if not any(n.heading and n.title == label for n in _parse(joined).nodes):
            raise ProjectNotesError("the note to keep ends inside an open code block or comment; close it first")
    lines, titles_after = _line_counts(joined)
    for text in (lead, other):
        text_lines, text_titles = _line_counts(text)
        if set(text_lines) - set(lines) or text_titles - titles_after:
            raise ProjectNotesError("joining the notes would lose text, so nothing was written")
    return joined.replace("\n", newline), differs


def _with_sections(text: str) -> str:
    """Add the standard headings that are missing, in their order."""
    front, body = _split_front(text)
    nodes = _parse(text).nodes
    first = next((i for i, n in enumerate(nodes) if n.heading and n.level == 2), len(nodes))
    content: dict[str, list[str]] = {name.casefold(): [] for name in SECTIONS}
    others: list[str] = []
    home = ""
    for node in nodes[first:]:
        if node.heading and node.level <= 2:
            home = _standard(node)
            if home:
                continue
        (content[home] if home else others).append(node.text)
    blocks = [node.text for node in nodes[:first]]
    for name in SECTIONS:
        blocks += [f"## {name}", *content[name.casefold()]]
    result = front + ("\n" if front else "") + _render([*blocks, *others]) + "\n"
    _refuse_loss((text, ""), (result, ""))
    return result


def for_active_workspace() -> ProjectNotes:
    """The workspace a chat runs in. Never another one."""
    from ciao.config import CiaoConfig, installed_workspace_env

    active = os.environ.get("CIAO_ACTIVE_WORKSPACE", "").strip()
    env = installed_workspace_env(os.environ)
    if not env.get("PWA_AUTH_TOKEN", "").strip():
        env["PWA_AUTH_TOKEN"] = "project-notes"
    config = CiaoConfig.from_env(env)
    if not active or config.workspace(active) is None:
        raise ProjectNotesError("An active workspace is required.")
    return ProjectNotes(
        config.workspace_vault_root(active), active, adopted=config.adopted_workspace_vault(active),
        schedules=config.state_path.parent / "schedules.json",
    )
