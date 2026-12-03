"""Validated questions and immutable answer receipts for the managed Queue."""

from __future__ import annotations

import unicodedata
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, field_validator, model_validator

from ciao.execution_modes import is_credential_adjacent
from ciao.memory_queue_review import ReviewConflict
from ciao.redact import redact_text
from ciao.unsure_list import is_line_id

QUESTION_ID_PATTERN = r"^q-[0-9a-f]{32}$"
QuestionId = Annotated[str, Field(pattern=QUESTION_ID_PATTERN, min_length=34, max_length=34)]
ChoiceId = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,64}$", max_length=64)]
QuestionRevision = Annotated[int, Field(ge=1, le=2_147_483_647)]


def _clean_text(value: str) -> str:
    value.encode("utf-8")  # Reject lone surrogates before a receipt is serialized.
    if any(unicodedata.category(char) == "Cc" and char not in "\n\t" for char in value):
        raise ValueError("Queue text contains a control character.")
    return redact_text(value).strip()


def _clean_label(value: object) -> object:
    if isinstance(value, str) and len(value) <= 120:
        return _clean_text(value)
    return value


_Label = Annotated[str, Field(min_length=1, max_length=120), BeforeValidator(_clean_label)]


class QuestionChoice(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    id: ChoiceId
    label: _Label


class QuestionSource(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    path: Annotated[str, Field(min_length=1, max_length=512)]
    label: _Label

    @field_validator("path")
    @classmethod
    def _relative_path(cls, value: str) -> str:
        if (
            value != value.strip() or value != _clean_text(value)
            or any(char in value for char in "\\:%?#\n\t")
            or any(part in {"", ".", ".."} for part in value.split("/"))
            or is_credential_adjacent(Path(value))
        ):
            raise ValueError("Queue question sources need vault-relative paths.")
        return value


class QuestionAnswer(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    choice: ChoiceId | Literal[""] = ""
    comment: Annotated[str, Field(max_length=2000)] = ""

    @field_validator("comment")
    @classmethod
    def _clean_comment(cls, value: str) -> str:
        cleaned = _clean_text(value)
        if len(cleaned) > 2000:
            raise ValueError("Queue answer is too long.")
        return cleaned

    @model_validator(mode="after")
    def _nonempty(self) -> QuestionAnswer:
        if not self.choice and not self.comment:
            raise ValueError("A choice or comment is required.")
        return self


class QueueQuestion(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    id: QuestionId
    revision: QuestionRevision = 1
    question: Annotated[str, Field(min_length=1, max_length=2000)]
    choices: tuple[QuestionChoice, ...] = Field(default=(), max_length=8)
    sources: tuple[QuestionSource, ...] = Field(default=(), max_length=8)
    item_id: Annotated[str, Field(max_length=128)] | None = None
    status: Literal["open", "answered"] = "open"
    answer: QuestionAnswer | None = None

    @field_validator("question")
    @classmethod
    def _clean_question(cls, value: str) -> str:
        cleaned = _clean_text(value)
        if not cleaned or len(cleaned) > 2000:
            raise ValueError("Invalid Queue question text.")
        return cleaned

    @model_validator(mode="after")
    def _valid_record(self) -> QueueQuestion:
        choice_ids = {choice.id for choice in self.choices}
        if len(choice_ids) != len(self.choices) or len({source.path for source in self.sources}) != len(self.sources):
            raise ValueError("Queue question choices and source paths must be unique.")
        if self.item_id is not None and not is_line_id(self.item_id):
            raise ValueError("Invalid Unsure line ID.")
        if self.answer is None:
            if self.revision != 1 or self.status != "open":
                raise ValueError("Invalid open Queue question.")
        elif (
            self.revision != 2 or self.status != "answered"
            or (self.answer.choice and self.answer.choice not in choice_ids)
        ):
            raise ValueError("Invalid answered Queue question.")
        return self


class StoredQueueQuestion(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    schema_version: Literal[1] = 1
    workspace_lifetime_id: str
    question: QueueQuestion


class QuestionConflict(ReviewConflict):
    def __init__(self, current: QueueQuestion, *, binding_changed: bool = False) -> None:
        message = "The linked Unsure line changed." if binding_changed else "The Queue question changed. Refresh and try again."
        super().__init__(message)
        self.current = current
        self.binding_changed = binding_changed
