"""Scaffold folder-based workspace subagent packages."""

from __future__ import annotations

import re
from pathlib import Path

_NAME_VALIDATOR = re.compile(r"^[A-Za-z0-9_-]+$")


def scaffold_subagent(workspace: Path, name: str) -> Path:
    """Scaffold a new folder-based subagent under `<workspace>/subagents/<name>/`."""
    if not _NAME_VALIDATOR.fullmatch(name):
        raise ValueError(f"Invalid subagent name '{name}': must be alphanumeric, hyphen, or underscore.")

    folder = workspace / "subagents" / name
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "scripts").mkdir(exist_ok=True)
    (folder / "resources").mkdir(exist_ok=True)

    skill_file = folder / "SKILL.md"
    if not skill_file.exists():
        content = (
            "---\n"
            f"name: {name}\n"
            f"description: Subagent role package for {name}.\n"
            "---\n\n"
            f"# {name.capitalize()} Subagent Role\n\n"
            "Describe the background, instructions, and rules for this subagent.\n"
        )
        skill_file.write_text(content, encoding="utf-8", newline="")

    return folder
