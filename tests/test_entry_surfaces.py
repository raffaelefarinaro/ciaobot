"""Tests for the entry-level surfaces: review, history, map and the writers.

The detector itself is covered in ``test_entry_staleness.py``; what is pinned
here is that each surface *reads it* rather than re-deriving it, that a mixed
note looks mixed everywhere, that an entry-level candidate links its pending
`note_edit` proposal rather than duplicating the decision, and that an ordinary
save cannot leave a `[verified:]` stamp on text it changed.
"""

from __future__ import annotations

import datetime
from pathlib import Path

TODAY = datetime.date(2026, 9, 30)


def _person_note(*, related: str = "", updated: str = "2026-09-29") -> str:
    """A note whose second fact is from 2019, whatever its own date says.

    The shape the whole level exists for: re-stamping the file last week cleared
    the whole-note flag and silently re-certified everything in it. ``related``
    adds a resolved frontmatter ref, which is how a fixture gets rid of the
    `unlinked` signal so a test can look at one finding at a time. ``updated``
    moves the note's *own* date, which is the other axis: a test that wants the
    row queued on the whole-note signal rather than the entry one sets an old
    date, and a test that wants the row queued *only* because of an overdue fact
    leaves it current. The paragraph between the heading and the bullets is the
    same-section prose a fact's context is allowed to show.
    """
    link = f"related: [{related}]\n" if related else ""
    # Composed rather than interpolated into a dedented template: `dedent`
    # measures its common prefix across every line, and one interpolated line
    # with no indentation pins that prefix at "" — so the whole note would keep
    # the template's own eight spaces, have no frontmatter at all, and make every
    # assertion below pass for the wrong reason.
    return (
        "---\n"
        "type: person\n"
        f"updated: {updated}\n"
        "tags: [person]\n"
        "aliases: [Ali]\n"
        f"{link}"
        "---\n"
        "# Alice\n"
        "\n"
        "Tenancy notes from the letting agency.\n"
        "\n"
        "- Lives in Porto and works remotely for a design studio "
        "[verified: 2026-09-28]\n"
        "- Landlord is Mr Silva, who handles the building repairs "
        "[verified: 2019-05-01]\n"
    )


# --- the memory map --------------------------------------------------------


def test_the_map_node_reports_coverage_and_never_raises_the_stale_flag(
    tmp_path: Path,
) -> None:
    """The map cannot stop at the whole-note flag, and does not start at it either.

    `stale` is the file-level verdict and the care worklist is where an
    overdue bullet becomes a plan, so the map reports coverage *beside* the flag
    rather than raising it — otherwise the map and the plan would be answering
    two different questions about the same note.
    """
    from ciao.memory_audit import note_entry_coverage

    text = _person_note()
    coverage, selected, _doc = note_entry_coverage(
        text,
        note_type="person",
        updated="2026-09-29",
        mtime=0.0,
        note_path="People/Alice.md",
        rendered="memory-vault/People/Alice.md",
        today=TODAY,
    )
    # The file is one day old against the 30-day horizon: not stale *as a file*.
    assert coverage.age_days == 1
    # And the fact beside it is seven years old: selected, and not clean.
    assert [v.reason_code for v in selected] == ["aged"]
    assert coverage.fully_verified is False
    assert coverage.stale == 1
    assert coverage.coverage_ratio > 0.5


# --- the writers -----------------------------------------------------------


def test_the_authoring_guidance_names_the_entry_contract() -> None:
    """The stock prompts, pinned on the words the detector depends on.

    A prompt is prose and prose rots, so the two things a writer must not get
    wrong — a bullet is the unit, and a stamp is a claim about actual
    verification — are asserted rather than left to be re-read.
    """
    from importlib import resources

    skill = (
        resources.files("ciao.stock")
        .joinpath("skills/ciao-capabilities/references/memory-operations/guide.md")
        .read_text(encoding="utf-8")
    )
    # One copy of the rules (#1462): the skill carries them, and the care run's
    # pass-3 reference points at that section instead of restating. The retired
    # /remember command used to be the second copy this test pinned.
    assert "one fact per bullet" in skill.lower()
    assert "after actually going and checking" in skill
    assert "updated:" in skill
    assert "Writing entity notes" in skill
    assert "uncovered" in skill


def test_the_core_prompt_resolves_the_durable_memory_guide() -> None:
    from importlib import resources
    from pathlib import Path

    from ciao.core_prompt import _system_instructions

    guide = Path(str(resources.files("ciao.stock").joinpath(
        "skills/ciao-capabilities/references/memory-operations/guide.md"
    ))).resolve()
    actual_prompt = _system_instructions()
    assert str(guide) in actual_prompt
    assert "relative to the installed `ciao-capabilities`" not in actual_prompt
