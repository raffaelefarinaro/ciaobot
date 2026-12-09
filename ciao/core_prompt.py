"""Render the Ciaobot core. ACP providers receive it inside the engine's context capsule, at the head of the first prompt of each session."""

from __future__ import annotations

import functools
import logging
from importlib import resources
from pathlib import Path

from ciao.tool_path import engine_path_export

logger = logging.getLogger(__name__)

_SYSTEM_PROMPT_PATH = Path(__file__).resolve().parent / "system_prompt.md"
_MEMORY_GUIDE_PARTS = ("skills", "ciao-capabilities", "references", "memory-operations", "guide.md")
MEMORY_GUIDE_PATH_TOKEN = "{{DURABLE_MEMORY_GUIDE_PATH}}"
MEMORY_PROCEDURES_PATH_TOKEN = "{{DURABLE_MEMORY_PROCEDURES_PATH}}"
#: Expands to ``tool_path.engine_path_export()``, the shell line that puts the
#: running engine's ``ciao`` first on PATH (a stale install can sit earlier).
ENGINE_PATH_TOKEN = "{{ENGINE_PATH}}"


def durable_memory_guide_path() -> Path:
    """Return the installed engine copy, independent of workspace skill overrides."""
    return Path(str(resources.files("ciao.stock").joinpath(*_MEMORY_GUIDE_PARTS))).resolve()


def resolve_prompt_asset_paths(text: str) -> str:
    """Expand packaged asset tokens in prompts before they reach an agent."""
    guide = durable_memory_guide_path()
    return (
        text.replace(MEMORY_GUIDE_PATH_TOKEN, str(guide))
        .replace(MEMORY_PROCEDURES_PATH_TOKEN, str(guide.parent))
        .replace(ENGINE_PATH_TOKEN, engine_path_export())
    )


@functools.lru_cache(maxsize=1)
def managed_mcp_core() -> str:
    """Load the Ciaobot core (once per process; it is read several times per turn).

    The text lives in ``system_prompt.md`` next to this module so a human can
    read and edit it as plain markdown instead of a Python string literal.
    There is a single prompt for every agent surface: managed operations are
    named by their ciaobot MCP tool. Any read error logs and returns ``""`` so
    a missing or malformed file never kills a chat.
    """
    try:
        return resolve_prompt_asset_paths(_SYSTEM_PROMPT_PATH.read_text(encoding="utf-8")).strip()
    except Exception:  # noqa: BLE001
        logger.exception("core_prompt: failed to load %s", _SYSTEM_PROMPT_PATH)
        return ""
