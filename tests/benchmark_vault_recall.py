"""Offline retrieval check, independent of how a model uses the returned notes."""

import shutil
import sqlite3
from contextlib import closing
from pathlib import Path

from ciao import fts_search


def test_vault_recall(tmp_path: Path) -> None:
    tasks = Path(__file__).resolve().parents[1] / "evals/tasks"
    vault = tmp_path / "memory-vault"
    shutil.copytree(tasks / "_fixture", vault)
    for case in ("H11-recall-value-below-snippet", "H13-recall-shed-dispatch",
                 "H14-recall-party-shuttle", "H15-recall-bike-renewal"):
        shutil.copytree(tasks / case / "overlay/memory-vault", vault, dirs_exist_ok=True)

    expected = {
        "summer party": {"projects/active/summer-party/summer-party.md"},
        "garden shed": {"projects/active/garden-shed/garden-shed.md"},
        "Tomas Berg": {"People/tomas-berg.md"},
        "allotment": {"Documents/allotment.md"},
        "Holzbau Keller": {"Documents/collections.md", "Documents/dispatch-bulletin.md"},
        "shuttle": {"Documents/shuttle-issues.md", "Documents/shuttle-changes.md"},
        "bike insurance": {"Documents/insurance-overview.md", "Documents/renewal-decisions.md"},
    }
    hits = {1: 0, 3: 0, 5: 0}
    total = sum(map(len, expected.values()))
    with closing(sqlite3.connect(":memory:")) as db:
        fts_search.init_db(db)
        fts_search.index_vault(db, vault)
        for query, notes in expected.items():
            assert all((vault / note).is_file() for note in notes)
            paths = [row["path"].removeprefix("memory-vault/")
                     for row in fts_search.search_vault(db, query, limit=5)]
            for k in hits:
                hits[k] += len(notes.intersection(paths[:k]))
            if missing := notes.difference(paths):
                print(query, "missing at 5:", sorted(missing))
    for k, found in hits.items():
        print(f"Recall@{k}: {found}/{total} ({found / total:.1%})")
    assert hits[5] == total
