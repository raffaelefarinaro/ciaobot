"""Source identifiers a ``Workspace/Learnings.md`` entry can cite."""

from __future__ import annotations

import re

_IDENTIFIER_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/#-]*$")
MAX_LEARNING_SOURCE_CHARS = 128


def is_learning_source_id(value: str) -> bool:
    """Whether *value* is a source id the structured learning format can retain."""
    return (
        len(value) <= MAX_LEARNING_SOURCE_CHARS
        and _IDENTIFIER_RE.fullmatch(value) is not None
    )
