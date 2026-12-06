"""Tests for ciao/subagent_loader.py."""

from __future__ import annotations

from pathlib import Path
from ciao.subagent_loader import scaffold_subagent


def test_scaffold_subagent(tmp_path: Path):
    folder = scaffold_subagent(tmp_path, "tester")
    assert folder.exists()
    assert (folder / "SKILL.md").exists()
    assert (folder / "scripts").is_dir()
    assert (folder / "resources").is_dir()
    assert "tester" in (folder / "SKILL.md").read_text(encoding="utf-8")
