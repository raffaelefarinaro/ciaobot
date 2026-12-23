"""Every project keeps a short main note and a log, and sorting never loses text."""
from __future__ import annotations

import io
import json
import os
from datetime import date, timedelta
from pathlib import Path

import pytest

from ciao import project_notes as pn
from ciao import unsure_list

TODAY = date(2026, 12, 23)
FRONT = "---\ntitle: Atlas\ntype: project\nstatus: active\n---\n\n"


def _notes(vault: Path, *, days: int = 0, later: int = 7200, adopted: bool = False) -> pn.ProjectNotes:
    import time
    return pn.ProjectNotes(
        vault, "personal", adopted=adopted,
        today=lambda: TODAY + timedelta(days=days), now=lambda: time.time() + later,
    )


def _write(vault: Path, relative: str, text: str) -> Path:
    path = vault / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="")
    return path


@pytest.fixture
def vault(tmp_path: Path) -> Path:
    root = tmp_path / "personal" / "memory-vault"
    (root / "Workspace").mkdir(parents=True)
    return root


def _tick(vault: Path) -> None:
    line = next(i for i in unsure_list.read_list(vault)["items"] if i["kind"] == "projects")
    assert unsure_list.actionable(line)
    unsure_list.change_line(vault, "tick", line["id"])


MESSY = FRONT + """# Atlas

Goal: ship the atlas.

## Updates

- Shipped v1.
  With a second line.
- Waiting for Rae.
```
## not a heading
- not an item
```

### Old plan

Superseded by v2.

| a | b |
|---|---|
| 1 | 2 |

## Status

Beta.
"""


def _ids(text: str) -> dict[str, str]:
    return {node.text.split("\n")[0]: node.id for node in pn._parse(text).nodes}


def test_a_sort_moves_whole_blocks_verbatim_under_their_headings() -> None:
    ids = _ids(MESSY)
    main, log = pn.sort_note(
        MESSY, pn.log_text("Atlas", "2026-12-01"),
        {ids["- Shipped v1."]: "log", ids["- Waiting for Rae."]: "open", ids["### Old plan"]: "log"}, "2026-12-23",
    )
    assert main.startswith(FRONT + "# Atlas\n\nGoal: ship the atlas.\n\n## Status\n\nBeta.\n\n## Open\n\n### Updates\n\n- Waiting")
    assert "Shipped" not in main and "Old plan" not in main and "## Updates\n" not in main.replace("### ", "")
    assert "## 2026-12-23: Moved from the project note\n\n### Updates\n\n- Shipped v1.\n  With a second line." in log
    assert "#### Old plan\n\nSuperseded by v2.\n\n| a | b |" in log


def test_a_child_with_its_own_destination_leaves_its_heading_behind() -> None:
    text = "# T\n\n## Work\n\n- one\n- two\n"
    ids = _ids(text)
    main, log = pn.sort_note(text, pn.log_text("T", "2026-12-01"), {ids["## Work"]: "log", ids["- two"]: "keep"}, "2026-12-23")
    assert main == "# T\n\n## Work\n\n- two\n"
    assert "### Work\n\n- one" in log


def test_newer_log_entries_go_above_older_ones() -> None:
    log = pn.log_text("T", "2026-12-01") + "\n## 2026-12-02: Older\n\n- x\n"
    text = "# T\n\n- done\n"
    _main, new_log = pn.sort_note(text, log, {_ids(text)["- done"]: "log"}, "2026-12-23")
    assert new_log.index("newest first") < new_log.index("2026-12-23: Moved") < new_log.index("2026-12-02: Older")


@pytest.mark.parametrize("plan", [{"b99": "log"}, {"b2": "trash"}, {"h1": "log"}])
def test_a_bad_plan_is_refused(plan: dict[str, str]) -> None:
    with pytest.raises(pn.ProjectNotesError):
        pn.sort_note("# T\n\ntext\n", pn.log_text("T", "2026-12-01"), plan, "2026-12-23")


def test_a_sort_that_would_lose_or_repeat_a_line_is_refused() -> None:
    for after in ("# T\n\n- a\n", "# T\n\n- a\n- b\n- b\n", "# T\n\n- a\n- B\n"):
        with pytest.raises(pn.ProjectNotesError, match="lose or change"):
            pn._refuse_loss(("# T\n\n- a\n- b\n", ""), (after, ""))


def test_fix_renames_repoints_and_adds_a_linked_log(vault: Path) -> None:
    _write(vault, "projects/active/atlas/README.md", FRONT + "# Atlas\n\nSee [plan](plan.md).\n")
    _write(vault, "projects/active/atlas/plan.md", "# Plan\n\nBack to [Atlas](README.md).\n")
    person = _write(vault, "People/Rae.md", "# Rae\n\n[Atlas](../projects/active/atlas/README.md#open)\n\nprojects/active/atlas/README.md\n")
    result = _notes(vault).fix()
    folder = vault / "projects/active/atlas"
    assert sorted(p.name for p in folder.iterdir()) == ["atlas.md", "log.md", "plan.md"]
    assert "[Atlas](atlas.md)" in (folder / "plan.md").read_text()
    assert "(../projects/active/atlas/atlas.md#open)" in person.read_text()
    assert (folder / "atlas.md").read_text().endswith("## Info\n\n- [Project log](log.md)\n")
    assert "title: Atlas log" in (folder / "log.md").read_text()
    renamed = next(f for f in result["fixed"] if f["action"] == "rename_main")
    assert renamed["text_mentions"] == ["memory-vault/People/Rae.md"]
    assert not [p for p in _notes(vault).check()["projects"] if p["fix"]]


def test_a_recently_edited_note_is_not_renamed(vault: Path) -> None:
    readme = _write(vault, "projects/active/atlas/README.md", FRONT + "# Atlas\n")
    result = _notes(vault, later=0).fix()
    assert readme.is_file()
    assert [(w["action"], w["folder"]) for w in result["waiting"]] == [("rename_main", "atlas")]


def test_only_a_pointer_is_retired_and_a_copy_is_kept(vault: Path) -> None:
    _write(vault, "projects/active/general/general.md", "# General\n")
    pointer = _write(vault, "projects/active/general/README.md", "# General\n\nThe note is [general.md](./general.md).\n")
    link = _write(vault, "a.md", "[g](projects/active/general/README.md)\n")
    _write(vault, "projects/active/two/two.md", "# Two\n")
    second = _write(vault, "projects/active/two/README.md", "# Two\n\nReal content with [two](two.md) and [other](other.md).\n")
    result = _notes(vault).fix()
    assert not pointer.exists() and second.exists()
    assert link.read_text() == "[g](projects/active/general/general.md)\n"
    copies = list((vault / pn.BACKUP_RELATIVE / "general").rglob("README.md.bak"))
    assert len(copies) == 1 and "The note is" in copies[0].read_text()
    assert next(p for p in result["projects"] if p["folder"] == "two")["ask"] == ["two_main_notes"]


def test_folders_only_the_person_can_settle_are_reported_and_untouched(vault: Path) -> None:
    (vault / "projects/active/gone").mkdir(parents=True)
    report = _write(vault, "projects/active/pilot/weekly/report.md", "# Week\n")
    _write(vault, "projects/completed/pilot/pilot.md", FRONT)
    _write(vault, "projects/active/ended/ended.md", FRONT.replace("active", "completed"))
    result = _notes(vault).fix()
    asks = {p["folder"]: p["ask"] for p in result["projects"]}
    assert asks == {"gone": ["empty_folder"], "pilot": ["also_completed", "no_main_note"], "ended": ["marked_completed"]}
    assert result["completed_marked_active"] == ["pilot"]
    assert report.is_file() and (vault / "projects/active/gone").is_dir()
    assert result["due"] is False, "a reported question is not repeated daily"
    assert _notes(vault, days=7).check()["due"] is True


def test_content_waits_for_a_tick_and_a_removed_line_means_no(vault: Path) -> None:
    _write(vault, "projects/active/atlas/atlas.md", MESSY)
    notes = _notes(vault)
    assert notes.fix()["consent"] == "waiting"
    outline = notes.outline("atlas")
    with pytest.raises(pn.ProjectNotesError, match="not approved"):
        notes.apply("atlas", outline["revision"], {})
    assert _notes(vault).check()["due"] is False, "waiting for the person is not work"
    _tick(vault)
    assert _notes(vault).check()["due"] is True
    assert _notes(vault).fix()["next"] == "atlas"
    assert not unsure_list.read_list(vault)["items"], "the answered line leaves the list"

    declined = _notes(vault)
    declined.state["consent"] = "none"
    declined._save_state()
    declined.fix()
    line = unsure_list.read_list(vault)["items"][0]
    unsure_list.change_line(vault, "remove", line["id"])
    assert _notes(vault).fix()["consent"] == "declined"
    assert not unsure_list.read_list(vault)["items"], "a no is not asked again"
    assert _notes(vault).check()["due"] is False
    assert _notes(vault).ask()["consent"] == "waiting"


def _approved(vault: Path) -> pn.ProjectNotes:
    _notes(vault).fix()
    _tick(vault)
    notes = _notes(vault)
    notes.fix()
    return notes


def test_sorting_pages_through_a_long_note_then_stops(vault: Path) -> None:
    items = "\n".join(f"- item {n} " + "x" * 300 for n in range(100))
    main = _write(vault, "projects/active/atlas/atlas.md", FRONT + f"# Atlas\n\n## Updates\n\n{items}\n")
    notes = _approved(vault)
    seen = 0
    for _ in range(5):
        outline = notes.outline("atlas")
        blocks = [b for b in outline["blocks"] if b["id"].startswith("b")]
        assert len(blocks) <= pn.OUTLINE_BLOCKS and all(len(b["text"]) <= pn.PREVIEW_CHARS for b in blocks)
        seen += len(blocks)
        plan = {b["id"]: "log" if "item" in b["text"] and int(b["text"].split()[2]) < 95 else "keep" for b in blocks}
        result = notes.apply("atlas", outline["revision"], plan)
        if result["done"]:
            break
    assert result["done"] and seen == 101  # the items and the log link
    text = main.read_text()
    assert [name for name in pn.SECTIONS if f"## {name}\n" in text] == list(pn.SECTIONS)
    assert "item 95 " in text and "item 94 " not in text
    assert "item 0 " in (vault / "projects/active/atlas/log.md").read_text()
    assert not _notes(vault).check()["to_sort"]
    assert len(list((vault / pn.BACKUP_RELATIVE / "atlas").iterdir())) <= pn.BACKUPS_KEPT


def test_a_note_still_too_long_is_judged_again_after_a_month(vault: Path) -> None:
    _write(vault, "projects/active/atlas/atlas.md", FRONT + "# Atlas\n\n" + "y" * (pn.SOFT_LIMIT_BYTES + 1) + "\n")
    notes = _approved(vault)
    outline = notes.outline("atlas")
    assert notes.apply("atlas", outline["revision"], {b["id"]: "keep" for b in outline["blocks"]})["over_limit"]
    assert not _notes(vault, days=29).check()["to_sort"]
    assert _notes(vault, days=30).check()["to_sort"] == ["atlas"]


def test_an_edit_after_the_outline_refuses_the_sort(vault: Path) -> None:
    main = _write(vault, "projects/active/atlas/atlas.md", MESSY)
    notes = _approved(vault)
    outline = notes.outline("atlas")
    main.write_text(main.read_text() + "\nNew line.\n")
    before = main.read_text()
    with pytest.raises(pn.ProjectNotesError, match="changed since"):
        notes.apply("atlas", outline["revision"], {})
    assert main.read_text() == before


def test_a_failed_main_write_puts_the_log_back(vault: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    main = _write(vault, "projects/active/atlas/atlas.md", MESSY)
    notes = _approved(vault)
    outline = notes.outline("atlas")
    log = main.with_name("log.md")
    before = main.read_bytes(), log.read_bytes()
    real = pn.write_queue_atomically

    def failing(path: Path, text: str, **kwargs: object) -> object:
        if path.name == "atlas.md":
            raise OSError("disk full")
        return real(path, text, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(pn, "write_queue_atomically", failing)
    moved = next(b["id"] for b in outline["blocks"] if "Shipped" in b["text"] and b["id"].startswith("b"))
    with pytest.raises(OSError, match="disk full"):
        notes.apply("atlas", outline["revision"], {moved: "log"})
    assert (main.read_bytes(), log.read_bytes()) == before


def test_an_adopted_vault_is_never_touched(vault: Path) -> None:
    readme = _write(vault, "projects/active/atlas/README.md", MESSY)
    notes = _notes(vault, adopted=True)
    assert notes.check()["due"] is False and notes.fix()["fixed"] == []
    for call in (lambda: notes.ask(), lambda: notes.apply("atlas", "", {})):
        with pytest.raises(pn.ProjectNotesError):
            call()
    assert readme.read_text() == MESSY and list(vault.rglob("*.md")) == [readme]


@pytest.mark.skipif(os.name == "nt", reason="symlinks need privileges on Windows")
def test_a_linked_note_is_left_alone(vault: Path, tmp_path: Path) -> None:
    outside = _write(tmp_path, "outside.md", MESSY)
    folder = vault / "projects/active/atlas"
    folder.mkdir(parents=True)
    (folder / "atlas.md").symlink_to(outside)
    result = _notes(vault).fix()
    assert result["projects"][0]["ask"] == ["linked_file"] and outside.read_text() == MESSY


def test_the_command_uses_only_the_active_workspace(vault: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    from ciao import cli

    _write(vault, "projects/active/atlas/atlas.md", MESSY)
    notes = _approved(vault)
    monkeypatch.setattr(pn, "for_active_workspace", lambda: notes)
    parser = cli.build_parser()

    def run(*argv: str) -> int:
        args = parser.parse_args(["project-notes", *argv])
        return args.func(args)

    assert run("outline", "--project", "atlas") == 0
    outline = json.loads(capsys.readouterr().out)
    monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps({b["id"]: "keep" for b in outline["blocks"]})))
    assert run("apply", "--project", "atlas", "--revision", outline["revision"]) == 0
    assert json.loads(capsys.readouterr().out)["done"] is True
    assert run("outline") == 2
    monkeypatch.undo()
    monkeypatch.delenv("CIAO_ACTIVE_WORKSPACE", raising=False)
    assert run("check") == 2


def test_a_readme_that_alone_describes_the_project_stays_the_main_note(vault: Path) -> None:
    folder = vault / "projects/active/atlas"
    _write(vault, "projects/active/atlas/README.md", FRONT.replace("type:", "description: The atlas\ntype:") + "# Atlas\n")
    named = _write(vault, "projects/active/atlas/atlas.md", FRONT + "# Atlas\n")
    assert pn.main_note(folder) == folder / "README.md"
    result = _notes(vault).fix()
    assert next(p for p in result["projects"] if p["folder"] == "atlas")["ask"] == ["two_main_notes"]
    assert (folder / "README.md").is_file()
    named.write_text(named.read_text().replace("type:", "description: Better\ntype:"))
    assert pn.main_note(folder) == named
