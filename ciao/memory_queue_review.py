"""Proposal review transitions. Records decisions and retention; applies nothing."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Literal, NamedTuple

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

ARCHIVE_AFTER = timedelta(days=7)
PURGE_DETAIL_AFTER = timedelta(days=30)
STATEMENT_CHARS = 1_500
NOTE_TITLE_CHARS = 100

ReviewAction = Literal["approve", "confirm_applied", "dismiss", "snooze", "reopen"]
# How extracted evidence supports a statement; None for user-authored or older proposals.
Basis = Literal["user_said", "observed", "inferred"]
CareResult = Literal["low_value", "keep", "failed", "unavailable"]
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


class CareReview(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    revision: int = Field(ge=1)
    run_id: str = Field(min_length=1, max_length=128)
    result: Literal["low_value", "keep"]
    finished_at: AwareDatetime


class NoteApplication(BaseModel):
    """Private intent; the enclosing proposal's applied outcome commits it."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    operation_id: str = Field(pattern=r"^[0-9a-f]{32}$")
    actor: Literal["user"] = "user"
    revision: int = Field(ge=1)
    title: str = Field(min_length=1, max_length=NOTE_TITLE_CHARS)
    filename: str = Field(pattern=r"^Memory - [^/\\]+\x2emd$", max_length=240)
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")
    device: int = Field(ge=0)
    directory_inode: int = Field(gt=0)
    note_inode: int = Field(gt=0)


class Proposal(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    id: str
    revision: int = Field(default=1, ge=1)
    statement: str | None = Field(repr=False, min_length=1, max_length=STATEMENT_CHARS)
    created_at: AwareDatetime
    last_evidence_at: AwareDatetime
    evidence_ids: tuple[str, ...] = Field(repr=False)
    basis: Basis | None = None
    care_review: CareReview | None = None
    explicit: bool = False
    conflicting: bool = False
    status: ProposalStatus = "pending"
    outcome: Literal["dismissed", "applied"] | None = None
    snoozed_until: AwareDatetime | None = None
    reviewed_at: AwareDatetime | None = None
    archived_at: AwareDatetime | None = None
    last_action: ReviewAction | None = Field(default=None, repr=False)
    application: NoteApplication | None = Field(default=None, repr=False)

    @model_validator(mode="after")
    def check_lifecycle(self) -> Proposal:
        reviewed = self.status == "reviewed"
        if (
            (self.statement is None) != (self.status == "purged")
            or (self.snoozed_until is not None) != (self.status == "snoozed")
            or (self.reviewed_at is not None) != reviewed
            or (self.outcome is not None) != reviewed
            or (self.archived_at is not None) != (self.status in {"archived", "purged"})
            or bool(self.evidence_ids) != (self.status != "purged")
            or (self.application is not None and not (
                (self.status == "approved_unapplied" and self.revision == self.application.revision)
                or (self.outcome == "applied" and self.revision == self.application.revision + 1)
            ))
            or (self.archived_at is not None and (
                self.explicit or self.conflicting or self.care_review is None
                or self.care_review.result != "low_value"
                or self.care_review.revision != self.revision - (2 if self.status == "purged" else 1)
                or self.archived_at < self.last_evidence_at + ARCHIVE_AFTER
                or self.archived_at < self.care_review.finished_at
            ))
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
    if proposal.application is not None and action != "confirm_applied":
        raise ReviewConflict("Check the pending note application before changing this decision.")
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
        "care_review": None,
    })


def record_evidence(
    proposal: Proposal, source_capture_id: str, observed_at: datetime, expected_revision: int,
    *, explicit: bool, conflicting: bool,
) -> Proposal:
    if source_capture_id in proposal.evidence_ids:
        return proposal
    if proposal.application is not None or proposal.revision != expected_revision or proposal.status not in {
        "pending", "snoozed", "approved_unapplied",
    }:
        raise ReviewConflict("Memory Queue proposal changed or no longer accepts evidence.")
    return proposal.model_copy(update={
        "revision": proposal.revision + 1,
        "evidence_ids": (*proposal.evidence_ids, source_capture_id),
        "last_evidence_at": max(observed_at, proposal.last_evidence_at),
        "explicit": proposal.explicit or explicit,
        "conflicting": proposal.conflicting or conflicting,
        "care_review": None,
        "last_action": None,
    })


def record_care(
    proposal: Proposal, *, expected_revision: int, run_id: str, result: CareResult,
    finished_at: datetime, now: datetime,
) -> Proposal:
    if proposal.revision != expected_revision:
        raise ReviewConflict("Memory Queue proposal changed since care reviewed it.")
    if result == "failed" or result == "unavailable" or proposal.status != "pending":
        return proposal
    if finished_at < proposal.last_evidence_at or finished_at > now:
        raise ValueError("Invalid Memory Queue care review timestamp.")
    stamp = CareReview(
        revision=expected_revision, run_id=run_id, result=result, finished_at=finished_at,
    )
    previous = proposal.care_review
    if previous is not None:
        if previous.run_id == run_id:
            if previous != stamp:
                raise ReviewConflict("Conflicting outcomes for one Memory Queue care run.")
            return proposal
        if (stamp.finished_at, stamp.result == "keep") <= (previous.finished_at, previous.result == "keep"):
            return proposal
    return proposal.model_copy(update={"care_review": stamp})


def advance_retention(proposal: Proposal, now: datetime) -> Proposal:
    """Archive only pending inferred low-value items after fresh successful care."""
    revision = proposal.revision + 1
    if proposal.snoozed_until is not None and now >= proposal.snoozed_until:
        return proposal.model_copy(update={
            "status": "pending", "snoozed_until": None, "revision": revision,
            "last_action": None, "care_review": None,
        })
    if proposal.explicit or proposal.conflicting:
        return proposal
    care = proposal.care_review
    if (
        proposal.status == "pending" and care is not None
        and care.revision == proposal.revision and care.result == "low_value"
        and now >= care.finished_at
        and now >= proposal.last_evidence_at + ARCHIVE_AFTER
    ):
        return proposal.model_copy(update={
            "status": "archived", "archived_at": now, "revision": revision, "last_action": None,
        })
    if proposal.status == "archived" and proposal.archived_at is not None:
        if now >= proposal.archived_at + PURGE_DETAIL_AFTER:
            return proposal.model_copy(update={
                "status": "purged", "statement": None, "evidence_ids": (),
                "revision": revision, "last_action": None,
            })
    return proposal
