"""CLI upgrade helpers."""

from __future__ import annotations

import logging


logger = logging.getLogger(__name__)


def install_custom_skills(cwd: str) -> int:
    """Install and mirror Ciaobot skills through the packaged sync command.

    Returns the number of skills installed.
    """
    try:
        from ciao.sync_skills import sync_workspace_skills

        result = sync_workspace_skills(cwd)
        return result.custom_installed
    except Exception:
        logger.exception("Custom skills install failed")
        return 0


def update_skills(cwd: str) -> str | None:
    """Install the curated skill set from ``skills/``.

    The package command mirrors skills, commands, and agents into the Claude
    catalog. Skills are local folders under ``skills/<name>/SKILL.md``.
    """
    n_custom = install_custom_skills(cwd)
    if n_custom:
        logger.info("Installed %d custom skill(s).", n_custom)
    return None
