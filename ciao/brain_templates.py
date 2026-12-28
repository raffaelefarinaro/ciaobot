"""Pure Markdown builders for new notes and shared brain starter files."""

from __future__ import annotations

import json
import re
from datetime import date
from typing import NamedTuple

from ciao.frontmatter import yaml_scalar

_SECTIONS = {
    "project": ("Goal", "Current state", "Next steps", "Decisions"),
    "person": ("Role and context", "Relationships", "Interactions"),
    "resource": ("Source", "Key points", "When to use it"),
    "decision": ("Decision", "Context", "Alternatives considered", "Consequences"),
    "plan": ("Objective", "Milestones", "Owners and deadlines", "Risks"),
    "document": ("Summary", "Details", "References"),
    "place": ("Location", "Practical details", "Visits"),
    "idea": ("Problem", "Proposal", "Open questions"),
    "journal": ("Events", "Reflections", "Follow-up"),
    "note": ("Summary", "Details"),
}
SUPPORTED_CATEGORIES = tuple(_SECTIONS)
COLLECTIONS = {
    "person": "People", "project": "Projects", "place": "Places", "resource": "Resources",
    "idea": "Ideas", "journal": "Journal", "decision": "Decisions", "plan": "Plans",
    "document": "Documents", "note": "Notes",
}
MAX_NOTE_REFERENCES = 32
MAX_ALIAS_CHARS = 200
MAX_RELATED_CHARS = 512
CONTROL_RE = re.compile("[\x00-\x1f\x7f-\x9f\u2028\u2029]")


class PublicSetup(NamedTuple):
    """Everything an approved setup may say in the shared README. Private routing has no field here."""

    purpose: str
    conventions: tuple[str, ...] = ()
    examples: tuple[str, ...] = ()


class NoteCreateError(ValueError):
    """A refusal with a stable ``code`` the control plane maps one to one."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _references(field: str, values: list[str], limit: int) -> list[str]:
    code = f"note_{field}_invalid"
    if not isinstance(values, list) or len(values) > MAX_NOTE_REFERENCES:
        raise NoteCreateError(code, f"{field} must be a list of at most {MAX_NOTE_REFERENCES} values.")
    cleaned: list[str] = []
    for value in values:
        if (
            not isinstance(value, str)
            or len(value) > limit
            or CONTROL_RE.search(value)
            or not value.strip()
        ):
            raise NoteCreateError(
                code, f"Each value in {field} must be 1 to {limit} characters without control characters.",
            )
        cleaned.append(value.strip())
    return list(dict.fromkeys(cleaned))


def render_note(
    type_id: str,
    title: str,
    description: str,
    tags: list[str],
    body: str,
    *,
    today: str,
    aliases: list[str] | None = None,
    related: list[str] | None = None,
    active_project: bool = False,
) -> str:
    """Canonical new-note envelope. Never augment a Queue-approved body."""
    lines = ["---", f"type: {yaml_scalar(type_id)}", f"title: {yaml_scalar(title)}"]
    if description:
        lines.append(f"description: {yaml_scalar(description)}")
    lines.append(f"tags: [{', '.join(yaml_scalar(tag) for tag in tags)}]")
    for field, values, limit in (
        ("aliases", aliases, MAX_ALIAS_CHARS), ("related", related, MAX_RELATED_CHARS),
    ):
        if values is not None:
            # JSON arrays are YAML flow sequences, including names with commas.
            lines.append(f"{field}: {json.dumps(_references(field, values, limit))}")
    if active_project:
        lines.append("status: active")
    lines += [f"created: {today}", f"updated: {today}", "---", "", f"# {title}"]
    if stripped := body.strip("\n"):
        lines += ["", stripped]
    return "\n".join(lines) + "\n"


def render_shared_note(
    type_id: str,
    title: str,
    description: str,
    tags: list[str],
    body: str,
    *,
    today: str,
    aliases: list[str],
    related: list[str],
    active_project: bool = False,
) -> str:
    """Use typed headings only for blank drafts. Keep supplied prose intact."""
    if not body.strip():
        body = "\n\n".join(f"## {heading}" for heading in _SECTIONS.get(type_id, ()))
    return render_note(
        type_id, title, description, tags or [type_id], body, today=today,
        aliases=aliases, related=related, active_project=active_project,
    )


def starter_files(public: PublicSetup, categories: list[str], *, today: str | None = None) -> dict[str, str]:
    """Return relative paths and reproducible file contents for a new brain."""
    stamp = today or date.today().isoformat()
    purpose = public.purpose
    guidance = "".join(
        f"\n## {heading}\n\n" + "".join(f"- {line}\n" for line in lines)
        for heading, lines in (("Conventions", public.conventions), ("Examples", public.examples)) if lines
    )
    files = {
        "README.md": render_note(
            "document", "Shared brain", purpose.strip(), ["overview"],
            f"{purpose.strip()}\n\n"
            "Start with the [index](INDEX.md). Copy a template into a new Markdown file "
            "named for its subject. Replace the title and description, set both dates "
            "to the creation date (YYYY-MM-DD), and add the note to the index.\n\n"
            "Use aliases for alternate names and related for paths to other notes "
            "in this brain. Change updated only after reviewing the note. "
            "Keep private notes and credentials out of this folder.\n" + guidance,
            today=stamp, related=["INDEX.md"],
        ),
        "INDEX.md": "",
    }
    index = ["[About this brain](README.md)", "", "## Notes", "", "## Templates", ""]
    for category in dict.fromkeys(categories or SUPPORTED_CATEGORIES):
        if category not in _SECTIONS:
            raise ValueError(f"Unsupported brain category: {category!r}")
        path = f"Templates/{category}.md"
        index.append(f"- [{category.title()}]({path}) → `{COLLECTIONS[category]}/`")
        files[path] = render_shared_note(
            category, "Title", "One-sentence summary", [category], "",
            today="YYYY-MM-DD", aliases=[], related=[],
        )
    files["INDEX.md"] = render_note(
        "document", "Index", "Shared notes and templates", ["index"], "\n".join(index),
        today=stamp, related=["README.md"],
    )
    return files
