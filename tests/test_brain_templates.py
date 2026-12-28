"""New note and shared brain rendering contracts."""

from datetime import date
from pathlib import Path

import pytest
import yaml

from ciao.brain_templates import SUPPORTED_CATEGORIES, PublicSetup, render_shared_note, starter_files
from ciao.frontmatter import split_frontmatter
from ciao.note_create import create_note, render_note


def test_starters_are_deterministic_and_scoped_to_selected_templates() -> None:
    files = starter_files(PublicSetup("Launch team"), ["decision", "person", "decision"])
    assert files == starter_files(PublicSetup("Launch team"), ["decision", "person"])
    assert set(files) == {"README.md", "INDEX.md", "Templates/decision.md", "Templates/person.md"}
    assert "Launch team" in files["README.md"]
    assert files["INDEX.md"].count("(Templates/decision.md)") == 1
    assert "## Consequences" in files["Templates/decision.md"]
    assert "## Relationships" in files["Templates/person.md"]
    with pytest.raises(ValueError):
        starter_files(PublicSetup(""), ["../private"])


def test_default_templates_have_typed_sections_and_no_real_dates() -> None:
    files = starter_files(PublicSetup(""), [])
    for path in ("README.md", "INDEX.md"):
        header, _ = split_frontmatter(files[path]) or ("", "")
        meta = yaml.safe_load(header)
        assert meta["type"] == "document"
        assert meta["created"] == meta["updated"] == date.today()
    for category in SUPPORTED_CATEGORIES:
        header, body = split_frontmatter(files[f"Templates/{category}.md"]) or ("", "")
        meta = yaml.safe_load(header)
        assert meta["type"] == category
        assert meta["created"] == meta["updated"] == "YYYY-MM-DD"
        assert meta["aliases"] == meta["related"] == []
        assert body.count("\n## ") >= 2


def test_private_and_shared_notes_agree_and_preserve_prose(tmp_path: Path) -> None:
    aliases = ["Rossi, Sofia", "yes", "A: B"]
    related = ["Projects/Launch [Q4].md"]
    body = "## Role\n\n- Lead  \n  since May."
    note = create_note(
        tmp_path, tmp_path, note_type="person", title="Sofia", description="Team lead",
        tags=None, body=body, today=date(2026, 5, 4), path="", aliases=aliases, related=related,
    )
    text = render_shared_note(
        "person", "Sofia", "Team lead", [], body,
        today="2026-05-04", aliases=aliases, related=related,
    )
    assert Path(note.path).read_text(encoding="utf-8") == text
    header, prose = split_frontmatter(text) or ("", "")
    meta = yaml.safe_load(header)
    assert meta["aliases"] == aliases
    assert meta["related"] == related
    assert prose == f"\n# Sofia\n\n{body}\n"


@pytest.mark.parametrize("body", ["", "Approved text."])
def test_queue_renderer_never_inserts_sections(body: str) -> None:
    text = render_note("note", "Draft", "", ["note"], body, today="2026-05-04")
    _, prose = split_frontmatter(text) or ("", "")
    assert prose == "\n# Draft\n" + (f"\n{body}\n" if body else "")
