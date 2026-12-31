"""Tests for `ciao.vault_index`.

Covers the body-link graph extension: a relative markdown link in a note body
should produce the same kind of edge as frontmatter `related:`, with dedup,
anchor handling, and code-block escaping. Markdown links were previously
*validated* by the linter but produced no edge at all — every case here is a
capability that only wikilinks had.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from ciao import vault_index as vi


def test_review_filters_before_ranking_and_counts_each_note_once():
    entries = [
        vi.Entry(Path(f"memory-vault/work/Workspace/{i}.md"), "Private", "note",
                 tags=[f"noise-{j}" for j in range(20)])
        for i in range(20)
    ]
    for i in range(5):
        entries.append(vi.Entry(Path(f"Projects/brief-{i}.md"), "Ignored", "note" if i < 4 else "project",
                                tags=["brief", "BRIEF", "synonym", "unsafe\ntext"]))
    assert vi.category_review(entries) == [{
        "term": "brief", "count": 5, "types": [("note", 4), ("project", 1)],
        "examples": ["Projects/brief-0.md", "Projects/brief-4.md", "Projects/brief-1.md"],
    }]


def test_review_keeps_workspaces_separate_and_caps_results():
    entries = [vi.Entry(Path(f"{i}.md"), "", "note", tags=["brief"], workspace=str(i % 2))
               for i in range(8)]
    assert vi.category_review(entries) == []
    groups = [vi.Entry(Path(f"Series{i}/{j}.md"), "", "journal")
              for i in range(15) for j in range(6)]
    assert len(vi.category_review(groups)) == 12
    assert vi.category_review(groups) == vi.category_review(reversed(groups))
    mixed = [vi.Entry(Path(f"Batch{i}/{j}.md"), "", "note" if j % 2 else "project")
             for i in range(15) for j in range(6)]
    rows = vi.category_review(mixed + groups)
    assert len(rows) == 12
    assert sum(row["term"].startswith("series") for row in rows) == 3


def test_review_uses_refresh_rows_and_preserves_normal_write(tmp_path, capsys):
    from ciao.cli import build_parser

    for i in range(5):
        _write(tmp_path / "Projects" / f"guide-{i}.md", "---\ntype: note\n---\n# Example\n")
    args = ["--vault-root", str(tmp_path), "--write"]
    assert vi.main(args) == 0
    assert capsys.readouterr().out == ""
    parsed = build_parser().parse_args(["vault-index", *args, "--format", "category-review"])
    assert parsed.func(parsed) == 0
    output = capsys.readouterr()
    assert "wrote" in output.err
    row, = json.loads(output.out)
    assert row["term"] == "guide" and row["count"] == 5
    assert row["examples"][0] == "Projects/guide-0.md"
    assert vi.main([*args, "--format", "category-review", "--workspace", "unrelated"]) == 0
    assert json.loads(capsys.readouterr().out) == []


def _write(path: Path, body: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")


# ---- _extract_body_links ---------------------------------------------------


def test_extract_body_links_basic():
    text = "# Title\n\nSee [Mo](./People/Mo.md) and [Foo](./Projects/Foo.md).\n"
    assert vi._extract_body_links(text) == ["People/Mo", "Projects/Foo"]


def test_extract_body_links_resolve_against_the_containing_note():
    """A markdown destination is relative to the note holding it, not the vault
    root. Resolving from the vault root put every edge in the wrong folder."""
    text = "See [Mo](./Mo.md) and [Foo](../Projects/Foo.md).\n"
    assert vi._extract_body_links(text, "personal/People/Alba.md") == [
        "personal/People/Mo",
        "personal/Projects/Foo",
    ]


def test_extract_body_links_drops_targets_outside_the_vault():
    """A `../` chain that climbs past the vault root is not a vault edge, and
    must not resolve to some same-named note by accident."""
    assert vi._extract_body_links("[out](../../secrets.md)", "People/Alba.md") == []


def test_extract_body_links_skips_frontmatter():
    text = (
        "---\n"
        "related:\n"
        "  - People/X\n"
        "---\n"
        "# Title\n\nBody mentions [Mo](./People/Mo.md).\n"
    )
    # Only the body link should come out (frontmatter is stripped first).
    assert vi._extract_body_links(text) == ["People/Mo"]


def test_extract_body_links_drops_anchor_and_keeps_label_out_of_the_ref():
    text = (
        "# T\n"
        "Refs: [Mo Salah](./People/Mo.md), [Foo](./Projects/Foo.md#Decisions), "
        "[Bar Section](<./Projects/Bar Notes.md#Section>).\n"
    )
    assert vi._extract_body_links(text) == [
        "People/Mo",
        "Projects/Foo",
        "Projects/Bar Notes",
    ]


def test_extract_body_links_skips_non_note_destinations():
    """Only in-vault markdown targets are edges. An external URL, an image, a
    pure in-page anchor, and a leftover wikilink are all body text."""
    text = (
        "# T\n"
        "[site](https://example.com/a.md) ![shot](./images/shot.png) "
        "[top](#Heading) [old](./People/Mo.md) [[People/Mo]]\n"
    )
    assert vi._extract_body_links(text) == ["People/Mo"]


def test_extract_body_links_ignores_escaped_brackets():
    """`\\[label](x.md)` documents the syntax; it is not a link."""
    text = r"# T" "\n" r"Write \[label](./People/Nope.md) like this, but [Mo](./People/Mo.md) is real."
    assert vi._extract_body_links(text) == ["People/Mo"]


def test_extract_body_links_ignores_fenced_code():
    text = (
        "# T\n"
        "Real link: [Mo](./People/Mo.md).\n"
        "```\n"
        "Example: [x](./Should/NotCount.md)\n"
        "```\n"
        "Trailing: [Foo](./Projects/Foo.md).\n"
    )
    assert vi._extract_body_links(text) == ["People/Mo", "Projects/Foo"]


def test_extract_body_links_ignores_inline_code():
    text = "# T\nUse `[x](./Inline/Example.md)` like this, but [Mo](./People/Mo.md) is real.\n"
    assert vi._extract_body_links(text) == ["People/Mo"]


# ---- scan_vault integration -------------------------------------------------


def _scan(tmp_path: Path):
    """Run scan_vault against a synthetic vault rooted at tmp_path."""
    return vi.scan_vault(vault_root=tmp_path)


def test_scan_vault_picks_up_body_markdown_links_as_edges(tmp_path: Path):
    """A relative markdown link must produce a Memory Map edge.

    Before the swap only `[[wikilinks]]` did: a markdown link was validated by
    the linter and then ignored by the graph, so a note authored in plain
    markdown looked unconnected.
    """
    _write(
        tmp_path / "People" / "Mo.md",
        "---\nname: Mo\ntype: person\n---\n# Mo\n",
    )
    _write(
        tmp_path / "Projects" / "Foo.md",
        "---\nname: Foo\ntype: project\n---\n# Foo\n\n"
        "Worked with [Mo](../People/Mo.md) on this.\n",
    )

    entries = _scan(tmp_path)
    by_path = {e.path_key: e for e in entries}

    foo = by_path["memory-vault/Projects/Foo.md"]
    mo_path = "memory-vault/People/Mo.md"
    assert mo_path in foo.related, f"expected body link edge, got {foo.related}"


def test_scan_vault_captures_frontmatter_description(tmp_path: Path):
    _write(
        tmp_path / "Projects" / "Bar.md",
        "---\nname: Bar\ntype: project\ndescription: A short blurb.\n---\n# Bar\n",
    )
    _write(
        tmp_path / "Projects" / "Baz.md",
        "---\nname: Baz\ntype: project\n---\n# Baz\n",
    )

    entries = _scan(tmp_path)
    by_path = {e.path_key: e for e in entries}

    assert by_path["memory-vault/Projects/Bar.md"].description == "A short blurb."
    assert by_path["memory-vault/Projects/Baz.md"].description == ""


def test_scan_vault_assigns_workspace_from_first_path_segment(tmp_path: Path):
    _write(
        tmp_path / "client" / "projects" / "active" / "Apollo.md",
        "---\ntitle: Apollo\ntype: project\n---\n# Apollo\n",
    )
    _write(
        tmp_path / "shared" / "People" / "Alba.md",
        "---\ntitle: Alba\ntype: person\n---\n# Alba\n",
    )

    entries = _scan(tmp_path)
    by_path = {e.path_key: e for e in entries}
    assert by_path["memory-vault/client/projects/active/Apollo.md"].workspace == "client"
    assert by_path["memory-vault/shared/People/Alba.md"].workspace == "shared"

    rendered = vi.format_md(entries)
    assert "## Client" in rendered
    assert "## Shared" in rendered


def test_scan_vault_dedupes_frontmatter_and_body_edges(tmp_path: Path):
    _write(
        tmp_path / "People" / "Mo.md",
        "---\nname: Mo\ntype: person\n---\n# Mo\n",
    )
    _write(
        tmp_path / "Projects" / "Foo.md",
        "---\n"
        "name: Foo\n"
        "type: project\n"
        "related:\n"
        "  - People/Mo\n"
        "---\n"
        "# Foo\n\n"
        "Also see [Mo](../People/Mo.md) (same target, different source).\n",
    )

    entries = _scan(tmp_path)
    foo = next(e for e in entries if e.path.name == "Foo.md")
    mo_path = "memory-vault/People/Mo.md"
    assert foo.related.count(mo_path) == 1, f"expected dedup, got {foo.related}"


def test_scan_vault_falls_back_to_a_unique_stem(tmp_path: Path):
    """A sibling-relative link that misses still resolves by unique stem.

    `[Mo](./Mo.md)` inside `Projects/` names `Projects/Mo`, which does not
    exist. Rather than drop the edge, `resolve_related` falls back to the last
    segment when exactly one note in the vault carries that stem — the same
    best-effort rescue a bare `[[Mo]]` used to get.
    """
    _write(
        tmp_path / "People" / "Mo.md",
        "---\nname: Mo\ntype: person\n---\n# Mo\n",
    )
    _write(
        tmp_path / "Projects" / "Foo.md",
        "---\nname: Foo\ntype: project\n---\n# Foo\n\nMet [Mo](./Mo.md) yesterday.\n",
    )

    entries = _scan(tmp_path)
    foo = next(e for e in entries if e.path.name == "Foo.md")
    assert "memory-vault/People/Mo.md" in foo.related


def test_scan_vault_skips_self_link(tmp_path: Path):
    _write(
        tmp_path / "Projects" / "Foo.md",
        "---\nname: Foo\ntype: project\n---\n# Foo\n\n"
        "Self reference: [Foo](./Foo.md) should not loop.\n",
    )
    entries = _scan(tmp_path)
    foo = next(e for e in entries if e.path.name == "Foo.md")
    assert "memory-vault/Projects/Foo.md" not in foo.related


def test_scan_vault_unresolved_link_dropped_silently(tmp_path: Path):
    _write(
        tmp_path / "Projects" / "Foo.md",
        "---\nname: Foo\ntype: project\n---\n# Foo\n\n"
        "Mentions [Nobody](../People/DoesNotExist.md) which has no page.\n",
    )
    entries = _scan(tmp_path)
    foo = next(e for e in entries if e.path.name == "Foo.md")
    assert foo.related == []  # unresolved refs are skipped, not emitted


def test_scan_vault_leftover_wikilink_is_not_an_edge(tmp_path: Path):
    """A pre-migration `[[wikilink]]` must not crash the scan, and must not be
    an edge either: markdown links are the only dialect, so an unconverted
    wikilink is body text until the link migration rewrites it."""
    _write(
        tmp_path / "People" / "Mo.md",
        "---\nname: Mo\ntype: person\n---\n# Mo\n",
    )
    _write(
        tmp_path / "Projects" / "Foo.md",
        "---\nname: Foo\ntype: project\n---\n# Foo\n\nOld style [[People/Mo]].\n",
    )
    foo = next(e for e in _scan(tmp_path) if e.path.name == "Foo.md")
    assert foo.related == []


def test_scan_vault_neighbors_walk_uses_body_edges(tmp_path: Path):
    """End-to-end: a body markdown link should make the target reachable via
    neighbors()."""
    _write(
        tmp_path / "People" / "Mo.md",
        "---\nname: Mo\ntype: person\n---\n# Mo\n",
    )
    _write(
        tmp_path / "Projects" / "Foo.md",
        "---\nname: Foo\ntype: project\n---\n# Foo\n\nWith [Mo](../People/Mo.md).\n",
    )

    entries = _scan(tmp_path)
    hops = vi.neighbors(entries, "memory-vault/Projects/Foo.md", depth=1)
    paths = [e.path_key for _, e in hops]
    assert "memory-vault/People/Mo.md" in paths


def test_task_records_are_not_graph_nodes(tmp_path: Path):
    """`Workspace/Tasks/<id>.md` is bookkeeping, not a Memory Map node (#1002).

    One Markdown file per task board record, and folder type inference would
    type every one of them `workspace` and hang a permanent node off a hex id
    the operator never sees. A task is work in progress, not a memory.

    The decoy pins the other half of the rule: `Tasks` is matched as the
    `Workspace/Tasks` directory pair, never as a bare folder name, so a user's
    own `Tasks` folder stays an ordinary part of their graph.
    """
    record = (
        "---\n"
        "schema: 1\n"
        "id: 9f2c4a1b7e3d4f6a8b5c2d1e0f3a4b6c\n"
        "title: Draft the migration runbook\n"
        "status: in_progress\n"
        "project_id: null\n"
        "due: null\n"
        "assignee: agent\n"
        "review_state: none\n"
        'created_at: "2026-10-03T12:00:00+00:00"\n'
        'updated_at: "2026-10-03T12:00:00+00:00"\n'
        "chat_id: null\n"
        "attempt_id: null\n"
        "---\n"
        "# Draft the migration runbook\n\n"
        "Rollback rehearsal for the venue changeover.\n"
    )
    _write(
        tmp_path / "Workspace" / "Tasks" / "9f2c4a1b7e3d4f6a8b5c2d1e0f3a4b6c.md",
        record,
    )
    _write(
        tmp_path / "Other" / "Tasks" / "Venue-Changeover.md",
        "---\nname: Venue changeover\ntype: note\n---\n# Venue changeover\n",
    )

    entries = _scan(tmp_path)
    paths = [e.path_key for e in entries]

    assert not any("9f2c4a1b" in p for p in paths), paths
    assert "memory-vault/Other/Tasks/Venue-Changeover.md" in paths


def test_is_reserved_bookkeeping_covers_the_task_record_directory():
    """The predicate both consumers share, pinned directly.

    `fts_search._is_reserved_key`, `scan_vault`'s `is_excluded`, the lint
    all read this one function, so this is where the shape of
    the task rule lives. `Other/Tasks/` is the case that would otherwise be
    lost: the plan is the parent directory pair, not the name.
    """
    record = Path("Workspace/Tasks/9f2c4a1b7e3d4f6a8b5c2d1e0f3a4b6c.md")
    assert vi.is_reserved_bookkeeping(record)
    assert vi.is_excluded(record)
    # Casefolded, because a case-insensitive filesystem will happily hand back
    # either spelling of the directory the store created.
    assert vi.is_reserved_bookkeeping(Path("workspace/tasks/abc.md"))
    # Only the board's own directory, only directly under it.
    assert not vi.is_reserved_bookkeeping(Path("Other/Tasks/abc.md"))
    assert not vi.is_reserved_bookkeeping(Path("Tasks/abc.md"))
    assert not vi.is_reserved_bookkeeping(Path("Workspace/Tasks/sub/abc.md"))
    # The pair is only the board's at the depths the store writes it: three
    # parts under the vault root, or four behind the legacy `memory-vault/`
    # prefix. Without that cap the rule hid a user's own note in a folder they
    # named `workspace` — the same hole the reserved-name branch closes with
    # `len(parts) in {2, 3}`.
    assert not vi.is_reserved_bookkeeping(Path("projects/acme/workspace/tasks/todo.md"))
    assert not vi.is_reserved_bookkeeping(Path("a/b/c/Workspace/Tasks/x.md"))
    assert not vi.is_excluded(Path("projects/acme/workspace/tasks/todo.md"))
    assert vi.is_reserved_bookkeeping(Path("memory-vault/Workspace/Tasks/abc.md"))
    # The reserved-name branch is unchanged: `Workspace/` notes the app does not
    # write, and a user's own `workspace` folder, are untouched.
    assert vi.is_reserved_bookkeeping(Path("Workspace/Update-Tasks.json"))
    assert not vi.is_reserved_bookkeeping(Path("projects/acme/workspace/x.md"))


# ---- strip_references (delete-note backlink cleanup) ------------------------


def test_strip_body_links_label_becomes_plain_text():
    """Deleting a note must strip the markdown links pointing at it.

    Only wikilinks were stripped before, so deleting a note left every markdown
    link to it as a live-looking link to a file that no longer exists.
    """
    body = "Worked with [Mo](./People/Mo.md) on this.\n"
    entries = [
        vi.Entry(path=Path("memory-vault/People/Mo.md"), title="Mo", type="person"),
    ]
    idx = vi.build_filename_index(entries)
    new_body, changed = vi._strip_body_links(body, idx, "memory-vault/People/Mo.md")
    assert changed is True
    assert new_body == "Worked with Mo on this.\n"


def test_strip_body_links_keeps_a_multiword_label_as_display_text():
    body = "See [Mo B.](./People/Mo.md) for details.\n"
    entries = [vi.Entry(path=Path("memory-vault/People/Mo.md"), title="Mo", type="person")]
    idx = vi.build_filename_index(entries)
    new_body, changed = vi._strip_body_links(body, idx, "memory-vault/People/Mo.md")
    assert changed is True
    assert new_body == "See Mo B. for details.\n"


def test_strip_body_links_resolves_against_the_containing_note():
    """The same destination means different targets from different folders.

    `./Mo.md` inside `People/` is the deleted note; inside `Projects/` it is
    not. Stripping without the source path would erase the wrong link.
    """
    body = "Sibling [Mo](./Mo.md) and cousin [Mo](../Projects/Mo.md).\n"
    entries = [
        vi.Entry(path=Path("memory-vault/People/Mo.md"), title="Mo", type="person"),
        vi.Entry(path=Path("memory-vault/Projects/Mo.md"), title="Mo", type="project"),
    ]
    idx = vi.build_filename_index(entries)
    new_body, changed = vi._strip_body_links(
        body, idx, "memory-vault/People/Mo.md", "People/Alba.md"
    )
    assert changed is True
    assert new_body == "Sibling Mo and cousin [Mo](../Projects/Mo.md).\n"


def test_strip_body_links_leaves_unrelated_links_alone():
    body = "See [Mo](./People/Mo.md) and [Foo](./Projects/Foo.md).\n"
    entries = [
        vi.Entry(path=Path("memory-vault/People/Mo.md"), title="Mo", type="person"),
        vi.Entry(path=Path("memory-vault/Projects/Foo.md"), title="Foo", type="project"),
    ]
    idx = vi.build_filename_index(entries)
    new_body, changed = vi._strip_body_links(body, idx, "memory-vault/People/Mo.md")
    assert changed is True
    assert new_body == "See Mo and [Foo](./Projects/Foo.md).\n"


def test_strip_body_links_ignores_fenced_code():
    body = "Real: [Mo](./People/Mo.md).\n```\nExample: [Mo](./People/Mo.md)\n```\n"
    entries = [vi.Entry(path=Path("memory-vault/People/Mo.md"), title="Mo", type="person")]
    idx = vi.build_filename_index(entries)
    new_body, changed = vi._strip_body_links(body, idx, "memory-vault/People/Mo.md")
    assert changed is True
    assert new_body == "Real: Mo.\n```\nExample: [Mo](./People/Mo.md)\n```\n"


def test_strip_frontmatter_related_removes_single_matching_item_keeps_others():
    fm = "name: Foo\ntype: project\nrelated:\n  - People/Mo\n  - Projects/Bar\n"
    entries = [
        vi.Entry(path=Path("memory-vault/People/Mo.md"), title="Mo", type="person"),
        vi.Entry(path=Path("memory-vault/Projects/Bar.md"), title="Bar", type="project"),
    ]
    idx = vi.build_filename_index(entries)
    new_fm, changed = vi._strip_frontmatter_related(fm, idx, "memory-vault/People/Mo.md")
    assert changed is True
    assert "People/Mo" not in new_fm
    assert "Projects/Bar" in new_fm
    assert "related:" in new_fm


def test_strip_frontmatter_related_drops_key_when_last_item_removed():
    fm = "name: Foo\ntype: project\nrelated:\n  - People/Mo\n"
    entries = [vi.Entry(path=Path("memory-vault/People/Mo.md"), title="Mo", type="person")]
    idx = vi.build_filename_index(entries)
    new_fm, changed = vi._strip_frontmatter_related(fm, idx, "memory-vault/People/Mo.md")
    assert changed is True
    assert "related:" not in new_fm
    assert "name: Foo" in new_fm and "type: project" in new_fm


def test_strip_frontmatter_related_inline_flow_list():
    fm = "name: Foo\nrelated: [People/Mo, Projects/Bar]\n"
    entries = [
        vi.Entry(path=Path("memory-vault/People/Mo.md"), title="Mo", type="person"),
        vi.Entry(path=Path("memory-vault/Projects/Bar.md"), title="Bar", type="project"),
    ]
    idx = vi.build_filename_index(entries)
    new_fm, changed = vi._strip_frontmatter_related(fm, idx, "memory-vault/People/Mo.md")
    assert changed is True
    assert "related: [Projects/Bar]" in new_fm


def test_strip_frontmatter_related_single_scalar_drops_key():
    fm = "name: Foo\nrelated: People/Mo\n"
    entries = [vi.Entry(path=Path("memory-vault/People/Mo.md"), title="Mo", type="person")]
    idx = vi.build_filename_index(entries)
    new_fm, changed = vi._strip_frontmatter_related(fm, idx, "memory-vault/People/Mo.md")
    assert changed is True
    assert "related" not in new_fm


def test_strip_references_end_to_end_edits_backlinks_before_delete(tmp_path: Path):
    _write(
        tmp_path / "People" / "Mo.md",
        "---\nname: Mo\ntype: person\n---\n# Mo\n",
    )
    _write(
        tmp_path / "Projects" / "Foo.md",
        "---\n"
        "name: Foo\n"
        "type: project\n"
        "related:\n"
        "  - People/Mo\n"
        "---\n"
        "# Foo\n\n"
        "Worked with [Mo](../People/Mo.md) on this.\n",
    )
    _write(
        tmp_path / "Projects" / "Untouched.md",
        "---\nname: Untouched\ntype: project\n---\n# Untouched\n\nNo relation here.\n",
    )

    edited = vi.strip_references(tmp_path, "memory-vault/People/Mo.md")

    assert edited == ["memory-vault/Projects/Foo.md"]
    foo_text = (tmp_path / "Projects" / "Foo.md").read_text(encoding="utf-8")
    assert "People/Mo" not in foo_text
    assert "related:" not in foo_text
    assert "Worked with Mo on this." in foo_text
    untouched_text = (tmp_path / "Projects" / "Untouched.md").read_text(encoding="utf-8")
    assert untouched_text == "---\nname: Untouched\ntype: project\n---\n# Untouched\n\nNo relation here.\n"

    # The target file itself is untouched by strip_references (deletion is a
    # separate, subsequent step performed by the caller).
    assert (tmp_path / "People" / "Mo.md").exists()


def test_strip_references_matches_a_re_rooted_id(tmp_path: Path):
    """A per-root id has to be compared in its own path space.

    After the re-rooting an id reads `<root>/memory-vault/...`, but a bare scan
    of one vault renders `memory-vault/...`. The two never compared equal, so
    nothing was stripped while the delete went ahead anyway - every migrated
    install accumulated dangling `related:` entries and markdown links, and the
    endpoint cheerfully reported `edited_backlinks: []`.
    """
    _write(tmp_path / "People" / "Mo.md", "---\nname: Mo\ntype: person\n---\n# Mo\n")
    _write(
        tmp_path / "Projects" / "Foo.md",
        "---\n"
        "name: Foo\n"
        "type: project\n"
        "related:\n"
        "  - People/Mo\n"
        "---\n"
        "# Foo\n\n"
        "Worked with [Mo](../People/Mo.md) on this.\n",
    )
    prefix = Path("personal/memory-vault")

    edited = vi.strip_references(
        tmp_path, "personal/memory-vault/People/Mo.md", path_prefix=prefix
    )

    assert edited == ["personal/memory-vault/Projects/Foo.md"]
    foo_text = (tmp_path / "Projects" / "Foo.md").read_text(encoding="utf-8")
    assert "People/Mo" not in foo_text
    assert "Worked with Mo on this." in foo_text
    # staging must not leave temp litter behind on success either
    assert list(tmp_path.rglob("*.tmp")) == []


def test_strip_references_pure_phase_failure_touches_no_note(tmp_path: Path, monkeypatch):
    """A rewrite error must abort before ANY note is written.

    Cleanup rewrote notes one-by-one straight to disk, so an error on a later
    note left earlier notes already stripped while the delete still went
    ahead. Phase 1 computes every edit without touching disk, so a raise here
    means no file has been modified at all.
    """
    mo = tmp_path / "People" / "Mo.md"
    _write(mo, "---\nname: Mo\ntype: person\n---\n# Mo\n")
    foo_original = (
        "---\n"
        "name: Foo\n"
        "type: project\n"
        "related:\n"
        "  - People/Mo\n"
        "---\n"
        "# Foo\n\n"
        "Worked with [Mo](../People/Mo.md) on this.\n"
    )
    bar_original = (
        "---\nname: Bar\ntype: project\n---\n# Bar\n\nSee [Mo](../People/Mo.md).\n"
    )
    foo = tmp_path / "Projects" / "Foo.md"
    bar = tmp_path / "Projects" / "Bar.md"
    _write(foo, foo_original)
    _write(bar, bar_original)

    real_strip = vi._strip_all_references
    calls = {"n": 0}

    def flaky_strip(*args):
        calls["n"] += 1
        if calls["n"] >= 2:
            raise OSError("simulated rewrite failure")
        return real_strip(*args)

    monkeypatch.setattr(vi, "_strip_all_references", flaky_strip)

    with pytest.raises(OSError):
        vi.strip_references(tmp_path, "memory-vault/People/Mo.md")

    assert calls["n"] == 2
    assert foo.read_text(encoding="utf-8") == foo_original
    assert bar.read_text(encoding="utf-8") == bar_original
    assert list(tmp_path.rglob("*.tmp")) == []


def test_strip_references_commit_failure_rolls_back_every_swap(tmp_path: Path, monkeypatch):
    """A commit failing mid-way must restore already-swapped notes byte-for-byte.

    The second os.replace is made to fail after the first one succeeded:
    rollback has to put the first note back exactly as it was and sweep up
    every leftover temp, or the vault ends up half-stripped with the target
    note still alive.
    """
    mo = tmp_path / "People" / "Mo.md"
    _write(mo, "---\nname: Mo\ntype: person\n---\n# Mo\n")
    foo_original = (
        "---\n"
        "name: Foo\n"
        "type: project\n"
        "related:\n"
        "  - People/Mo\n"
        "---\n"
        "# Foo\n\n"
        "Worked with [Mo](../People/Mo.md) on this.\n"
    )
    bar_original = (
        "---\nname: Bar\ntype: project\n---\n# Bar\n\nSee [Mo](../People/Mo.md).\n"
    )
    foo = tmp_path / "Projects" / "Foo.md"
    bar = tmp_path / "Projects" / "Bar.md"
    _write(foo, foo_original)
    _write(bar, bar_original)

    real_replace = os.replace
    commits = {"n": 0}

    def flaky_replace(src, dst):
        commits["n"] += 1
        if commits["n"] >= 2:
            raise OSError("simulated commit failure")
        return real_replace(src, dst)

    monkeypatch.setattr(vi.os, "replace", flaky_replace)

    with pytest.raises(OSError):
        vi.strip_references(tmp_path, "memory-vault/People/Mo.md")

    assert commits["n"] == 2  # one swap landed, the second blew up
    assert foo.read_text(encoding="utf-8") == foo_original
    assert bar.read_text(encoding="utf-8") == bar_original
    assert (tmp_path / "People" / "Mo.md").exists()
    assert list(tmp_path.rglob("*.tmp")) == []


def test_strip_references_many_strips_every_target_in_one_pass(tmp_path: Path):
    """A folder delete names every note in it, and all of them are stripped at once.

    Deleting a vault-backed project removes a whole folder, so the cleanup has
    to dissolve the inbound links of every note in it. Doing it one target at a
    time meant a second scan of the vault per note and a link that named two
    of them survived the first pass.
    """
    _write(
        tmp_path / "Projects" / "x" / "One.md",
        "---\nname: One\ntype: project\n---\n# One\n",
    )
    _write(
        tmp_path / "Projects" / "x" / "Two.md",
        "---\nname: Two\ntype: project\n---\n# Two\n",
    )
    _write(
        tmp_path / "Notes" / "Ref.md",
        "---\n"
        "name: Ref\n"
        "type: note\n"
        "related:\n"
        "  - Projects/x/One\n"
        "  - Projects/x/Two\n"
        "---\n"
        "# Ref\n\n"
        "See [One](../Projects/x/One.md) and [Two](../Projects/x/Two.md).\n",
    )

    edited = vi.strip_references_many(
        tmp_path,
        ["memory-vault/Projects/x/One.md", "memory-vault/Projects/x/Two.md"],
    )

    # The linking note is edited once, however many targets it names.
    assert edited == ["memory-vault/Notes/Ref.md"]
    ref_text = (tmp_path / "Notes" / "Ref.md").read_text(encoding="utf-8")
    assert "Projects/x/One" not in ref_text
    assert "Projects/x/Two" not in ref_text
    assert "related:" not in ref_text
    assert "See One and Two." in ref_text
    # The targets themselves are untouched: the caller deletes them next.
    assert (tmp_path / "Projects" / "x" / "One.md").exists()
    assert (tmp_path / "Projects" / "x" / "Two.md").exists()


def test_strip_references_many_with_no_targets_is_a_no_op(tmp_path: Path):
    """Nothing to strip means nothing to scan: no note is read, none is written."""
    _write(
        tmp_path / "Notes" / "Ref.md",
        "---\nname: Ref\ntype: note\n---\n# Ref\n\nSee [One](../Projects/x/One.md).\n",
    )
    _write(tmp_path / "Projects" / "x" / "One.md", "---\nname: One\ntype: project\n---\n# One\n")
    before = (tmp_path / "Notes" / "Ref.md").read_text(encoding="utf-8")

    assert vi.strip_references_many(tmp_path, []) == []

    assert (tmp_path / "Notes" / "Ref.md").read_text(encoding="utf-8") == before


# ---- INDEX.md rendering -----------------------------------------------------


def test_format_md_renders_entries_as_real_relative_links(tmp_path: Path):
    """Index entries were backticked non-links only to keep INDEX.md out of
    Obsidian's graph view. With markdown as the dialect they must be navigable —
    and still not Ciaobot nodes, since `scan_vault` skips generated files."""
    _write(
        tmp_path / "personal" / "People" / "Mo.md",
        "---\nname: Mo\ntype: person\n---\n# Mo\n",
    )

    rendered = vi.format_md(_scan(tmp_path))

    assert "- [personal/People/Mo](./personal/People/Mo.md)" in rendered
    assert "`personal/People/Mo`" not in rendered


def test_format_md_wraps_a_destination_containing_a_space(tmp_path: Path):
    """A bare destination ends at the first whitespace, so `./Mo Salah.md`
    would resolve to `./Mo` and lint as a broken link."""
    _write(
        tmp_path / "People" / "Mo Salah.md",
        "---\nname: Mo\ntype: person\n---\n# Mo\n",
    )

    rendered = vi.format_md(_scan(tmp_path))

    assert "[People/Mo Salah](<./People/Mo Salah.md>)" in rendered


def test_write_index_file_links_memory_only_when_it_exists(tmp_path: Path):
    """A generated file must not manufacture a permanent lint finding.

    An unconditional `[MEMORY](./MEMORY.md)` would be a standing
    `broken_markdown_links` entry — and so `os-audit` exit 1 forever — in every
    vault with no root MEMORY.md.
    """
    from ciao.vault_lint import run_validation

    vault = tmp_path / "vault"
    _write(vault / "People" / "Mo.md", "---\nname: Mo\ntype: person\n---\n# Mo\n")
    entries = _scan(vault)

    vi.write_index_file(entries, vault / "INDEX.md")
    assert "MEMORY" not in (vault / "INDEX.md").read_text(encoding="utf-8")
    assert run_validation(vault)["broken_markdown_links"] == []

    # Local Ciao-owned vaults explicitly authorize replacing the prior snapshot.
    (vault / "INDEX.md").unlink()
    (vault / "MEMORY.md").write_text("# Curated\n", encoding="utf-8")
    vi.write_index_file(entries, vault / "INDEX.md", replace_existing=True)
    assert "[MEMORY](./MEMORY.md)" in (vault / "INDEX.md").read_text(encoding="utf-8")
    assert run_validation(vault)["broken_markdown_links"] == []


def test_cli_ownership_decision_is_explicit_and_unblocks_managed_write(
    tmp_path: Path, monkeypatch,
) -> None:
    from ciao.setup_marker import read_vault_index_ownership

    runtime = tmp_path / ".runtime"
    vault = tmp_path / "vault"
    runtime.mkdir()
    vault.mkdir()
    prior = vault / "INDEX.md"
    prior.write_text("previous complete index\n", encoding="utf-8")
    monkeypatch.setenv("CIAO_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("CIAO_RUNTIME_ROOT", str(runtime))
    monkeypatch.setenv("CIAO_VAULT_ROOT", str(vault))
    monkeypatch.delenv("CIAO_ACTIVE_WORKSPACE", raising=False)

    assert vi.main(["--vault-root", str(vault), "--declare-external"]) == 0
    assert read_vault_index_ownership(runtime) == {
        str(vault.resolve()): "external"
    }
    assert vi.main(["--vault-root", str(vault), "--write"]) == 0
    assert prior.read_text(encoding="utf-8") == "previous complete index\n"

    assert vi.main(["--vault-root", str(vault), "--claim-ownership"]) == 0
    assert vi.main(["--vault-root", str(vault), "--write"]) == 0
    assert prior.read_bytes().startswith(b"<!-- generated by ciao vault-index")


def test_cli_synchronized_destination_preserves_markdown_index(
    tmp_path: Path, monkeypatch,
) -> None:
    from ciao import setup_status
    from ciao.setup_marker import record_vault_index_ownership

    runtime = tmp_path / ".runtime"
    vault = tmp_path / "vault"
    runtime.mkdir()
    vault.mkdir()
    sentinel = b"external sentinel\r\n"
    (vault / "INDEX.md").write_bytes(sentinel)
    record_vault_index_ownership(runtime, vault, owner="ciao")
    monkeypatch.setenv("CIAO_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("CIAO_RUNTIME_ROOT", str(runtime))
    monkeypatch.setenv("CIAO_VAULT_ROOT", str(vault))
    monkeypatch.delenv("CIAO_ACTIVE_WORKSPACE", raising=False)
    monkeypatch.setattr(
        setup_status, "cloud_synced_location",
        lambda path, **kwargs: "Google Drive",
    )

    assert vi.main(["--vault-root", str(vault), "--write"]) == 0
    assert (vault / "INDEX.md").read_bytes() == sentinel


def test_cli_write_requires_strict_scan_before_index_publication(tmp_path: Path, monkeypatch) -> None:
    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    vault = tmp_path / "memory-vault"
    vault.mkdir()
    prior = vault / "INDEX.md"
    prior.write_text("previous complete snapshot\n", encoding="utf-8")
    monkeypatch.setenv("CIAO_WORKSPACE", str(tmp_path))
    monkeypatch.delenv("CIAO_VAULT_ROOT", raising=False)
    monkeypatch.delenv("CIAO_ACTIVE_WORKSPACE", raising=False)

    def partial_scan(root, **kwargs):
        assert kwargs.get("strict") is True
        raise OSError("CLI scan failed")

    monkeypatch.setattr(vi, "scan_vault", partial_scan)
    with pytest.raises(OSError, match="CLI scan failed"):
        vi.main(["--write"])

    assert prior.read_text(encoding="utf-8") == "previous complete snapshot\n"




# ---- VOCABULARY.md rendering -----------------------------------------------


def test_write_vocabulary_file_without_registry_is_byte_identical(tmp_path: Path):
    """`write_vocabulary_file` grew a `registry=` keyword for the Categories
    section (#624). Every existing caller — the CLI's `--write`, the memory pass,
    the proposal queue — passes no registry, and their generated files are read
    by the memory agent and committed to git, so a defaulted argument must render
    byte for byte what it rendered before rather than merely something valid.

    The whole file is pinned, on purpose: a header, the canonical census, the
    drift list and two tag tiers, so no branch of the renderer can move without
    this failing. A note of each kind is in the fixture for that reason.
    """
    _write(
        tmp_path / "People" / "Mo.md",
        "---\nname: Mo\ntype: person\ntags: [scanning, barcode]\n---\n# Mo\n",
    )
    _write(
        tmp_path / "Ideas" / "Thing.md",
        "---\nname: Thing\ntype: idea\ntags: [scanning]\n---\n# Thing\n",
    )
    _write(
        tmp_path / "Notes.md",
        "---\nname: Notes\ntype: scanning-log\n---\n# Notes\n",
    )
    entries = _scan(tmp_path)

    vi.write_vocabulary_file(entries, tmp_path / "VOCABULARY.md")

    assert (tmp_path / "VOCABULARY.md").read_text(encoding="utf-8") == (
        "<!-- generated by ciao vault-index, do not edit by hand -->\n"
        "\n"
        "# Vault Vocabulary\n"
        "\n"
        "The categories this vault already uses. Pick `type:` from the "
        "canonical list — it is a closed set. Prefer an existing tag over a new "
        "one; when a new tag is genuinely needed, use `namespace/value` form "
        "(e.g. `project/active`, `product/barcode-capture`).\n"
        "\n"
        "## Types (canonical — choose one of these)\n"
        "\n"
        "- `idea` (1)\n"
        "- `journal` (0)\n"
        "- `note` (0)\n"
        "- `person` (1)\n"
        "- `place` (0)\n"
        "- `project` (0)\n"
        "- `resource` (0)\n"
        "- `skill-proposal` (0)\n"
        "- `workspace` (0)\n"
        "\n"
        "## Types (drift — not canonical, rename these)\n"
        "\n"
        "- `scanning-log` → `no canonical equivalent — decide`\n"
        "  - memory-vault/Notes.md\n"
        "\n"
        "## Tags (emerging)\n"
        "\n"
        "Two to 4 uses. Reuse when it fits; these are becoming conventions.\n"
        "\n"
        "- `scanning` (2) — personal\n"
        "\n"
        "## Tags (candidates)\n"
        "\n"
        "Used once — a merge candidate or a typo, not yet a convention.\n"
        "\n"
        "- `barcode` (1) — personal\n"
    )


# ---- the category registry as the read path (#626) --------------------------


def test_scan_vault_infers_a_custom_category_from_its_folder(tmp_path: Path):
    """A folder the owner configured types the notes in it, and its aliases
    resolve — the registry is what `type:` means, not the shipped tables.

    `scan_vault` loads the registry from the root it just resolved, so the
    caller only has to leave the file where the owner put it. The same
    category's alias is resolved by a caller that already holds a registry,
    which is the form the linter and the memory audit use.
    """
    from ciao import entity_types

    vault = tmp_path / "memory-vault"
    _write(vault / "Clients" / "Acme.md", "# Acme\n")
    (vault / "entity-types.yaml").write_text(
        "- id: customer\n"
        "  label: Customer\n"
        "  kind: entity\n"
        "  folder: Clients\n"
        "  aliases: [client, account]\n",
        encoding="utf-8",
    )

    entries = vi.scan_vault(vault)

    assert [(e.path.name, e.type) for e in entries] == [("Acme.md", "customer")]

    registry = entity_types.load_entity_types(vault)
    assert vi.canonical_type("client", registry=registry) == "customer"
    assert vi.canonical_type("Account", registry=registry) == "customer"
    # Without the registry the shipped tables still answer for themselves, which
    # is what a caller that cannot reach a vault keeps.
    assert vi.canonical_type("client") == ""


@pytest.mark.parametrize("newline", ["\n", "\r\n"], ids=["lf", "crlf"])
def test_a_related_ref_is_repointed_whatever_the_line_endings(tmp_path: Path, newline: str) -> None:
    """A note saved with Windows line endings still has frontmatter (#696 C9).

    The rewrites edit a note's exact bytes, and the shared FRONTMATTER_RE only
    matched `---\\n`: a CRLF note's `related:` refs were never repointed when the
    note they named was completed or re-homed.
    """
    from ciao.vault_reference_rewrite import rewrite_references

    vault = tmp_path / "memory-vault"
    # The note as it is before the move: refs resolve against what exists.
    (vault / "projects" / "active" / "demo").mkdir(parents=True)
    (vault / "projects" / "active" / "demo" / "demo.md").write_bytes(b"# Demo\n")
    text = newline.join(["---", "type: note", "related: [projects/active/demo/demo]", "---", "# Hub", ""])
    entries = vi.scan_vault(vault)
    index = vi.build_filename_index(entries)

    rewritten, changes = rewrite_references(
        text,
        "Notes/Hub.md",
        "Notes/Hub.md",
        {"projects/active/demo/demo": "projects/completed/demo/demo"},
        index,
        moved_by_resolved={"memory-vault/projects/active/demo/demo.md": "projects/completed/demo/demo"},
    )

    assert "related: [projects/completed/demo/demo]" in rewritten
    assert changes
    assert rewritten.count("\r\n") == text.count("\r\n")  # line endings left as they were


@pytest.mark.parametrize("eol", ["\n", "\r\n"], ids=["lf", "crlf"])
def test_strip_references_keeps_the_notes_own_line_endings(tmp_path: Path, eol: str) -> None:
    """A CRLF note stays CRLF, byte for byte, after a backlink is stripped (#696 C9).

    The note used to be read in text mode (CRLF became LF) and written
    exactly, so the whole note came back LF; and the frontmatter was rebuilt
    with LF delimiters and LF-joined lines.
    """
    (tmp_path / "People").mkdir(parents=True)
    (tmp_path / "Projects").mkdir()
    (tmp_path / "People" / "Mo.md").write_bytes(b"# Mo\n")
    before = eol.join([
        "---", "type: project", "related: [People/Mo, People/Ana]", "people:",
        "  - People/Mo", "  - People/Ana", "---", "# Foo", "", "With [Mo](../People/Mo.md).", "",
    ])
    (tmp_path / "People" / "Ana.md").write_bytes(b"# Ana\n")
    (tmp_path / "Projects" / "Foo.md").write_bytes(before.encode("utf-8"))

    edited = vi.strip_references(tmp_path, "memory-vault/People/Mo.md")

    assert edited == ["memory-vault/Projects/Foo.md"]
    after = (tmp_path / "Projects" / "Foo.md").read_bytes().decode("utf-8")
    assert after == eol.join([
        "---", "type: project", "related: [People/Ana]", "people:",
        "  - People/Mo", "  - People/Ana", "---", "# Foo", "", "With Mo.", "",
    ])


# ---- .ciaoignore ------------------------------------------------------------


@pytest.mark.parametrize(
    ("pattern", "path", "expected"),
    [
        ("PROMPT.md", "automations/a/PROMPT.md", True),
        ("PROMPT.md", "PROMPT.md", True),
        ("prompt.md", "automations/a/PROMPT.md", True),
        ("automations/*/PROMPT.md", "automations/a/PROMPT.md", True),
        ("automations/*/PROMPT.md", "automations/a/b/PROMPT.md", False),
        ("automations/**/report.md", "automations/adoption-report/raw/2026-10/report.md", True),
        ("automations/**/report.md", "automations/report.md", True),
        ("report_text_*.md", "automations/adoption-report/raw/2026-10/report_text_1.md", True),
        (
            "Workspace/email-triage/proposals/????-??-??.md",
            "Workspace/email-triage/proposals/2026-10-31.md",
            True,
        ),
        (
            "Workspace/email-triage/proposals/????-??-??.md",
            "Workspace/email-triage/proposals/notes.md",
            False,
        ),
        ("Workspace/sdk-analyst-feedback/pkg/", "Workspace/sdk-analyst-feedback/pkg/a.md", True),
        ("Workspace/sdk-analyst-feedback/pkg/", "Workspace/sdk-analyst-feedback/pkg.md", False),
        ("pkg/", "a/pkg/b/c.md", True),
        ("pkg/", "a/pkg", False),
        ("/report.md", "report.md", True),
        ("/report.md", "sub/report.md", False),
        ("automations/adoption-report/raw", "automations/adoption-report/raw/2026/report.md", True),
        ("a/**", "a/b/c.md", True),
        ("automations/**", "People/Ada.md", False),
        ("[ab].md", "[ab].md", True),
        ("[ab].md", "a.md", False),
    ],
)
def test_vault_ignore_glob_rules(tmp_path: Path, pattern: str, path: str, expected: bool):
    (tmp_path / ".ciaoignore").write_text(pattern + "\n", encoding="utf-8")
    assert vi.load_vault_ignore(tmp_path).matches(Path(path)) is expected


def test_vault_ignore_skips_comments_and_blank_lines(tmp_path: Path):
    (tmp_path / ".ciaoignore").write_text("# comment\n\n   \nPROMPT.md\n", encoding="utf-8")
    ignore = vi.load_vault_ignore(tmp_path)
    assert len(ignore.rules) == 1
    assert ignore.matches(Path("x/PROMPT.md"))


def test_vault_ignore_reads_a_file_saved_with_a_bom(tmp_path: Path):
    # Some Windows editors write a UTF-8 BOM; it must not swallow the first rule.
    (tmp_path / ".ciaoignore").write_bytes(b"\xef\xbb\xbfautomations/\n")
    assert vi.load_vault_ignore(tmp_path).matches(Path("automations/x/report.md"))


def test_vault_ignore_missing_file_matches_nothing(tmp_path: Path):
    ignore = vi.load_vault_ignore(tmp_path)
    assert ignore.rules == ()
    assert ignore.matches(Path("a.md")) is False


def test_vault_ignore_normalises_windows_paths(tmp_path: Path):
    from pathlib import PureWindowsPath

    (tmp_path / ".ciaoignore").write_text("automations/*/PROMPT.md\n", encoding="utf-8")
    ignore = vi.load_vault_ignore(tmp_path)
    assert ignore.matches(PureWindowsPath("automations\\x\\PROMPT.md")) is True


def test_scan_vault_skips_ciaoignore_matches(tmp_path: Path):
    _write(
        tmp_path / "People" / "Mo.md",
        "---\nname: Mo\ntype: person\n---\n# Mo\n",
    )
    _write(tmp_path / "automations" / "x" / "report.md", "# Report\n")
    # Control: without a .ciaoignore the generated report is a Memory Map entry.
    assert "memory-vault/automations/x/report.md" in {e.path_key for e in _scan(tmp_path)}

    (tmp_path / ".ciaoignore").write_text("automations/\n", encoding="utf-8")
    keys = {e.path_key for e in _scan(tmp_path)}
    assert "memory-vault/automations/x/report.md" not in keys
    assert "memory-vault/People/Mo.md" in keys


def test_scan_vault_skips_unheaded_notes_unless_asked(tmp_path: Path):
    """Default scans drop frontmatter-less, H1-less notes; include_unheaded keeps them."""
    _write(tmp_path / "Projects" / "Headed.md", "# Headed\n")
    _write(tmp_path / "Projects" / "scratch.md", "plain text, no heading\n")

    default_names = {e.path.name for e in vi.scan_vault(vault_root=tmp_path)}
    asked_names = {e.path.name for e in vi.scan_vault(vault_root=tmp_path, include_unheaded=True)}

    assert default_names == {"Headed.md"}
    assert asked_names == {"Headed.md", "scratch.md"}


def test_connected_cli_indexes_outside_folder_and_reads_snapshot_when_offline(tmp_path, monkeypatch, capsys):
    import json

    root = tmp_path / "brain"
    runtime = tmp_path / ".runtime"
    root.mkdir()
    runtime.mkdir()
    (runtime / "workspaces.json").write_text(json.dumps([{"name": "personal", "vault_root": str(root)}]))
    monkeypatch.setenv("CIAO_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("CIAO_RUNTIME_ROOT", str(runtime))
    monkeypatch.setenv("CIAO_ACTIVE_WORKSPACE", "personal")
    (root / "Topic.md").write_text("# Read the original\n")
    assert vi.main(["--vault-root", str(root), "--write", "--format", "category-review"]) == 0
    assert json.loads(capsys.readouterr().out) == []
    assert list(root.iterdir()) == [root / "Topic.md"]
    from argparse import Namespace
    from ciao.cli import _vault_search_command

    assert _vault_search_command(Namespace(vault_root=root, runtime_root=runtime, query="Original",
                                          logs=False, rebuild=False, limit=5)) == 0
    assert (root / "Topic.md").as_uri() in capsys.readouterr().out
    root.rename(tmp_path / "temporarily-unavailable")
    assert vi.main(["--vault-root", str(root), "--format", "json"]) == 0
    records = json.loads(capsys.readouterr().out)
    assert [(row["path"], row["title"]) for row in records] == [("Topic.md", "Read the original")]


def test_linked_checkout_cli_explicit_refresh_leaves_index_absent(tmp_path, monkeypatch, capsys):
    import json

    install = tmp_path / "install"
    runtime = install / ".runtime"
    runtime.mkdir(parents=True)
    checkout = tmp_path / "linked"
    checkout.mkdir()
    (checkout / ".git").mkdir()
    sibling = tmp_path / "other-linked"
    sibling.mkdir()
    monkeypatch.setenv("CIAO_MEMORY_DIR", str(sibling / "shared-state"))
    (checkout / "Topic.md").write_text("# Linked topic\n")
    (runtime / "workspaces.json").write_text(json.dumps([{
        "name": "personal", "vault_root": "memory-vault/personal",
        "shared_brains": [{"name": "team", "path": str(checkout),
                           "identity": "github.com/example/team"},
                          {"name": "other", "path": str(sibling), "identity": "github.com/example/other"}],
    }]))
    monkeypatch.setenv("CIAO_WORKSPACE", str(install))
    monkeypatch.setenv("CIAO_RUNTIME_ROOT", str(runtime))
    assert vi.main(["--vault-root", str(checkout), "--write"]) == 0
    assert {p.name for p in checkout.iterdir()} == {".git", "Topic.md"}
    from argparse import Namespace
    from ciao.cli import _vault_search_command

    (checkout / "Topic.md").unlink()
    (checkout / "Updated.md").write_text("# Latest shared entry\n")
    assert _vault_search_command(Namespace(vault_root=checkout, runtime_root=runtime, query="Latest",
                                          logs=False, rebuild=False, limit=5)) == 0
    assert (checkout / "Updated.md").as_uri() in capsys.readouterr().out
    assert not (sibling / "shared-state").exists()
    checkout.rename(tmp_path / "offline")
    assert vi.main(["--vault-root", str(checkout), "--format", "json"]) == 0
    records = json.loads(capsys.readouterr().out)
    assert [(r["path"], r["title"]) for r in records] == [("Updated.md", "Latest shared entry")]



def test_connected_index_database_is_outside_adopted_install(tmp_path, monkeypatch):
    from ciao import fts_search

    brain = tmp_path / "brain"
    brain.mkdir()
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("CIAO_MEMORY_DIR", str(brain / ".runtime"))
    (brain / "n.md").write_text("# Original\n")
    assert fts_search.lookup_connected_entries(brain, "home", brain / ".runtime", brain)[0].title == "Original"
    assert fts_search.connected_db_path(brain / ".runtime", brain).is_relative_to(home)
    assert [item.name for item in brain.iterdir()] == ["n.md"]


def test_connected_search_excludes_note_symlinks_and_resolves_relative_links(tmp_path):
    import sqlite3
    from ciao import fts_search

    runtime = tmp_path / ".runtime"
    root = tmp_path / "brain"
    root.mkdir()
    outside = tmp_path / "outside.md"
    outside.write_text("# Private marker\n")
    (root / "external.md").symlink_to(outside)
    (root / "keep.md").write_text("# Local marker\n")
    entries = fts_search.lookup_connected_entries(root, "personal", runtime, tmp_path)
    assert [entry.path_key for entry in entries] == ["keep.md"]
    conn = sqlite3.connect(fts_search.connected_db_path(runtime, root))
    try:
        namespace = fts_search.adopted_vault_key_prefix(root, "personal")
        assert not fts_search.search_vault(conn, "Private", path_prefix=namespace)
        assert fts_search.search_vault(conn, "Local", path_prefix=namespace)
    finally:
        conn.close()


def test_default_tsv_output_keeps_one_field_per_column(tmp_path, capsys):
    """`ciao vault-index` prints TSV by default, and agents split it on tabs.

    A tab or line break inside a title or tag would shift every later column
    (or start a bogus row), so each field is flattened to one line of text.
    """
    vault = tmp_path / "vault"
    (vault / "People").mkdir(parents=True)
    (vault / "People" / "Ann.md").write_text(
        "---\ntype: person\ntags: [friend, work]\naliases: [Ann]\n---\n# Ann\tSmith\n", encoding="utf-8"
    )
    (vault / "People" / "Bob.md").write_text("---\ntype: person\n---\n# Bob\n", encoding="utf-8")

    assert vi.main(["--vault-root", str(vault)]) == 0

    lines = capsys.readouterr().out.splitlines()
    rows = [line.split("\t") for line in lines]
    assert rows[0] == vi.TSV_HEADERS
    assert all(len(row) == len(vi.TSV_HEADERS) for row in rows), rows
    by_title = {row[3]: row for row in rows[1:]}
    assert set(by_title) == {"Ann Smith", "Bob"}
    assert by_title["Ann Smith"][2] == "person"
    assert by_title["Ann Smith"][4:6] == ["friend,work", "Ann"]
