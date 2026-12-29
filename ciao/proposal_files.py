"""The proposal file: what an agent writes when it is asked for a proposal.

The agent writes one Markdown file,
``Workspace/Proposals/<slug>.md``, with YAML front matter and a body. A person
files the issue or applies the edit from that file, or asks the agent to.

:func:`check` is the whole validator: it reports every problem at once, in words
the agent can act on, and never touches the file. It does not judge whether the
proposal is a good one.
"""

from __future__ import annotations

import datetime as _dt
import re
from typing import Any

import yaml

from ciao.redact import redact_text

LEARNING_TYPES = ("skill-edit", "command-edit", "interaction-preference", "automation")
PROPOSAL_TYPES = (*LEARNING_TYPES, "upstream-issue", "guide-edit", "note-retire")
PROPOSAL_STATUSES = ("draft", "ready", "applied", "rejected")
PROPOSALS_DIR = "Proposals"

REQUIRED_FIELDS = (
    "type",
    "target",
    "title",
    "summary",
    "rationale",
    "evidence",
    "proposed_change",
    "created",
    "status",
)

MAX_FILE_BYTES = 64 * 1024
MAX_TITLE_CHARS = 120
MAX_SUMMARY_CHARS = 400
MAX_EVIDENCE_ITEMS = 20

_SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_SKILL_NAME = re.compile(r"[a-z0-9][a-z0-9._-]*")
_COMMAND_NAME = re.compile(r"[a-z][a-z0-9-]{0,63}")
_REPO = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
_FRONT_MATTER = re.compile(r"\A---[ \t]*\n(.*?\n)---[ \t]*(?:\n|\Z)(.*)\Z", re.DOTALL)


def _relative_path_problem(value: str, *, suffix: str = "") -> str | None:
    if value.startswith(("/", "~")) or ".." in value.replace("\\", "/").split("/"):
        return "must be a relative path without `..`"
    if suffix and not value.endswith(suffix):
        return f"must end in `{suffix}`"
    return None


def _target_problem(kind: str, target: str) -> str | None:
    if kind == "command-edit" and not _COMMAND_NAME.fullmatch(target):
        return "`target` for a command-edit is the command name without a slash or extension, e.g. `weekly-review`"
    if kind == "interaction-preference" and not _SLUG.fullmatch(target):
        return "`target` for an interaction-preference is a stable lowercase scope-and-purpose slug, e.g. `reviews-summary-first`"
    if kind == "automation" and not _SLUG.fullmatch(target):
        return (
            "`target` for an automation is a stable lowercase slug for its purpose, "
            "including the project when applicable, for example `analytics-weekly-funnel`"
        )
    if kind == "skill-edit" and not _SKILL_NAME.fullmatch(target):
        return "`target` for a skill-edit is the skill's name, for example `weekly-review`"
    if kind == "upstream-issue" and not _REPO.fullmatch(target):
        return "`target` for an upstream-issue is the repository as `owner/name`"
    if kind == "guide-edit":
        why = _relative_path_problem(target)
        if why:
            return f"`target` for a guide-edit {why} (for example `AGENTS.md`)"
    if kind == "note-retire":
        why = _relative_path_problem(target, suffix=".md")
        if why:
            return f"`target` for a note-retire is the note's vault path; it {why}"
    return None


def _blank(value: object) -> bool:
    if value is None:
        return True
    if isinstance(value, str):
        return not value.strip()
    if isinstance(value, (list, dict)):
        return not value
    return False


def read_front_matter(text: str) -> tuple[dict[str, Any], str] | None:
    """The front matter as a mapping and the body after it; None when there is none to read."""
    match = _FRONT_MATTER.match(text)
    if match is None:
        return None
    try:
        loaded = yaml.safe_load(match.group(1))
    except yaml.YAMLError:
        return None
    if not isinstance(loaded, dict):
        return None
    return loaded, match.group(2)


_WORD_EDGES = "\"'`()[]{}<>,;."


def bounded_metadata(value: object) -> bool:
    """Refuse cyclic or excessively complex YAML before traversing its values."""
    pending = [(value, 0)]
    seen: set[int] = set()
    visited = 0
    while pending:
        item, depth = pending.pop()
        visited += 1
        if visited > 4096 or depth > 64:
            return False
        if isinstance(item, (dict, list)):
            if id(item) in seen:
                return False
            seen.add(id(item))
            children = item.values() if isinstance(item, dict) else item
            pending.extend((child, depth + 1) for child in children)
    return True


def _strings(value: object) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        return [entry for item in value for entry in _strings(item)]
    if isinstance(value, dict):
        return [entry for item in value.values() for entry in _strings(item)]
    return []


# Only exempt familiar absolute directory trees with short components.
# A slash alone, padding, or a long opaque segment is still suspicious.
_LOCAL_PATH = re.compile(
    r"/(?:Users|home|Volumes|private|var|tmp|opt|usr|etc|mnt|srv)/"
    r"(?:[A-Za-z0-9_-]{1,39}/)+[A-Za-z0-9_-]{0,39}"
)


def _shaped(line: str) -> bool:
    return redact_text(line) != line and not _LOCAL_PATH.fullmatch(line.strip())


def credential_problem(text: str, fields: dict[str, Any], body: str) -> str | None:
    """Check raw lines plus decoded YAML and Markdown, including quoted words."""
    leaking = [n for n, line in enumerate(text.splitlines(), 1) if _shaped(line)]
    if leaking:
        shown = ", ".join(str(n) for n in leaking[:5])
        return f"credential-shaped text on line(s) {shown}: name the credential, never its value"
    for value in [*_strings(fields), body]:
        if any(_shaped(line) for line in value.splitlines()) or any(
            _shaped(word.strip(_WORD_EDGES)) for word in value.split()
        ):
            return "credential-shaped text in proposal: name the credential, never its value"
    return None


def check(text: str, *, filename: str, parent: str | None = None) -> list[str]:
    """Every problem with one proposal file; an empty list means it is valid."""
    problems: list[str] = []
    if len(text.encode("utf-8")) > MAX_FILE_BYTES:
        return [f"the file is over {MAX_FILE_BYTES // 1024} KB; cut it down"]
    if not filename.endswith(".md") or not _SLUG.fullmatch(filename[:-3]):
        problems.append(
            f"file name `{filename}` must be a lowercase slug such as `tighten-memory-skill.md`"
        )
    if parent is not None and parent != PROPOSALS_DIR:
        problems.append(f"the file belongs in `Workspace/{PROPOSALS_DIR}/`, not in `{parent}/`")

    match = _FRONT_MATTER.match(text)
    if match is None:
        problems.append("the file must start with YAML front matter between two `---` lines")
        return problems
    try:
        loaded = yaml.safe_load(match.group(1))
    except yaml.YAMLError:
        problems.append("the front matter is not valid YAML; quote values that contain a colon")
        return problems
    if not isinstance(loaded, dict):
        problems.append("the front matter must be a list of `field: value` lines")
        return problems
    fields: dict[str, Any] = loaded
    if not bounded_metadata(fields):
        return problems + ["proposal metadata is cyclic or too complex"]

    missing = [name for name in REQUIRED_FIELDS if _blank(fields.get(name))]
    if missing:
        problems.append("missing or empty front matter fields: " + ", ".join(missing))
    unknown = sorted(str(name) for name in fields if name not in REQUIRED_FIELDS)
    if unknown:
        problems.append("unknown front matter fields: " + ", ".join(unknown))

    kind = fields.get("type")
    if not _blank(kind) and kind not in PROPOSAL_TYPES:
        problems.append("`type` must be one of " + ", ".join(PROPOSAL_TYPES))
    status = fields.get("status")
    if not _blank(status) and status not in PROPOSAL_STATUSES:
        problems.append("`status` must be one of " + ", ".join(PROPOSAL_STATUSES))

    target = fields.get("target")
    if isinstance(target, str) and target.strip():
        if kind in PROPOSAL_TYPES:
            why = _target_problem(str(kind), target.strip())
            if why:
                problems.append(why)
    elif not _blank(target):
        problems.append("`target` must be text")

    for name, limit in (("title", MAX_TITLE_CHARS), ("summary", MAX_SUMMARY_CHARS)):
        value = fields.get(name)
        if isinstance(value, str):
            if len(" ".join(value.split())) > limit:
                problems.append(f"`{name}` is over {limit} characters; shorten it")
        elif not _blank(value):
            problems.append(f"`{name}` must be text")
    for name in ("rationale", "proposed_change"):
        value = fields.get(name)
        if not _blank(value) and not isinstance(value, str):
            problems.append(f"`{name}` must be text")

    created = fields.get("created")
    if not _blank(created):
        if isinstance(created, _dt.datetime):
            problems.append("`created` is a date as YYYY-MM-DD, without a time")
        elif not isinstance(created, (_dt.date, str)):
            problems.append("`created` must be a date as YYYY-MM-DD")
        elif isinstance(created, str):
            try:
                _dt.date.fromisoformat(str(created))
            except ValueError:
                problems.append("`created` must be a date as YYYY-MM-DD")

    evidence = fields.get("evidence")
    if not _blank(evidence):
        if not isinstance(evidence, list) or not all(
            isinstance(item, str) and item.strip() for item in evidence
        ):
            problems.append(
                "`evidence` must be a list of links, note paths or chat ids, one per `-` line"
            )
        elif len(evidence) > MAX_EVIDENCE_ITEMS:
            problems.append(f"`evidence` lists more than {MAX_EVIDENCE_ITEMS} items; keep the best")

    if not match.group(2).strip():
        problems.append("the body is empty; explain the proposal in Markdown below the front matter")

    problem = credential_problem(text, fields, match.group(2))
    if problem:
        problems.append(problem)
    return problems
