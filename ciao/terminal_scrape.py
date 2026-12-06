"""Scrape a helper terminal's output: plain text and the last error line.

Pure and stdlib only. The engine reads the bytes of an engine-built helper
program and needs the line that says why it failed. Nothing here logs or
stores the bytes.
"""

from __future__ import annotations

import re

#: The most bytes one scrape reads: the tail of the output, never more.
SCRAPE_MAX_BYTES = 65536

_OSC_ANY = re.compile(rb"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
_CSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")
_ESC_OTHER = re.compile(rb"\x1b[@-Z\\-_]")
_ERROR_MARKERS = (
    "error",
    "couldn't",
    "could not",
    "failed",
    "denied",
    "invalid",
    "not found",
)
_ERROR_LINE_MAX_CHARS = 300


def strip_terminal_controls(raw: bytes) -> str:
    """The readable text of the output's last :data:`SCRAPE_MAX_BYTES`."""
    data = raw[-SCRAPE_MAX_BYTES:]
    data = _OSC_ANY.sub(b"", data)
    data = _CSI.sub(b"", data)
    data = _ESC_OTHER.sub(b"", data)
    text = data.decode("utf-8", errors="replace")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return "".join(
        ch
        for ch in text
        if ch in "\n\t" or (ord(ch) >= 32 and not 0x7F <= ord(ch) <= 0x9F)
    )


def last_error_line(text: str) -> str:
    """The last line that reads as an error, collapsed and bounded; ``""``."""
    for line in reversed(text.split("\n")):
        stripped = line.strip()
        if not stripped:
            continue
        lowered = stripped.lower()
        if any(marker in lowered for marker in _ERROR_MARKERS):
            collapsed = " ".join(stripped.split())
            return collapsed[:_ERROR_LINE_MAX_CHARS]
    return ""
