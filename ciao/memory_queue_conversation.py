"""Pair a captured excerpt with the assistant replies it answered.

The excerpt holds only what the person wrote, because only that may become a
memory. Short answers such as "yes, always" mean nothing alone, so the page and
the automatic check read the replies back from the archived transcript. Replies
are context: they are never stored in the Queue and never count as evidence.
"""

from __future__ import annotations

from dataclasses import dataclass

from ciao.cli_envelopes import strip_injected_context
from ciao.redact import redact_text
from ciao.transcripts import parse_archive_turns

_SEPARATOR = "\n\n"
_REPLY_CHARS = 700
_TOTAL_REPLY_CHARS = 24_000
_CUT = " […] "


@dataclass(frozen=True, slots=True)
class Exchange:
    """One message from the person and the shortened reply it followed."""

    reply: str
    text: str


def _shorten(reply: str, limit: int) -> str:
    """Keep the start and, mostly, the end: that is where a reply asks its question."""
    if len(reply) <= limit:
        return reply
    room = limit - len(_CUT)
    head = room // 4
    return reply[:head].rstrip() + _CUT + reply[len(reply) - (room - head):].lstrip()


def pair_replies(evidence: str, transcript: str) -> tuple[Exchange, ...] | None:
    """Split ``evidence`` into messages using its own archive, or None when they disagree.

    The stored excerpt stays the authority on what the person wrote: a transcript
    message counts only where it continues the excerpt exactly, and the messages
    together must cover all of it.
    """
    pairs: list[tuple[str, str]] = []
    rest = evidence
    reply = ""
    for turn in parse_archive_turns(transcript):
        for role, body in turn["inputs"]:
            if role != "user" or not rest:
                continue
            text = redact_text(strip_injected_context(body)).strip()
            if not text:
                continue
            if rest == text or rest.startswith(text + _SEPARATOR):
                rest = rest[len(text) + len(_SEPARATOR):]
            elif text.startswith(rest):
                text, rest = rest, ""  # The excerpt ends at its length limit.
            else:
                continue
            pairs.append((reply, text))
            reply = ""  # Messages sent together answer the same reply once.
        answer = (turn["assistant"] or "").strip()
        if answer:
            reply = answer
    if rest or not pairs:
        return None
    limit = min(_REPLY_CHARS, _TOTAL_REPLY_CHARS // len(pairs))
    # Redact the whole reply first: a cut could split a secret past recognition.
    return tuple(Exchange(_shorten(redact_text(reply).strip(), limit), text) for reply, text in pairs)
