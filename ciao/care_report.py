"""Read a workspace's `Workspace/Care-Report.md` into a fixed shape.

The daily Workspace care run (the `system-memory-curation` schedule) writes
one Markdown checklist per workspace and ticks it as each step finishes. This
module reads that file for the PWA and never writes it. The PWA also shows
engine-owned aggregate health counts bound to the exact report revision.

Reading is deterministic, bounded and never raises. A missing file is the
"never run" state; an oversized or unreadable file is reported as such; a file
whose lines do not match the checklist format yields what could be read. The
path is fixed under the workspace's vault and opened without following a
symlink at any step, so nothing planted at `Workspace/Care-Report.md` can point
the reader at a file elsewhere on disk.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat as stat_module
import sys
import unicodedata
from contextlib import ExitStack, contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, Iterator

from ciao.proposal_files import PROPOSAL_STATUSES

if TYPE_CHECKING:
    from ciao.config import CiaoConfig, WorkspaceConfig

REPORT_RELATIVE_PATH = Path("Workspace") / "Care-Report.md"
UNSURE_RELATIVE_PATH = Path("Workspace") / "Unsure.md"
# The workspace guide, which sits beside the vault rather than in it: the one
# needs-you path that is not vault-relative.
GUIDE_PATH = "AGENTS.md"

# A real report is a few kilobytes: a header, under ten step lines and a short
# list. Anything past this is not a checklist the run wrote.
MAX_REPORT_BYTES = 64 * 1024
MAX_STEPS = 40
MAX_NEEDS = 20
MAX_NOTES = 20
MAX_FIELD_CHARS = 600
MAX_PATH_CHARS = 240
MAX_SECTION_CHARS = 80

# Host-only follow-up, separate from the agent's Markdown checklist. No text,
# filenames, identifiers or Settings values from a brain enter the run report.
_BRAIN_ACTIONS = {
    "unavailable": "Check the folder and access in Shared brains.",
    "conflict": "Confirm which owner, decision or status is current before updating either note.",
    "duplicate": "Compare identical notes and choose a canonical copy before merging.",
    "same_title": "Compare matching titles before combining notes.",
    "empty": "No eligible notes found. Check exclusions and request initialization only for an empty folder.",
    "starter": "Only the overview was found. Consider adding a first decision and linking it from the index.",
    "blank": "Confirm the intended purpose before filling in empty notes.",
    "stale": "Verify notes aged 30+ days with their owner before updating them.",
    "link": "Check the shared title terms and link the pair only if one explains the other.",
    "disconnected": "No connection seen in the sample. Check the map for a relevant parent note.",
    "metadata": "Confirm the note type and last verified date before adding metadata.",
    "setup": "Set the purpose and audience in Shared brains.",
    "limited": "Coverage was partial. A later pass can check more eligible notes.",
}


def shared_care_report(extra: dict[str, object]) -> list[str]:
    """Fixed vocabulary for the dispatch log and the single end-of-run notice."""
    if extra.get("external_care") == "unavailable":
        return ["Shared notes could not be checked. Check folder access and retry Workspace care."]
    counts = extra.get("external_care_counts")
    if not isinstance(counts, dict):
        return []
    lines = []
    for reason, action in _BRAIN_ACTIONS.items():
        count = counts.get(reason)
        if type(count) is int and 0 < count <= 99:
            lines.append(f"{reason.replace('_', ' ').capitalize()} ({count}): {action}")
    return lines


def _health_counts(raw: object) -> dict[str, int]:
    if not isinstance(raw, dict):
        return {}
    return {
        key: value for key in (*_BRAIN_ACTIONS, "checked", "sampled", "ready")
        if type(value := raw.get(key)) is int and 0 <= value <= 99
    }


def _report_stamp(raw: bytes, mtime: float) -> str:
    return hashlib.sha256(mtime.hex().encode() + b"\0" + raw).hexdigest()


def fresh_report_stamp(config: CiaoConfig, workspace: WorkspaceConfig, started: datetime) -> str:
    """Pin the agent's finished report before checking the linked folders."""
    try:
        status, raw, mtime = _read_bounded(Path(config.workspace_vault_root(workspace.name)))
        if status == "ok" and mtime >= started.timestamp():
            return _report_stamp(raw, mtime)
    except (OSError, ValueError, RuntimeError):
        pass
    return ""


def _health_scope(workspace: WorkspaceConfig, stamp: str) -> str:
    links = [(link.lifetime_id, link.settings(), link.enabled) for link in workspace.shared_brains]
    return hashlib.sha256(json.dumps([workspace.lifetime_id, workspace.name, links, stamp]).encode()).hexdigest()


@contextmanager
def _health_storage(config: CiaoConfig, workspace: WorkspaceConfig, *, create: bool) -> Iterator[tuple[int, str]]:
    from ciao.os_support.folder_io import open_directory_nofollow, open_or_create_private_dir

    with ExitStack() as files:
        parent = open_directory_nofollow(str(Path(config.state_path).parent.resolve()))
        files.callback(os.close, parent)
        directory, _ = open_or_create_private_dir(parent, "care-health", create=create)
        files.callback(os.close, directory)
        yield directory, hashlib.sha256(workspace.lifetime_id.encode()).hexdigest() + ".json"


def _health_bytes(directory: int, name: str) -> bytes:
    from ciao.memory_queue_capture import _open_private_file

    with os.fdopen(_open_private_file(directory, name, os.O_RDONLY), "rb") as stream:
        data = stream.read(4097)
        if len(data) > 4096:
            raise ValueError("Oversized Care health record.")
        return data


def publish_shared_health(
    config: CiaoConfig, workspace: WorkspaceConfig, started: datetime, stamp: str, extra: dict[str, object],
) -> None:
    """Keep one owner-private count record per lifetime; never write to either vault."""
    from ciao.memory_queue_capture import _atomic_replace, _discard_staging
    from ciao.workspaces import ensure_registry_current, workspace_registry_claim

    counts = _health_counts(extra.get("external_care_counts"))
    if extra.get("external_care") == "unavailable":
        counts = {"unavailable": sum(link.enabled for link in workspace.shared_brains)}
    if not stamp or not counts or not workspace._lifetime_persisted:
        return
    with workspace_registry_claim(config):
        ensure_registry_current(config)
        current = config.workspace(workspace.name)
        scope = _health_scope(workspace, stamp)
        if current is None or _health_scope(current, stamp) != scope or fresh_report_stamp(config, current, started) != stamp:
            return
        payload = json.dumps({"scope": scope, "counts": counts}, sort_keys=True).encode()
        with _health_storage(config, current, create=True) as (directory, name):
            try:
                if _health_bytes(directory, name) == payload:
                    return
            except FileNotFoundError:
                pass
            _discard_staging(directory)
            _atomic_replace(directory, name, payload)


def _health_follow_up(config: CiaoConfig, workspace_name: str, stamp: str) -> tuple[list[str], list[dict[str, Any]]]:
    """The coverage note and the fixed suggestions, as counts only."""
    workspace = config.workspace(workspace_name)
    if not workspace or not workspace._lifetime_persisted or not any(link.enabled for link in workspace.shared_brains):
        return [], []
    try:
        with _health_storage(config, workspace, create=False) as (directory, name):
            record = json.loads(_health_bytes(directory, name))
        if not isinstance(record, dict) or record.get("scope") != _health_scope(workspace, stamp):
            return [], []
        counts = _health_counts(record.get("counts"))
    except (OSError, ValueError, TypeError, RuntimeError):
        return [], []
    if not counts:
        return [], []
    summary = f"Shared brains checked: {counts.get('checked', 0)}. Notes sampled: {counts.get('sampled', 0)}."
    if counts.get("ready"):
        summary += f" Available for review in Memory → Queue: {counts['ready']}."
    if counts.get("limited"):
        summary += f" {_BRAIN_ACTIONS['limited']}"
    return [summary], [
        {"text": action, "count": counts[reason]}
        for reason, action in _BRAIN_ACTIONS.items() if reason != "limited" and counts.get(reason)
    ]

# The step files dispatched by the current Care prompt (stock/schedules.json).
STEP_FILES: dict[str, str] = {
    "unsure": "curation-pass-1-unsure.md",
    "regions": "curation-pass-2-regions.md",
    "stale": "curation-pass-3-stale-notes.md",
    "projects": "curation-pass-10-projects.md",
    "guide-review": "curation-pass-7-guide-body.md",
    "rules": "curation-pass-7b-decision-rules.md",
    "opportunities": "curation-pass-opportunities.md",
    "hygiene": "curation-pass-6-hygiene.md",
}

# Read-only links for reports already on disk. The current prompt never
# dispatches these steps.
LEGACY_STEP_FILES: dict[str, str] = {
    "drain": "drain-legacy-queues.md",
    "second-look": "curation-pass-8-second-look.md",
    "closed-tasks": "curation-pass-9-closed-tasks.md",
    "learnings": "curation-pass-4-learnings.md",
}

_STEP_LINE = re.compile(r"^\s*[-*]\s+\[([ xX!])\]\s+([A-Za-z0-9][A-Za-z0-9_-]{0,63})\s*:\s*(.*)$")
_DATE = re.compile(r"\b(\d{4}-\d{2}-\d{2})\b")
_DATE_LINE = re.compile(r"^\s*(?:date:\s*)?\d{4}-\d{2}-\d{2}\b", re.IGNORECASE)
_WEEKLY = re.compile(r"^\s*Weekly done:\s*(.*)$", re.IGNORECASE)
_INTERRUPTED = re.compile(r"^\s*Interrupted last run:\s*(.*)$", re.IGNORECASE)
_RETRY = re.compile(r"^\s*Weekly retry:\s*(.*)$", re.IGNORECASE)
_RETRY_PAIR = re.compile(r"^([A-Za-z0-9][A-Za-z0-9_-]{0,63})\s*=\s*(\d{1,3})$")
# "## What needs you", a bare "What needs you" line or a bold one, with an
# optional trailing colon: the prompt asks for the heading, the reply style
# writes the bare line, and a model may bold it.
_NEEDS_HEADING = re.compile(r"^\s*(?:#{1,6}\s+)?(\*\*)?What needs you:?(?(1)\*\*):?\s*$", re.IGNORECASE)
_NOTES_HEADING = re.compile(r"^\s*(?:#{1,6}\s+)?(\*\*)?Notes:?(?(1)\*\*):?\s*$", re.IGNORECASE)
_HEADING = re.compile(r"^\s*#{1,6}\s+")
_SECTION = re.compile(r"^\s*#{2,6}\s+")
_LIST_ITEM = re.compile(r"^\s*(?:\d{1,3}[.)]|[-*+])\s+(.*)$")
# What a model writes for "no ids" instead of leaving the line out.
_PLACEHOLDERS = {"none", "n/a", "na", "-", "\u2014", "empty", "nothing"}
_BOLD_LEAD = re.compile(r"^\*\*(.+?)\*\*\s*[:\-\u2014]?\s*(.*)$")
# The machine-readable tail of a needs-you item: `(path: People/User.md)`, the
# path and the report section holding the item's details
# (`(path: People/User.md; section: Hygiene)`), or the section alone
# (`(section: Hygiene)`). A path never holds `;` (see _PATH_ASCII), so the
# first `; section:` ends it.
_TAIL = re.compile(
    r"\s*\((?:path:\s*`?([^()`]*?)`?\s*(?:;\s*section:\s*([^()`;]*?)\s*)?|section:\s*([^()`;]*?)\s*)\)\s*\.?\s*$",
    re.IGNORECASE,
)
_NEEDS_LEAD = re.compile(r"^needs you:\s*", re.IGNORECASE)
# A file name ends in an extension: `memory_status` is a tool, not a file.
_FILE_EXTENSION = re.compile(r"\.[A-Za-z0-9]{1,10}$")
_NOTE_LEAD = re.compile(r"^note:\s*", re.IGNORECASE)
_CHECKBOX_LEAD = re.compile(r"^\[[ xX!]\]\s+")
# The end of the first sentence: a stop, then a capital, a digit or a quote.
_SENTENCE_END = re.compile(r"[.?!](?=\s+[A-Z0-9\"\u201c(])")
# Path characters: ASCII letters, digits and a few marks, or any non-ASCII
# letter, mark or digit. No parentheses (the `(path: …)` tail cannot hold them)
# and no control, format or bidi character (U+202E would make a path read
# backwards on screen).
_PATH_ASCII = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _.,'&+-")
# A proposal file, named as `ciao proposal-check` accepts it.
_PROPOSAL_PATH = re.compile(r"Workspace/Proposals/[a-z0-9]+(?:-[a-z0-9]+)*\.md")
_FRONT_MATTER = re.compile(r"\A---[ \t]*\r?\n(.*?\r?\n)---[ \t]*(?:\r?\n|\Z)", re.DOTALL)
_PROPOSAL_STATUS = re.compile(r"^status[ \t]*:[ \t]*['\"]?([^'\"\r\n#]*?)['\"]?[ \t]*(?:#.*)?\r?$", re.MULTILINE)
_STATES = {" ": "open", "x": "done", "X": "done", "!": "blocked"}
# The em dash the prompt writes, and the ASCII stand-ins a model may use instead.
_EVIDENCE_SEPARATORS = (" \u2014 ", " -- ", " \u2013 ")


def _clip(text: str) -> str:
    text = " ".join(text.split())
    return text if len(text) <= MAX_FIELD_CHARS else text[: MAX_FIELD_CHARS - 1] + "\u2026"


def _split_step(state: str, rest: str) -> dict[str, str]:
    what, tail = rest, ""
    for separator in _EVIDENCE_SEPARATORS:
        if separator in rest:
            what, tail = rest.split(separator, 1)
            break
    evidence, verify = tail, ""
    if state == "blocked":
        evidence = re.sub(r"^blocked:\s*", "", tail, flags=re.IGNORECASE)
    else:
        marker = tail.lower().rfind("; verify:")
        if marker >= 0:
            evidence, verify = tail[:marker], tail[marker + len("; verify:"):]
        elif tail.lower().startswith("verify:"):
            evidence, verify = "", tail[len("verify:"):]
    return {"what": _clip(what), "evidence": _clip(evidence), "verify": _clip(verify)}


def _ids(raw: str) -> list[str]:
    parts = (piece.strip().strip("`").strip(".") for piece in re.split(r"[,\s]+", raw))
    return [part for part in parts if part and part.lower() not in _PLACEHOLDERS][:MAX_STEPS]


def _retry(raw: str) -> list[dict[str, Any]]:
    pairs: list[dict[str, Any]] = []
    for piece in raw.split(","):
        found = _RETRY_PAIR.match(piece.replace("`", "").strip())
        if found and len(pairs) < MAX_STEPS:
            pairs.append({"id": found.group(1).lower(), "runs": int(found.group(2))})
    return pairs


def vault_relative_path(raw: str) -> str:
    """`raw` as a confined vault-relative path, or "" when it is not one.

    The path a care item names becomes a button, so it must stay inside the
    vault: no absolute or home path, no drive letter, no backslash, no empty,
    `.` or `..` segment, no control character. `AGENTS.md` names the
    workspace guide.
    """
    value = raw.strip().strip("`").strip()
    if not value or len(value) > MAX_PATH_CHARS:
        return ""
    if value.startswith(("/", "~")) or "\\" in value or re.match(r"^[A-Za-z]:", value):
        return ""
    for segment in value.split("/"):
        # A dot-segment is `.`, `..` or a hidden file (`.env`, `.git`): none is a note.
        if not segment or segment.startswith(".") or segment != segment.strip():
            return ""
        if not all(_path_char(ch) for ch in segment):
            return ""
    return value


def report_section(raw: str) -> str:
    """`raw` as the name of a heading in the care report, or "" when it is not one.

    The name opens the report at that heading, so it is plain words only: the
    leading `#` marks and surrounding space are dropped, and anything longer
    than a heading may be, or holding a character a vault path may not (a
    slash, a bracket, a control or bidi character), gives no section.
    """
    value = " ".join(raw.strip().strip("`").strip().lstrip("#").split())
    if not value or len(value) > MAX_SECTION_CHARS:
        return ""
    return value if all(_path_char(ch) for ch in value) else ""


def _path_char(ch: str) -> bool:
    if ch in _PATH_ASCII:
        return True
    return ord(ch) > 127 and unicodedata.category(ch)[0] in "LMN"


def is_proposal_path(path: str) -> bool:
    """Whether a needs-you path is a proposal file under `Workspace/Proposals/`."""
    return bool(_PROPOSAL_PATH.fullmatch(path))


def backticked_path(text: str) -> str:
    """The first backticked vault path in `text`, or "" when none passes.

    Only for an item with no `(path: …)` tail. The text must hold an even
    number of backticks, so every span is a quoted one: with a stray tick the
    pairing is unknowable and unquoted words could be read as a path, so there
    is no path at all. The spans are the odd pieces of `text.split("`")`. A
    span longer than a path may be, or with space at either end, is not a
    clean quote either, and also gives no path rather than being skipped. A
    span counts when :func:`vault_relative_path` accepts it (the same
    confinement as the tail) and it is `AGENTS.md` or a file under a folder
    (`Workspace/Unsure.md`): a bare word or a command in backticks is a
    mention, not a location.
    """
    pieces = text.split("`")
    if len(pieces) % 2 == 0:
        return ""
    for span in pieces[1::2]:
        if len(span) > MAX_PATH_CHARS or span != span.strip():
            return ""
        path = vault_relative_path(span)
        if path == GUIDE_PATH or ("/" in path and _FILE_EXTENSION.search(path)):
            return path
    return ""


def _first_sentence(text: str) -> tuple[str, str]:
    end = _SENTENCE_END.search(text)
    if end is None:
        return text, ""
    return text[: end.end()], text[end.end():]


def _needs_item(text: str) -> dict[str, str]:
    """One needs-you item: a short title, the rest, and the file it points at.

    The care prompt asks for `<plain sentence> (path: <vault-relative path>)`,
    optionally with `; section: <report heading>` after the path, or
    `(section: <report heading>)` alone. The title is the first sentence (or a
    bold lead), the detail the rest, `path` the tail's path once
    :func:`vault_relative_path` accepted it, and `section` the heading once
    :func:`report_section` accepted it; an unsafe value is "", and the app then
    offers nothing for it. An item with no tail (a model that missed the
    standard) takes its first backticked vault path instead, and its text loses
    the backticks the page would show raw.
    """
    text = _NEEDS_LEAD.sub("", " ".join(text.split()))
    tail = _TAIL.search(text)
    section = ""
    if tail:
        path = vault_relative_path(tail.group(1) or "")
        section = report_section(tail.group(2) or tail.group(3) or "")
        text = text[: tail.start()].rstrip()
    else:
        path = backticked_path(text)
        text = text.replace("`", "")
    bold = _BOLD_LEAD.match(text)
    title, detail = (bold.group(1), bold.group(2)) if bold else _first_sentence(text)
    return {"title": _clip(title.strip()), "detail": _clip(detail.strip()), "path": path, "section": section}


def parse_care_report(text: str) -> dict[str, Any]:
    """Parse the text of a care report. Pure: no I/O, never raises.

    The checklist is the `- [ ]` / `- [x]` / `- [!]` lines before the first
    `##` heading; a checkbox in a later section (a hygiene finding, say) is not a
    step. `## What needs you` (or a bare or bold "What needs you" line) opens a
    list of numbered or bulleted items, ended by the next heading. `## Notes`
    opens the run's informational bullets, which ask nothing of the person.
    """
    updated = ""
    weekly_done = ""
    weekly_retry: list[dict[str, Any]] = []
    interrupted: list[str] = []
    steps: list[dict[str, str]] = []
    needs: list[dict[str, str]] = []
    notes: list[str] = []
    nothing_due = False
    recognised = False
    in_checklist = True
    in_needs = False
    in_notes = False
    current: list[str] | None = None

    def flush() -> None:
        if current is None:
            return
        joined = " ".join(current)
        if in_notes:
            note = _clip(_NOTE_LEAD.sub("", _CHECKBOX_LEAD.sub("", " ".join(joined.split()))))
            if note and len(notes) < MAX_NOTES:
                notes.append(note)
        elif len(needs) < MAX_NEEDS:
            needs.append(_needs_item(joined))

    for line in text.splitlines():
        notes_heading = bool(_NOTES_HEADING.match(line))
        if notes_heading or _NEEDS_HEADING.match(line):
            flush()
            current = None
            in_notes = notes_heading
            in_needs = True
            in_checklist = False
            recognised = True
            continue
        if in_needs:
            if _HEADING.match(line):
                flush()
                current = None
                in_needs = False
                in_notes = False
            else:
                item = _LIST_ITEM.match(line)
                if item:
                    flush()
                    current = [item.group(1)]
                elif current is not None and line.strip():
                    current.append(line.strip())
                continue
        # A section heading ends the checklist only once it has begun: a report
        # titled with `##`, or one that heads its list "## Checklist", still has
        # its steps below that heading.
        if _SECTION.match(line) and steps:
            in_checklist = False
            continue
        if not in_checklist:
            continue
        step = _STEP_LINE.match(line)
        if step:
            recognised = True
            if len(steps) < MAX_STEPS:
                state = _STATES[step.group(1)]
                steps.append({"id": step.group(2).lower(), "state": state, **_split_step(state, step.group(3))})
            continue
        weekly = _WEEKLY.match(line)
        if weekly:
            recognised = True
            found = _DATE.search(weekly.group(1))
            weekly_done = found.group(1) if found else ""
            continue
        retry = _RETRY.match(line)
        if retry:
            recognised = True
            weekly_retry = _retry(retry.group(1))
            continue
        interrupted_line = _INTERRUPTED.match(line)
        if interrupted_line:
            recognised = True
            interrupted = _ids(interrupted_line.group(1))
            continue
        if not updated and not steps and (_HEADING.match(line) or _DATE_LINE.match(line)):
            found = _DATE.search(line)
            if found:
                updated = found.group(1)
                recognised = True
            continue
        if line.strip().lower().rstrip(".") == "nothing due":
            nothing_due = True
            recognised = True
    if in_needs:
        flush()

    counts = {
        "total": len(steps),
        "done": sum(1 for s in steps if s["state"] == "done"),
        "blocked": sum(1 for s in steps if s["state"] == "blocked"),
        "open": sum(1 for s in steps if s["state"] == "open"),
    }
    return {
        "updated": updated,
        "weekly_done": weekly_done,
        "weekly_retry": weekly_retry,
        "interrupted_ids": interrupted,
        "nothing_due": nothing_due and not steps,
        "steps": steps,
        "needs_you": needs,
        "notes": notes,
        "shared_suggestions": [],
        "counts": counts,
        "malformed": not recognised,
    }


def _empty(status: str) -> dict[str, Any]:
    body = parse_care_report("")
    body["malformed"] = False
    return {"status": status, "modified_at": "", **body}


# Read once at import: whether `os.open` takes `dir_fd` (POSIX yes, Windows no).
_OPEN_TAKES_DIR_FD = os.open in os.supports_dir_fd


def _fd_relative_supported() -> bool:
    return sys.platform != "win32" and _OPEN_TAKES_DIR_FD


def _read_fd(
    fd: int, expect: os.stat_result | None = None, *, limit: int = MAX_REPORT_BYTES, tail: bool = False
) -> tuple[str, bytes, float]:
    """Judge and read an opened descriptor: a regular file with one link, under the cap.

    `expect` is the `lstat` taken before a path-based open; the opened file must
    be that same file, so a swap between the check and the open is refused.
    With `tail`, a file over `limit` is not refused: its last `limit` bytes are
    read and the status is `tail` (an append-only log keeps its newest lines last).
    """
    info = os.fstat(fd)
    if not stat_module.S_ISREG(info.st_mode):
        return "unreadable", b"", 0.0
    # A hard link makes the report another file's contents under the vault's name.
    if info.st_nlink > 1:
        return "unreadable", b"", 0.0
    if expect is not None and (expect.st_ino or expect.st_dev) and (
        (info.st_dev, info.st_ino) != (expect.st_dev, expect.st_ino)
    ):
        return "unreadable", b"", 0.0
    status = "ok"
    if info.st_size > limit:
        if not tail:
            return "too_large", b"", 0.0
        os.lseek(fd, info.st_size - limit, os.SEEK_SET)
        status = "tail"
    chunks: list[bytes] = []
    remaining = limit + 1
    while remaining > 0:
        chunk = os.read(fd, min(remaining, 16384))
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    raw = b"".join(chunks)
    if len(raw) > limit:
        if not tail:
            return "too_large", b"", 0.0
        raw, status = raw[-limit:], "tail"
    return status, raw, info.st_mtime


def _read_fd_relative(
    vault_root: Path, parts: tuple[str, ...], *, limit: int = MAX_REPORT_BYTES, tail: bool = False
) -> tuple[str, bytes, float]:
    """POSIX: open the report without following a symlink at any step.

    Each folder and the file are opened relative to the one before, from the
    vault's own descriptor, with `O_NOFOLLOW`, so a symlink planted at
    `Workspace` or at the file (or swapped in between a check and the open) is
    refused, not followed. `O_NONBLOCK` keeps a FIFO from hanging the open; the descriptor is
    then `fstat`ed, so the type and size checked are those of what was opened.
    """
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    nonblock = getattr(os, "O_NONBLOCK", 0)
    directory = getattr(os, "O_DIRECTORY", 0)
    dir_fd = os.open(vault_root, os.O_RDONLY | directory)
    try:
        for folder in parts[:-1]:
            next_fd = os.open(folder, os.O_RDONLY | directory | nofollow, dir_fd=dir_fd)
            os.close(dir_fd)
            dir_fd = next_fd
        fd = os.open(parts[-1], os.O_RDONLY | nofollow | nonblock, dir_fd=dir_fd)
    finally:
        os.close(dir_fd)
    try:
        return _read_fd(fd, limit=limit, tail=tail)
    finally:
        os.close(fd)


# The reparse tags that redirect a path: a symlink and a junction (mount
# point). Other reparse points are not links: OneDrive Files On-Demand marks
# every synced file and folder with a cloud tag even when fully downloaded.
_LINK_REPARSE_TAGS = {
    getattr(stat_module, "IO_REPARSE_TAG_SYMLINK", 0xA000000C),
    getattr(stat_module, "IO_REPARSE_TAG_MOUNT_POINT", 0xA0000003),
}


def _is_link(info: os.stat_result) -> bool:
    """A symlink, or on Windows a symlink or junction reparse point.

    The resolved-path-inside-the-vault check and the same-file check after the
    open stay the backstop for anything else.
    """
    if stat_module.S_ISLNK(info.st_mode):
        return True
    attributes = getattr(info, "st_file_attributes", 0)
    if not attributes & getattr(stat_module, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400):
        return False
    return getattr(info, "st_reparse_tag", 0) in _LINK_REPARSE_TAGS


def _read_by_path(
    vault_root: Path, parts: tuple[str, ...], *, limit: int = MAX_REPORT_BYTES, tail: bool = False
) -> tuple[str, bytes, float]:
    """Windows (no `dir_fd`): check each step with `lstat`, then open and re-check.

    No folder on the way and not the file may be a symlink or reparse point,
    each folder must be a folder and the file a regular file, and the resolved
    path must sit under the vault. The opened file is then `fstat`ed and must be
    the very file `lstat` saw (device and file index), so a swap between the
    checks and the open is refused rather than followed.
    """
    root = vault_root.resolve()
    folder = root
    for name in parts[:-1]:
        folder = folder / name
        folder_info = os.lstat(folder)
        if _is_link(folder_info) or not stat_module.S_ISDIR(folder_info.st_mode):
            return "unreadable", b"", 0.0
    path = folder / parts[-1]
    info = os.lstat(path)
    if _is_link(info) or not stat_module.S_ISREG(info.st_mode):
        return "unreadable", b"", 0.0
    if not path.resolve().is_relative_to(root):
        return "unreadable", b"", 0.0
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_BINARY", 0))
    try:
        return _read_fd(fd, expect=info, limit=limit, tail=tail)
    finally:
        os.close(fd)


def _read_bounded(
    vault_root: Path,
    parts: tuple[str, ...] = REPORT_RELATIVE_PATH.parts,
    *,
    limit: int = MAX_REPORT_BYTES,
    tail: bool = False,
) -> tuple[str, bytes, float]:
    if _fd_relative_supported():
        return _read_fd_relative(vault_root, parts, limit=limit, tail=tail)
    return _read_by_path(vault_root, parts, limit=limit, tail=tail)


def read_vault_file(
    vault_root: Path, parts: tuple[str, ...], *, limit: int = MAX_REPORT_BYTES, tail: bool = False
) -> tuple[str, bytes, float]:
    """Another vault file read the way the report is: no symlink at any step, a
    regular single-link file, at most `limit` bytes (the last ones with `tail`).

    Returns `(status, raw, mtime)`; status is `ok`, `tail`, `too_large` or
    `unreadable`. Raises `FileNotFoundError` for a missing file and `OSError`
    for a link or an I/O error, like the report's own read.
    """
    return _read_bounded(vault_root, parts, limit=limit, tail=tail)


def list_vault_folder(vault_root: Path, parts: tuple[str, ...]) -> list[str]:
    """The entry names of a vault folder, opened without following a link at any step.

    POSIX opens each folder relative to the one before with `O_NOFOLLOW`;
    Windows checks each step with `lstat` (no link or reparse point) and that the
    folder resolves inside the vault. Raises `OSError` (missing included).
    """
    if _fd_relative_supported():
        nofollow = getattr(os, "O_NOFOLLOW", 0)
        directory = getattr(os, "O_DIRECTORY", 0)
        dir_fd = os.open(vault_root, os.O_RDONLY | directory)
        try:
            for name in parts:
                next_fd = os.open(name, os.O_RDONLY | directory | nofollow, dir_fd=dir_fd)
                os.close(dir_fd)
                dir_fd = next_fd
            return os.listdir(dir_fd)
        finally:
            os.close(dir_fd)
    root = vault_root.resolve()
    current = root
    for name in parts:
        current = current / name
        info = os.lstat(current)
        if _is_link(info) or not stat_module.S_ISDIR(info.st_mode):
            raise NotADirectoryError(str(name))
    if not current.resolve().is_relative_to(root):
        raise NotADirectoryError(parts[-1] if parts else "")
    return os.listdir(current)


def read_proposal_status(vault_root: Path, path: str) -> str:
    """The `status:` of the proposal file at vault-relative `path`, or "". Never raises.

    Read the same way as the report (bounded, no symlink at any step), and only
    for a path :func:`is_proposal_path` accepts. "" means the file is missing,
    unreadable or has no valid status. Lets the page drop an item a person has
    already approved and applied, or rejected, before the next run rewrites
    the report.
    """
    if not is_proposal_path(path):
        return ""
    try:
        status, raw, _mtime = _read_bounded(vault_root, tuple(path.split("/")))
    except (OSError, ValueError, RuntimeError):
        return ""
    if status != "ok":
        return ""
    text = raw.decode("utf-8", errors="replace")
    front = _FRONT_MATTER.match(text)
    if front is None:
        return ""
    # Exactly one status key: two would mean the file says two things.
    found = _PROPOSAL_STATUS.findall(front.group(1))
    value = found[0] if len(found) == 1 else ""
    return value if value in PROPOSAL_STATUSES else ""


def read_care_report(
    vault_root: Path, *, config: CiaoConfig | None = None, workspace_name: str = "",
) -> dict[str, Any]:
    """Read `<vault_root>/Workspace/Care-Report.md`. Never raises.

    `status` is `missing` (no report yet: care never ran here), `too_large`,
    `unreadable` (a symlink, a directory, a FIFO or any other non-regular file,
    or an I/O error) or `ok`.
    """
    try:
        status, raw, mtime = _read_bounded(vault_root)
    except FileNotFoundError:
        return _empty("missing")
    except OSError:
        # ELOOP (a symlink), ENOTDIR (`Workspace` is not a folder), EACCES, EIO.
        return _empty("unreadable")
    except (ValueError, RuntimeError):
        return _empty("unreadable")
    if status != "ok":
        return _empty(status)
    text = raw.decode("utf-8", errors="replace")
    modified = datetime.fromtimestamp(mtime, UTC).isoformat().replace("+00:00", "Z")
    body = parse_care_report(text)
    if config is not None and workspace_name:
        notes, body["shared_suggestions"] = _health_follow_up(config, workspace_name, _report_stamp(raw, mtime))
        body["notes"].extend(notes)
    for item in body["needs_you"]:
        item["proposal_status"] = read_proposal_status(vault_root, item["path"]) if is_proposal_path(item["path"]) else ""
    return {"status": "ok", "modified_at": modified, **body}
