"""Decide when a running turn has gone quiet for too long to still be working.

A provider can lose a turn without ending it: OpenCode, for one, cannot record
that a turn is over when the disk is full, so its ACP prompt never returns. The
chat then shows Working forever. This module only judges; it never stops a turn.
"""

from __future__ import annotations

from dataclasses import dataclass

#: How often the engine looks at the running turns.
STALL_SWEEP_SECONDS = 15.0
#: Silence with no step open. Nothing is left that could be producing the wait.
STALL_IDLE_SECONDS = 10 * 60.0
#: Silence while a tool or subagent is open. A long build or test run sends nothing until it ends.
STALL_STEP_SECONDS = 30 * 60.0
#: Below this much free space, writes by the engine and the agents start to fail.
DISK_LOW_BYTES = 512 * 1024 * 1024
#: The disk can fill shortly before the last update a turn managed to send.
DISK_LOW_LEAD_SECONDS = 2 * 60.0


@dataclass(frozen=True)
class QuietTurn:
    """A prompt in flight: seconds since the agent last sent anything, and whether a step is open."""

    seconds: float
    step_open: bool


def is_stalled(turn: QuietTurn | None) -> bool:
    if turn is None:
        return False
    return turn.seconds >= (STALL_STEP_SECONDS if turn.step_open else STALL_IDLE_SECONDS)


def disk_state(turn: QuietTurn, seconds_since_low: float | None) -> str:
    """``full`` while space is short, ``was_full`` when it was as the turn went quiet or since, else ``""``."""
    if seconds_since_low is None:
        return ""
    if seconds_since_low < STALL_SWEEP_SECONDS / 2:
        return "full"
    return "was_full" if seconds_since_low <= turn.seconds + DISK_LOW_LEAD_SECONDS else ""
