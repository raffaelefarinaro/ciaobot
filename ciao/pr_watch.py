"""Read a GitHub pull request for a loop that wakes only when it changes.

A watching loop (``ScheduleEntry.watch``) checks its pull request on its cadence
without a model turn. The engine runs one fixed ``gh`` read with a validated
URL, never a command the model wrote, so a loop cannot run anything the chat's
permission mode would have asked about.

``snapshot`` keeps only what decides a wake and ``change_note`` turns two of them
into the sentence the model reads. Check names, titles and other text from GitHub
never reach that sentence: anyone who can open a pull request can write them.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import os
import re
from typing import Any

READ_TIMEOUT_S = 30.0
_FIELDS = "state,headRefOid,reviewDecision,latestReviews,mergeable,statusCheckRollup"
_PR_URL = re.compile(
    r"https://github\.com/([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100})/pull/([1-9][0-9]{0,9})/?",
    re.ASCII,
)
_RUN_ID = re.compile(r"/actions/runs/([0-9]+)/", re.ASCII)
_FAILED = frozenset({
    "FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE",
})
_UNFINISHED = frozenset({"", "PENDING", "EXPECTED"})


class PrWatchError(RuntimeError):
    """The pull request could not be read."""


def normalize_pr_url(value: object) -> str:
    """The canonical pull request URL, or '' when ``value`` is not one."""
    match = _PR_URL.fullmatch(value.strip()) if isinstance(value, str) else None
    if match is None or match.group(2) in {".", ".."}:
        return ""
    return f"https://github.com/{match.group(1)}/{match.group(2)}/pull/{match.group(3)}"


def snapshot(raw: object) -> dict[str, Any]:
    """The parts of a ``gh pr view`` answer that can wake a loop."""
    if not isinstance(raw, dict) or raw.get("state") not in {"OPEN", "MERGED", "CLOSED"}:
        raise PrWatchError("unexpected pull request data")
    # A re-run check is listed beside its earlier attempt: only the newest counts.
    # Attempts share a workflow run. The same job on `push` and on `pull_request`
    # does not, so a failure in either stays visible.
    newest: dict[tuple[str, str, str], tuple[str, str]] = {}
    for check in raw.get("statusCheckRollup") or []:
        if not isinstance(check, dict):
            continue
        # A check run has a status and a conclusion, a commit status only a state.
        run = _RUN_ID.search(str(check.get("detailsUrl") or ""))
        key = (
            str(check.get("workflowName") or ""),
            str(check.get("name") or check.get("context") or ""),
            run.group(1) if run else "",
        )
        verdict = str(check.get("conclusion") or check.get("state") or "")
        started = str(check.get("startedAt") or "")
        if verdict in _UNFINISHED and started[:4] in {"", "0001"}:
            # Queued: gh prints a missing start as year 1, but it is the newest attempt.
            started = "9999"
        if key not in newest or started >= newest[key][0]:
            newest[key] = (started, verdict)
    failed = sorted(
        hashlib.sha256(json.dumps([*key, started]).encode()).hexdigest()[:12]
        for key, (started, verdict) in newest.items()
        if verdict in _FAILED
    )
    return {
        "state": raw["state"],
        "head": str(raw.get("headRefOid") or ""),
        "review": str(raw.get("reviewDecision") or ""),
        # The decision stays CHANGES_REQUESTED through a second round: only the time moves.
        "changes_at": max((
            str(review.get("submittedAt") or "") for review in raw.get("latestReviews") or []
            if isinstance(review, dict) and review.get("state") == "CHANGES_REQUESTED"
        ), default=""),
        # None while GitHub still works it out, which it does after every push to the base.
        "conflict": {"CONFLICTING": True, "MERGEABLE": False}.get(str(raw.get("mergeable"))),
        "pending": any(v in _UNFINISHED for _, v in newest.values()),
        "checks": len(newest),
        "failed": failed,
    }


def carry_over(old: dict[str, Any] | None, new: dict[str, Any]) -> dict[str, Any]:
    """``new`` as it is stored: a conflict GitHub has not worked out yet keeps its last answer."""
    if new["conflict"] is None and old:
        return {**new, "conflict": old.get("conflict")}
    return new


def after_run(seen: dict[str, Any]) -> dict[str, Any]:
    """The stored snapshot once a run ended well.

    The run may have pushed a fix itself, so the next head is taken as given
    instead of waking the model for its own commit. ``run_head`` keeps the commit
    the run saw, so checks that finish on a newer one still count as news.
    """
    return {**seen, "head": "", "run_head": seen.get("head") or seen.get("run_head", "")}


def change_note(old: dict[str, Any] | None, new: dict[str, Any]) -> str:
    """What the model should hear about, or '' when it can stay asleep.

    ``old`` is None on the first look, which wakes only for a state that already
    needs attention. Progress, such as one more check passing, is not a change.
    """
    before = old or {"state": "OPEN", "failed": [], "pending": True}
    if new["state"] != before.get("state"):
        return {
            "MERGED": "The pull request was merged.",
            "CLOSED": "The pull request was closed without merging.",
        }.get(new["state"], "The pull request was reopened.")
    if new["state"] != "OPEN":
        return ""
    notes = []
    last_head = before.get("head") or before.get("run_head") or new["head"]
    if before.get("head") and new["head"] != before["head"]:
        notes.append("The head commit changed.")
    fresh = set(new["failed"]) - set(before.get("failed") or [])
    if fresh:
        notes.append(f"{len(fresh)} check{'s' if len(fresh) != 1 else ''} failed or did not run.")
    elif _all_green(new) and not (_all_green(before) and new["head"] == last_head):
        notes.append("All checks finished and none failed.")
    if new["conflict"] and not before.get("conflict"):
        notes.append("It now conflicts with its base branch.")
    decided = new["review"] != before.get("review", "")
    if decided and new["review"] == "APPROVED":
        notes.append("It was approved.")
    elif new["review"] == "CHANGES_REQUESTED" and (decided or new["changes_at"] > before.get("changes_at", "")):
        notes.append("A reviewer requested changes.")
    return " ".join(notes)


def _all_green(seen: dict[str, Any]) -> bool:
    return bool(seen.get("checks")) and not seen.get("pending") and not seen.get("failed")


async def read_pull_request(url: str) -> dict[str, Any]:
    """One read of the pull request with the machine's own ``gh`` sign-in."""
    if normalize_pr_url(url) != url:
        raise PrWatchError("not a pull request URL")
    env = {**os.environ, "GH_PROMPT_DISABLED": "1", "GH_NO_UPDATE_NOTIFIER": "1"}
    try:
        process = await asyncio.create_subprocess_exec(
            "gh", "pr", "view", url, "--json", _FIELDS,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            env=env,
        )
    except OSError as exc:
        raise PrWatchError("gh could not be started") from exc
    try:
        out, _ = await asyncio.wait_for(process.communicate(), READ_TIMEOUT_S)
    except TimeoutError as exc:
        raise PrWatchError("gh did not answer in time") from exc
    finally:
        if process.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                process.kill()
            await process.wait()
    if process.returncode != 0:
        raise PrWatchError("gh could not read the pull request")
    try:
        return snapshot(json.loads(out))
    except ValueError as exc:
        raise PrWatchError("gh returned unreadable data") from exc
