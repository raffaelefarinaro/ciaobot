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
    assert asks == {"gone": ["empty_folder"], "pilot": ["also_completed"], "ended": ["marked_completed"]}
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


def test_a_heading_moves_only_the_blocks_the_outline_showed(vault: Path) -> None:
    items = "\n".join(f"- item {n}." for n in range(pn.OUTLINE_BLOCKS + 5))
    main = _write(vault, "projects/active/atlas/atlas.md", FRONT + f"# Atlas\n\n## Work\n\n- still open.\n{items}\n")
    notes = _approved(vault)
    first = notes.outline("atlas")
    ids = {b["text"]: b["id"] for b in first["blocks"]}
    notes.apply("atlas", first["revision"], {ids["## Work"]: "log", ids["- still open."]: "keep"})
    text = main.read_text()
    assert "- still open." in text and "- item 0.\n" not in text
    assert f"- item {pn.OUTLINE_BLOCKS + 4}." in text, "a block on a later page was never judged"
    second = notes.outline("atlas")
    assert "- still open." not in [b["text"] for b in second["blocks"]]
    heading = next(b["id"] for b in second["blocks"] if b["text"] == "## Work")
    assert notes.apply("atlas", second["revision"], {b["id"]: "log" for b in second["blocks"] if b["id"] == heading})
    assert "- still open." in main.read_text(), "a block kept earlier stays"
    assert "- item" not in main.read_text()


@pytest.mark.parametrize("readme", [
    "---\ndescription: The atlas\nstatus: active\n---\n\nSee [atlas](atlas.md).\n",
    "# Atlas\n\n- Owner: Rae\n- [atlas](atlas.md)\n",
    "# Atlas\n\nThe board is https://example.com, the note [atlas](atlas.md).\n",
])
def test_a_readme_with_anything_of_its_own_is_not_a_pointer(vault: Path, readme: str) -> None:
    path = _write(vault, "projects/active/atlas/README.md", readme)
    _write(vault, "projects/active/atlas/atlas.md", "# Atlas\n")
    result = _notes(vault).fix()
    assert "two_main_notes" in result["projects"][0]["ask"] and path.is_file()


def test_text_without_a_heading_does_not_land_under_another_one() -> None:
    text = "# T\n\n### Early\n\ntext\n\n## Updates\n\n- a\n\n## Status\n\n- b\n\n## Open\n\n### Sub\n\n- c\n"
    ids = _ids(text)
    main, _log = pn.sort_note(text, "", {ids["- a"]: "open", ids["- b"]: "open"}, "2026-12-23")
    assert main == "# T\n\n### Early\n\ntext\n\n## Status\n\n## Open\n\n- b\n\n### Sub\n\n- c\n\n### Updates\n\n- a\n"


@pytest.mark.parametrize("block", ["- ```sh\n  x\n  ```", "```npm i```"])
def test_a_fence_on_an_item_line_or_inline_code_does_not_swallow_the_rest(block: str) -> None:
    text = f"# T\n\n{block}\n\n## Open\n\n- must do\n"
    main, log = pn.sort_note(text, "", {_ids(text)[block.split(chr(10))[0]]: "log"}, "2026-12-23")
    assert main == "# T\n\n## Open\n\n- must do\n" and block in log


def test_a_moved_heading_keeps_a_trailing_hash() -> None:
    text = "# T\n\n## Notes on C#\n\n- a\n"
    _main, log = pn.sort_note(text, "", {_ids(text)["## Notes on C#"]: "log"}, "2026-12-23")
    assert "### Notes on C#\n" in log


def test_one_unreadable_note_does_not_stop_the_others(vault: Path) -> None:
    folder = vault / "projects/active/bad"
    folder.mkdir(parents=True)
    (folder / "bad.md").write_bytes(b"# B \xe9\n")
    _write(vault, "projects/active/good/good.md", "# Good\n")
    result = _notes(vault).fix()
    assert [f["folder"] for f in result["fixed"]] == ["good"]
    assert next(p for p in result["projects"] if p["folder"] == "bad")["ask"] == ["unreadable"]
    assert (folder / "bad.md").read_bytes() == b"# B \xe9\n"


def test_a_log_is_added_whole_or_not_at_all(vault: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    main = _write(vault, "projects/active/atlas/atlas.md", "---\ncreated: 2026-02-30\n---\n\n# Atlas\n")
    log = main.with_name("log.md")
    real = pn.write_queue_atomically

    def failing(path: Path, text: str, **kwargs: object) -> object:
        if path.name == "atlas.md":
            raise OSError("disk full")
        return real(path, text, **kwargs)  # type: ignore[arg-type]

    with monkeypatch.context() as patched:
        patched.setattr(pn, "write_queue_atomically", failing)
        assert _notes(vault).fix()["waiting"][0]["action"] == "add_log"
    assert not log.exists()
    _notes(vault).fix()
    assert "title: Atlas log" in log.read_text() and "(log.md)" in main.read_text()


def test_next_skips_a_project_whose_rename_is_waiting(vault: Path) -> None:
    _write(vault, "projects/active/atlas/atlas.md", MESSY)
    notes = _approved(vault)
    _write(vault, "projects/active/busy/README.md", FRONT + "# Busy\n\n" + "y" * pn.SOFT_LIMIT_BYTES + "\n")
    result = _notes(vault, later=0).fix()
    assert result["to_sort"][0] == "busy" and result["next"] == "atlas"
    assert notes.outline("atlas")["blocks"]


CLOSURE = "<!-- ciao:project-closure -->\n## Closure\n\n- 2026-11-01 · completed\n\n<!-- /ciao:project-closure -->"


def test_a_closure_section_stays_in_one_piece(vault: Path) -> None:
    from ciao.web.project_chats import _append_project_closure

    main = _write(vault, "projects/active/atlas/atlas.md", f"# Atlas\n\n## Open\n\n- must do\n\n## Status\n\nBeta.\n\n{CLOSURE}\n")
    notes = _approved(vault)
    outline = notes.outline("atlas")
    assert notes.apply("atlas", outline["revision"], {b["id"]: "keep" for b in outline["blocks"]})["done"]
    assert CLOSURE in main.read_text()
    _append_project_closure(main.parent, outcome="completed", note="", recorded_at="now")
    text = main.read_text()
    assert "- must do" in text and "[Project log](log.md)" in text and "2026-11-01" not in text


def test_the_engine_moving_text_does_not_date_a_note(vault: Path) -> None:
    old = 1_700_000_000
    paths = [
        _write(vault, "projects/active/a/README.md", FRONT + "# A\n\nx\n"),
        _write(vault, "projects/active/b/README.md", FRONT + "# B\n\n[a](../a/README.md)\n"),
        _write(vault, "projects/active/c/c.md", MESSY),
    ]
    for path in paths:
        os.utime(path, (old, old))
    result = _notes(vault, later=0).fix()
    assert result["waiting"] == [], "a link repointed by the first rename is not the person's edit"
    _tick(vault)
    notes = _notes(vault)
    outline = notes.outline("c")
    notes.apply("c", outline["revision"], {b["id"]: "log" for b in outline["blocks"] if "Shipped" in b["text"]})
    for name in "abc":
        assert (vault / f"projects/active/{name}/{name}.md").stat().st_mtime == old


def test_a_busy_note_does_not_stop_the_others(vault: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from ciao.file_kernel import QueueLockError

    for name in "ab":
        _write(vault, f"projects/active/{name}/{name}.md", f"# {name}\n")
    real = pn.queue_lock

    def busy(path: Path, **kwargs: float) -> object:
        if path.name == "a.md":
            raise QueueLockError("busy")
        return real(path, **kwargs)

    monkeypatch.setattr(pn, "queue_lock", busy)
    result = _notes(vault).fix()
    assert [w["folder"] for w in result["waiting"]] == ["a"]
    assert [f["folder"] for f in result["fixed"]] == ["b"]


def test_a_question_put_back_after_a_no_can_be_answered(vault: Path) -> None:
    _write(vault, "projects/active/atlas/atlas.md", MESSY)
    _notes(vault).fix()
    line = unsure_list.read_list(vault)["items"][0]
    unsure_list.change_line(vault, "remove", line["id"])
    assert _notes(vault).fix()["consent"] == "declined"
    unsure_list.restore_line(vault, line["raw"])
    _tick(vault)
    assert _notes(vault).fix()["consent"] == "approved"
    assert not unsure_list.read_list(vault)["items"]


@pytest.mark.parametrize("pointer", [False, True])
def test_a_file_written_during_a_rename_is_not_lost(vault: Path, monkeypatch: pytest.MonkeyPatch, pointer: bool) -> None:
    from ciao import project_folder_move as move

    readme = _write(vault, "projects/active/atlas/README.md", "# Atlas\n")
    named = readme.with_name("atlas.md")
    if pointer:
        named.write_text("# Atlas\n")
    written = readme if pointer else named
    real = move.scan_vault

    def scan(*args: object, **kwargs: object) -> object:
        entries = real(*args, **kwargs)  # type: ignore[arg-type]
        written.write_text("new work\n")
        return entries

    monkeypatch.setattr(move, "scan_vault", scan)
    with pytest.raises(ValueError, match="meanwhile"):
        move.move_note(vault, readme, named, workspace="personal")
    assert written.read_text() == "new work\n" and readme.is_file()


def test_the_first_copy_of_a_note_outlives_a_long_sort(vault: Path) -> None:
    items = "\n".join(f"- item {n}." for n in range(6))
    main = _write(vault, "projects/active/atlas/atlas.md", FRONT + f"# Atlas\n\n## Updates\n\n{items}\n")
    notes = _approved(vault)
    original = main.read_text()
    for number in range(5):
        outline = notes.outline("atlas")
        notes.apply("atlas", outline["revision"], {b["id"]: "log" for b in outline["blocks"] if b["text"] == f"- item {number}."})
    copies = [p.read_text() for p in (vault / pn.BACKUP_RELATIVE / "atlas").rglob("atlas.md.bak")]
    assert original in copies and len(copies) == pn.BACKUPS_KEPT


def test_a_rename_names_the_automations_that_still_use_the_old_path(vault: Path, tmp_path: Path) -> None:
    _write(vault, "projects/active/atlas/README.md", FRONT + "# Atlas\n")
    prompt = "Update memory-vault/projects/active/atlas/README.md"
    schedules = _write(tmp_path, "schedules.json", json.dumps({"schedules": [
        {"title": "Weekly atlas", "workspace": "personal", "prompt": prompt},
        {"title": "Other workspace", "workspace": "work", "prompt": prompt},
        {"title": "Unrelated", "workspace": "personal", "prompt": "Hello"},
    ]}))
    notes = _notes(vault)
    notes._schedules = schedules
    renamed = next(f for f in notes.fix()["fixed"] if f["action"] == "rename_main")
    assert renamed["automations"] == ["Weekly atlas"]


LEAD = FRONT + "# Atlas\n\nGoal.\n\n## Open\n\n- one\n"
SECOND = (
    "---\ntitle: Old atlas\ndescription: The atlas\ntags:\n- maps\n---\n\n# Atlas\n\nSee [atlas](atlas.md).\n\n"
    "## Open\n\n- one\n- two\n\n## Setup\n\n- one\n\n```sh\n# not a heading\n```\n"
)


def _pair(vault: Path, lead: str = LEAD, second: str = SECOND) -> tuple[Path, Path]:
    return (
        _write(vault, "projects/active/atlas/atlas.md", lead),
        _write(vault, "projects/active/atlas/README.md", second),
    )


def test_keep_joins_both_notes_and_repoints_links(vault: Path) -> None:
    main, readme = _pair(vault)
    link = _write(vault, "a.md", "[g](projects/active/atlas/README.md#setup)\n")
    result = _notes(vault).keep("atlas")
    assert not readme.exists()
    assert main.read_text() == (
        "---\ntitle: Atlas\ntype: project\nstatus: active\ndescription: The atlas\ntags:\n- maps\n---\n\n"
        "# Atlas\n\nGoal.\n\n## Open\n\n- one\n\n## From README.md\n\nSee [atlas](atlas.md).\n\n"
        "### Open\n\n- one\n- two\n\n### Setup\n\n- one\n\n```sh\n# not a heading\n```\n"
    )
    assert link.read_text() == "[g](projects/active/atlas/atlas.md#setup)\n"
    assert result["replaced_fields"] == {"title": "Old atlas"} and result["links_updated_in"] == 1
    copies = {p.name: p.read_text() for p in (vault / result["copies"]).rglob("*.bak")}
    assert copies == {"atlas.md.bak": LEAD, "README.md.bak": SECOND}
    assert not [p for p in _notes(vault).check()["projects"] if p["ask"]]
    with pytest.raises(pn.ProjectNotesError, match="does not have two"):
        _notes(vault).keep("atlas")


def test_keep_can_put_the_readme_first(vault: Path) -> None:
    main, readme = _pair(vault)
    second = SECOND.replace("Old atlas", "Atlas")
    readme.write_text(second)
    _notes(vault).keep("atlas", "README.md")
    text = main.read_text()
    assert not readme.exists() and pn._split_front(second)[1].rstrip() in text
    assert text.endswith("## From atlas.md\n\nGoal.\n\n### Open\n\n- one\n")
    with pytest.raises(pn.ProjectNotesError):
        _pair(vault)
        _notes(vault).keep("atlas", "../other.md")


@pytest.mark.parametrize(("lead", "second", "reason"), [
    (LEAD, "---\nstatus: paused\n---\n\n# Atlas\n\ntext\n", "disagree on status"),
    (LEAD, "---\na: [\n---\n\ntext\n", "cannot be read"),
    (LEAD, "---\n\"two words\": x\n---\n\ntext\n", "front matter"),
    (LEAD + "\n```\nopen\n", SECOND, "open code block"),
    (LEAD + "\n[b][1]\n\n[1]: https://a.test\n", "[bank][1]\n\n[1]: https://b.test\n", "define \\[1\\]"),
])
def test_keep_refuses_what_it_would_lose(vault: Path, lead: str, second: str, reason: str) -> None:
    main, readme = _pair(vault, lead, second)
    with pytest.raises(pn.ProjectNotesError, match=reason):
        _notes(vault).keep("atlas")
    assert (main.read_text(), readme.read_text()) == (lead, second)


@pytest.mark.parametrize("when", ["links", "unlink", "edited"])
def test_a_failed_keep_leaves_files_and_links_as_they_were(
    vault: Path, monkeypatch: pytest.MonkeyPatch, when: str,
) -> None:
    from ciao import project_folder_move as move

    main, readme = _pair(vault, LEAD + "\n[old](README.md)\n")
    link = _write(vault, "a.md", "[g](projects/active/atlas/README.md)\n")
    os.utime(main, (1_700_000_000, 1_700_000_000))
    before = {p: p.read_bytes() for p in (main, link)}
    if when == "links":
        def refuse(_pairs: object) -> None:
            raise OSError("disk full")
        monkeypatch.setattr(move, "_write_texts", refuse)
    elif when == "unlink":
        real_unlink = Path.unlink

        def unlink(path: Path, missing_ok: bool = False) -> None:
            if path.name == "README.md":
                raise OSError("denied")
            real_unlink(path, missing_ok=missing_ok)
        monkeypatch.setattr(Path, "unlink", unlink)
    else:
        real_write = pn.write_queue_atomically

        def write(path: Path, text: str, **kwargs: object) -> object:
            result = real_write(path, text, **kwargs)  # type: ignore[arg-type]
            if path.name == "atlas.md":
                readme.write_text(SECOND + "\nnew work\n")
            return result
        monkeypatch.setattr(pn, "write_queue_atomically", write)
    with pytest.raises(ValueError):
        _notes(vault).keep("atlas")
    assert {p: p.read_bytes() for p in before} == before
    assert readme.read_text() == SECOND + ("\nnew work\n" if when == "edited" else "")
    assert main.stat().st_mtime == 1_700_000_000


@pytest.mark.parametrize("lead_is_readme", [False, True])
@pytest.mark.parametrize("title", ["Atlas", "Another title"])
def test_joining_again_after_a_crash_repeats_nothing(lead_is_readme: bool, title: str) -> None:
    lead, second, name = (SECOND, LEAD, "atlas.md") if lead_is_readme else (LEAD, SECOND, "README.md")
    second = second.replace("# Atlas\n", f"# {title}\n", 1)
    joined, _ = pn.join_notes(lead, second, name)
    again, _ = pn.join_notes(lead, joined, name) if lead_is_readme else pn.join_notes(joined, second, name)
    assert pn._split_front(again)[1] == pn._split_front(joined)[1]


@pytest.mark.parametrize(("lead", "second", "kept"), [
    ("## Open\n\nDone:\n\n- Bob\n", "## Open\n\nTo do:\n\n- Bob\n- Pay\n", "### Open\n\nTo do:\n\n- Bob\n- Pay\n"),
    ("# Home\n\n- 500\n", "# Office\n\n- 500\n- Desk\n", "### Office\n\n- 500\n- Desk\n"),
    ("# Atlas\n\nGoal.\n", "# Atlas overview\n\nGoal.\n", "### Atlas overview\n\nGoal.\n"),
    ("# Atlas\n\nGoal.\n", "# Atlas\n\nGoal.\n\n## Later\n", "## From README.md\n\n### Later\n"),
])
def test_a_shared_line_keeps_its_context(lead: str, second: str, kept: str) -> None:
    joined, _ = pn.join_notes(lead, second, "README.md")
    assert joined.startswith(lead) and joined.endswith(kept)


def test_only_what_the_first_note_lacks_is_added() -> None:
    lead = "# T\n\nGoal.\n\n## Open\n\n- one\n"
    assert pn.join_notes(lead, lead, "README.md") == (lead, {})
    joined, _ = pn.join_notes(lead, "# T\n\n## Open\n\n- one\n\n## Info\n\nx\n", "README.md")
    assert joined == lead + "\n## From README.md\n\n### Info\n\nx\n"


def test_front_matter_survives_marks_comments_and_a_missing_newline() -> None:
    joined, _ = pn.join_notes("\ufeff---\na: 1\n---\n\nx\n", "---\n# ask Bob\nb: 2\na: 1 # for now\n---", "README.md")
    assert joined == "---\na: 1\nb: 2\n# ask Bob\n# a: 1 # for now\n---\n\nx\n"
    assert pn.join_notes("x\n", "---\nb: 2\n---", "README.md")[0] == "---\nb: 2\n---\nx\n"


def test_text_that_only_looks_like_a_link_definition_is_no_clash() -> None:
    lead, second = "[Anna]: will book.\n\n```\n[a]: /x\n```\n", "[Anna]: will pay.\n\n```\n[a]: /y\n```\n"
    assert pn.join_notes(lead, second, "README.md")[0] == f"{lead}\n## From README.md\n\n{second}"


def test_answers_from_care_and_a_chat_do_not_undo_each_other(vault: Path) -> None:
    _pair(vault)
    _write(vault, "projects/active/three/three.md", "# Three\n")
    _write(vault, "projects/active/three/README.md", "# Three\n\nOther.\n")
    care, chat, second_chat = _notes(vault), _notes(vault), _notes(vault)
    chat.keep_both("atlas")
    second_chat.keep_both("three")
    care.fix()
    assert "atlas" in _notes(vault).state["both"]
    _notes(vault).fix()
    _tick(vault)
    chat = _notes(vault)
    _write(vault, "projects/active/two/two.md", "# Two\n")
    _write(vault, "projects/active/two/README.md", "# Two\n\nOther.\n")
    _notes(vault).fix()
    chat.keep_both("two")
    assert _notes(vault).check()["consent"] == "approved"


def test_the_newest_copy_is_never_the_one_pruned(vault: Path) -> None:
    main, readme = _pair(vault)
    log = _write(vault, "projects/active/atlas/log.md", "# Log\n")
    notes = _notes(vault)
    for paths in ((readme,), (main, readme), (main, log)):
        notes._backup(main.parent, *paths)
    readme.write_text(SECOND + "\nReturned.\n")
    result = notes.keep("atlas")
    assert any("Returned." in p.read_text() for p in (vault / result["copies"]).rglob("README.md.bak"))


def test_links_follow_a_readme_spelled_in_lower_case(vault: Path) -> None:
    main, readme = _pair(vault)
    readme.rename(readme.with_name("readme.md"))
    if not readme.is_file():
        pytest.skip("this disk tells the two names apart")
    link = _write(vault, "a.md", "[g](projects/active/atlas/readme.md)\n")
    _notes(vault).keep("atlas")
    assert not readme.is_file() and link.read_text() == "[g](projects/active/atlas/atlas.md)\n"


def test_a_joined_note_keeps_its_line_endings_and_heading_scope() -> None:
    second = "# T\n\n## A\n\nfirst\n\n### B\n\ninner\n\n# U\n\nlast\n"
    joined, _ = pn.join_notes("# T\r\n\r\nx\r\n", second, "README.md")
    assert joined.replace("\r\n", "\n") == (
        "# T\n\nx\n\n## From README.md\n\n### A\n\nfirst\n\n#### B\n\ninner\n\n### U\n\nlast\n"
    )
    assert "\n" not in joined.replace("\r\n", "")
    joined, _ = pn.join_notes("# T\n\nx\n", "## A\n\nfirst\n\n# T\n\nlast\n", "README.md")
    assert joined.endswith("### A\n\nfirst\n\n### T\n\nlast\n")


def test_keeping_both_stops_the_question_until_the_second_note_changes(vault: Path) -> None:
    second = SECOND.replace("description: The atlas\n", "")
    main, readme = _pair(vault, second=second)
    _notes(vault).fix()
    assert _notes(vault).keep_both("atlas") == {"folder": "atlas", "main": "atlas.md", "kept_both": True}

    def asks() -> list[str]:
        projects = _notes(vault, days=30).check()["projects"]
        return next((p["ask"] for p in projects if p["folder"] == "atlas"), [])

    assert asks() == []
    main.write_text(main.read_text() + "\nAn ordinary edit.\n")
    assert asks() == []
    _notes(vault).fix()
    assert readme.read_text() == second
    readme.write_text(second + "\nMore.\n")
    assert asks() == ["two_main_notes"]


def test_one_file_under_both_names_is_not_two_notes(vault: Path) -> None:
    path = _write(vault, "projects/active/readme/readme.md", "# Readme\n")
    if not path.with_name("README.md").is_file():
        os.link(path, path.with_name("README.md"))
    assert not [p for p in _notes(vault).check()["projects"] if p["ask"]]
    with pytest.raises(pn.ProjectNotesError):
        _notes(vault).keep("readme")


def test_the_answer_about_two_notes_has_a_command(
    vault: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
) -> None:
    from ciao import cli

    _main, readme = _pair(vault)
    monkeypatch.setattr(pn, "for_active_workspace", lambda: _notes(vault))
    parser = cli.build_parser()
    for argv, code in ((["keep"], 2), (["keep-both", "--project", "atlas"], 0), (["keep", "--project", "gone"], 2)):
        args = parser.parse_args(["project-notes", *argv])
        assert args.func(args) == code
    # The person changed their mind about keeping both.
    args = parser.parse_args(["project-notes", "keep", "--project", "atlas", "--main", "README.md"])
    assert args.func(args) == 0 and not readme.exists()
    adopted = _notes(vault, adopted=True)
    for call in (adopted.keep, adopted.keep_both):
        with pytest.raises(pn.ProjectNotesError, match="your own folder"):
            call("atlas")
