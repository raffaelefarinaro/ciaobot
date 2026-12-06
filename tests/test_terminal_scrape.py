"""Scraping a helper terminal's output: plain text and the last error line."""

from __future__ import annotations

from ciao.terminal_scrape import (
    SCRAPE_MAX_BYTES,
    last_error_line,
    strip_terminal_controls,
)


def test_strip_removes_csi_osc_and_controls() -> None:
    assert strip_terminal_controls(b"\x1b[31mred\x1b[0m\x07ok\r\n") == "redok\n"


def test_last_error_line_from_claude_failure() -> None:
    raw = (
        b'\x1b[31mCouldn\'t complete authentication for "notiontest": '
        b"Issuer mismatch\x1b[39m\r\n"
    )
    text = strip_terminal_controls(raw)
    assert (
        last_error_line(text)
        == 'Couldn\'t complete authentication for "notiontest": Issuer mismatch'
    )


def test_last_error_line_is_bounded() -> None:
    text = "error " + "x" * 1000
    assert len(last_error_line(text)) == 300


def test_scrape_reads_only_the_tail() -> None:
    raw = b"https://early.example/x " + b"a" * SCRAPE_MAX_BYTES
    assert "early.example" not in strip_terminal_controls(raw)
