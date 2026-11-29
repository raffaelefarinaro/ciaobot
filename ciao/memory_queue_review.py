"""Proposal review transitions. Records decisions and retention; applies nothing."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Literal, NamedTuple

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

ARCHIVE_AFTER = timedelta(days=7)
PURGE_DETAIL_AFTER = timedelta(days=30)
STATEMENT_CHARS = 1_500

ReviewAction = Literal["approve", "confirm_applied", "dismiss", "snooze", "reopen"]
ProposalStatus = Literal[
    "pending", "snoozed", "approved_unapplied", "reviewed", "archived", "purged",
]

_FROM: dict[ReviewAction, frozenset[ProposalStatus]] = {
    "approve": frozenset({"pending"}),
    "confirm_applied": frozenset({"approved_unapplied"}),
    "dismiss": frozenset({"pending", "snoozed", "approved_unapplied"}),
    "snooze": frozenset({"pending", "snoozed"}),
    "reopen": frozenset({"snoozed", "approved_unapplied"}),
}


class ReviewConflict(ValueError):
    """The expected revision is stale or the action is not allowed in this state."""


class RetentionChanges(NamedTuple):
    awakened: int
    archived: int
    purged: int


class Proposal(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    id: str
    revision: int = Field(default=1, ge=1)
    statement: str | None = Field(repr=False, min_length=1, max_length=STATEMENT_CHARS)
    created_at: AwareDatetime
    explicit: bool = False
    conflicting: bool = False
    status: ProposalStatus = "pending"
    outcome: Literal["dismissed", "applied"] | None = None
    snoozed_until: AwareDatetime | None = None
    reviewed_at: AwareDatetime | None = None
    archived_at: AwareDatetime | None = None
    last_action: ReviewAction | None = Field(default=None, repr=False)

    @model_validator(mode="after")
    def check_lifecycle(self) -> Proposal:
        reviewed = self.status in {"reviewed", "archived", "purged"}
        if (
            (self.statement is None) != (self.status == "purged")
            or (self.snoozed_until is not None) != (self.status == "snoozed")
            or (self.reviewed_at is not None) != reviewed
            or (self.outcome is not None) != reviewed
            or (self.archived_at is not None) != (self.status in {"archived", "purged"})
            or (self.archived_at is not None and self.reviewed_at is not None
                and self.archived_at < self.reviewed_at + ARCHIVE_AFTER)
        ):
            raise ValueError("Unrecognised Memory Queue proposal lifecycle.")
        return self


def utc_time(value: datetime) -> datetime:
    if value.utcoffset() is None:
        raise ValueError("Memory Queue timestamps must have a timezone.")
    return value.astimezone(UTC)


def review_proposal(
    proposal: Proposal, action: ReviewAction, *, expected_revision: int, now: datetime,
    snoozed_until: datetime | None = None,
) -> Proposal:
    """Replay only the immediately preceding matching decision."""
    if action not in _FROM or (action == "snooze") != (snoozed_until is not None):
        raise ValueError("Invalid Memory Queue decision.")
    until = utc_time(snoozed_until) if snoozed_until is not None else None
    if (
        proposal.last_action == action and proposal.snoozed_until == until
        and expected_revision in {proposal.revision - 1, proposal.revision}
    ):
        return proposal
    if expected_revision != proposal.revision or proposal.status not in _FROM[action]:
        raise ReviewConflict("Memory Queue proposal changed or cannot take that decision.")
    if until is not None and until <= now:
        raise ValueError("Snooze must end in the future.")

    status: ProposalStatus
    if action in {"dismiss", "confirm_applied"}:
        status = "reviewed"
    elif action == "approve":
        status = "approved_unapplied"
    elif action == "snooze":
        status = "snoozed"
    else:
        status = "pending"
    return proposal.model_copy(update={
        "status": status,
        "revision": proposal.revision + 1,
        "reviewed_at": now if status == "reviewed" else None,
        "outcome": "dismissed" if action == "dismiss" else "applied" if status == "reviewed" else None,
        "snoozed_until": until,
        "last_action": action,
    })


def advance_retention(proposal: Proposal, now: datetime) -> Proposal:
    """Wake a due snooze, archive a reviewed item, or remove archived detail."""
    revision = proposal.revision + 1
    if proposal.snoozed_until is not None and now >= proposal.snoozed_until:
        return proposal.model_copy(update={
            "status": "pending", "snoozed_until": None, "revision": revision, "last_action": None,
        })
    if proposal.explicit or proposal.conflicting:
        return proposal
    if proposal.status == "reviewed" and proposal.reviewed_at is not None:
        if now >= proposal.reviewed_at + ARCHIVE_AFTER:
            return proposal.model_copy(update={
                "status": "archived", "archived_at": now, "revision": revision, "last_action": None,
            })
    if proposal.status == "archived" and proposal.archived_at is not None:
        if now >= proposal.archived_at + PURGE_DETAIL_AFTER:
            return proposal.model_copy(update={
                "status": "purged", "statement": None, "revision": revision, "last_action": None,
            })
    return proposal
