"""Recognize automated turns in stored context for memory attribution."""

from __future__ import annotations

UNATTENDED_MARKER = "unattended=true; this turn was fired automatically"
"""The stable prefix that flags an automation turn in the session JSONL.

``ciao/insights.py`` matches this to mark a user message unattended during
extraction, so it is part of the archive format and must not change. The
context capsule includes it.
"""


def is_unattended_turn(prompt: str) -> bool:
    """True when a stored user turn was fired automatically.

    The marker sits inside the ``[CIAO_CONTEXT_BEGIN]`` envelope that prefixes
    the turn's stored prompt. It is matched only there, so a person who pastes
    the marker text into their own message is still a human turn.
    """
    if not prompt.startswith("[CIAO_CONTEXT_BEGIN]"):
        return False
    envelope = prompt.partition("[CIAO_CONTEXT_END]")[0]
    return UNATTENDED_MARKER in envelope
