"""Browser-owned staging and review of managed Memory Queue proposals."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from functools import partial
from datetime import UTC, datetime
from pathlib import Path
from threading import Event
from typing import TYPE_CHECKING, Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field
from starlette.requests import Request
from starlette.responses import JSONResponse

from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.memory_queue_apply import NoteApplicationConflict, create_managed_note
from ciao.memory_queue_capture import Capture, SourceRef, visible_proposal
from ciao.memory_queue_conversation import pair_replies
from ciao.memory_queue_drafting import automatic_providers, last_check
from ciao.memory_queue_external_care import read_external_care
from ciao.memory_queue_intake import registered_queue, registered_queue_or_none
from ciao.memory_queue_question import QuestionAnswer, QuestionConflict, QuestionId, QuestionRevision, QueueQuestion
from ciao.memory_queue_review import NOTE_TITLE_CHARS, STATEMENT_CHARS, ReviewConflict
from ciao.schedules import CARE_SCHEDULE_BASE_ID, system_schedule_id
from ciao.task_board import TaskBoardError, TaskBoardStore
from ciao.unsure_list import UnsureError, is_line_id
from ciao.web.routes_api import host_browser_request
from ciao.web.transcript_service import read_archived_transcript
from ciao.workspaces import WorkspaceRegistryBusy, WorkspaceRegistryConflict

if TYPE_CHECKING:
    from ciao.web.project_chats import ProjectChatManager

_HEADERS = {"Cache-Control": "no-store"}
_READ_RETRY_SECONDS = (0.02, 0.05, 0.1, 0.2, 0.4, 0.8)


class _Stage(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    action: Literal["stage"]
    capture_id: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
    statement: Annotated[str, Field(min_length=1, max_length=STATEMENT_CHARS)]


class _Discard(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    action: Literal["discard"]
    capture_id: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


class _ReadLinked(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    action: Literal["read_linked"]
    capture_id: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


class _Decision(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    action: Literal["approve", "dismiss", "reopen"]
    proposal_id: Annotated[str, Field(pattern=r"^[0-9a-f]{64}:[0-7]$")]
    revision: Annotated[int, Field(ge=1)]


class _CreateNote(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    action: Literal["create_note"]
    proposal_id: Annotated[str, Field(pattern=r"^[0-9a-f]{64}:[0-7]$")]
    revision: Annotated[int, Field(ge=1)]
    title: Annotated[str, Field(min_length=1, max_length=NOTE_TITLE_CHARS)]
    body: Annotated[str, Field(min_length=1, max_length=STATEMENT_CHARS)]


class _AnswerQuestion(QuestionAnswer):
    action: Literal["answer_question"]
    question_id: QuestionId
    revision: QuestionRevision


_Change = _Stage | _Discard | _Decision | _CreateNote | _ReadLinked | _AnswerQuestion


def _source(source: SourceRef) -> dict[str, str | None]:
    return {
        "kind": source.kind, "source_id": source.source_id, "event_id": source.event_id,
        "chat_id": source.chat_id, "group_id": source.group_id,
    }


def _question(row: QueueQuestion, current_bindings: set[str]) -> dict:
    payload = row.model_dump(mode="json")
    if row.item_id is not None:
        payload["binding_current"] = row.item_id in current_bindings
    return payload


def _source_names(
    manager: ProjectChatManager, config: CiaoConfig, workspace: str, source: SourceRef,
) -> tuple[str | None, str | None]:
    """The source's current title and project, resolved now rather than stored."""
    def project_title(project_id: str) -> str | None:
        project = manager.get_project(project_id)
        return project.name if project is not None and project.workspace == workspace else None

    if source.kind == "chat_archive" and source.chat_id is not None:
        chat = manager.get_chat(source.chat_id)
        project = project_title(chat.project_id) if chat is not None else None
        return (chat.title, project) if chat is not None and project is not None else (None, None)
    if source.kind == "project_closure":
        return project_title(source.source_id), None
    if source.kind == "task_completion":
        try:
            record = TaskBoardStore(
                workspace=workspace, runtime_dir=Path(config.state_path).parent, clock=lambda: datetime.now(UTC),
                vault_root=config.workspace_vault_root(workspace),
            ).get(source.source_id).record
        except (TaskBoardError, OSError, ValueError):
            return None, None
        return record.title, project_title(record.project_id) if record.project_id else None
    return None, None  # A linked note's location stays private until it is read.


def _excerpt(
    manager: ProjectChatManager | None, config: CiaoConfig, workspace: str, row: Capture, providers: frozenset[str], unreachable: set[str],
) -> dict:
    source, route = row.source, row.route
    capture_id = source.capture_id
    title, project = _source_names(manager, config, workspace, source) if manager is not None else (None, None)
    messages = None
    if manager is not None and source.kind == "chat_archive" and source.chat_id is not None and title is not None:
        transcript = read_archived_transcript(manager, workspace, source.chat_id)
        messages = pair_replies(row.evidence, transcript) if transcript else None
    reason = None
    if route is None:
        reason = "linked"
    elif route.provider not in providers:
        reason = "disabled" if route.provider in config.disabled_providers else "unsupported"
    return {
        "id": capture_id, "kind": source.kind, "evidence": row.evidence, "title": title, "project": project,
        "chat_id": source.chat_id if messages else None,
        "captured_at": row.evidence_observed_at.isoformat() if row.evidence_observed_at else None,
        "messages": [{"reply": item.reply, "text": item.text} for item in messages] if messages else None,
        "check": "manual" if reason else "retrying" if capture_id in unreachable else "automatic",
        "check_reason": reason, "provider": route.provider if route is not None else None,
    }


def _activity_request(
    config: CiaoConfig, workspace: WorkspaceConfig, manager: ProjectChatManager | None, after: str,
) -> dict:
    providers = automatic_providers(config)
    with registered_queue(config, workspace) as store:
        rows, next_after, totals = store.activity_page(providers, after)
    # Titles, transcripts and the run log are read after both locks are released.
    schedules = getattr(manager, "schedule_store", None)
    care = schedules.get(system_schedule_id(CARE_SCHEDULE_BASE_ID, workspace.name)) if schedules is not None else None
    run = last_check(workspace.name)
    extra = run["extra"] if run is not None else {}
    unreachable = set(extra.get("unreachable") or ())
    return {
        "workspace": workspace.name, "next_after": next_after,
        "manual": totals.manual, "waiting": totals.waiting, "history": totals.history,
        "care_paused": care is not None and not care.enabled,
        "last_check": {
            "at": run.get("ended_at"), "checked": extra.get("checked", 0),
            "with_suggestions": extra.get("with_suggestions", 0),
        } if run is not None and run.get("status") == "ok" else None,
        "captures": [_excerpt(manager, config, workspace.name, row, providers, unreachable) for row in rows],
    }


def _queue_request(
    config: CiaoConfig, workspace: WorkspaceConfig, after: str, questions_after: str | None,
    question_id: str | None, question_item_id: str | None, change: _Change | None,
    allowed: Callable[[], bool], on_host: bool, summary: bool, actionable: bool, history: bool,
) -> dict | JSONResponse:
    if question_item_id is not None:
        if question_id is not None or not is_line_id(question_item_id):
            raise ValueError("Invalid exact question lookup.")
        with registered_queue_or_none(config, workspace) as store:
            bound = store.question_for_item(question_item_id, current_only=True) if store is not None else None
            return {
                "workspace": workspace.name, "next_after": None, "next_questions_after": None,
                "note_creation_on_host": on_host, "captures": [], "proposals": [],
                "questions": [_question(bound, {question_item_id})] if bound is not None else [],
            }
    with registered_queue(config, workspace) as store:
        if isinstance(change, _ReadLinked):
            if not allowed():
                raise ReviewConflict("Linked Queue review is paused.")
            with store.read_linked(change.capture_id, partial(read_external_care, config, workspace)) as excerpt:
                if not allowed():
                    raise ReviewConflict("Linked Queue review is paused.")
                # Serialize within the synchronous authority and revision guard.
                return JSONResponse({"id": change.capture_id, "excerpt": excerpt}, headers=_HEADERS)
        if isinstance(change, _Discard):
            store.discard_capture(change.capture_id)
            return {"id": change.capture_id, "status": "discarded"}
        if isinstance(change, _AnswerQuestion):
            try:
                row = store.answer_question(
                    change.question_id, expected_revision=change.revision, choice=change.choice, comment=change.comment,
                )
            except QuestionConflict as exc:
                bindings = set() if exc.binding_changed else store.current_question_bindings([exc.current])
                return JSONResponse({
                    "error": str(exc), "code": "unsure_line_changed" if exc.binding_changed else "question_conflict",
                    "question": _question(exc.current, bindings),
                }, status_code=409, headers=_HEADERS)
            return _question(row, store.current_question_bindings([row]))
        elif isinstance(change, _Stage):
            proposal = store.stage_from_capture(
                change.capture_id, change.statement, read_external=partial(read_external_care, config, workspace),
            )
        elif isinstance(change, _Decision):
            proposal = store.review(change.proposal_id, expected_revision=change.revision, action=change.action)
        elif isinstance(change, _CreateNote):
            proposal = create_managed_note(
                config, workspace.name, store, change.proposal_id, revision=change.revision,
                title=change.title, body=change.body, allowed=allowed,
            )
            assert proposal.application is not None
            return {
                "id": proposal.id, "revision": proposal.revision, "status": proposal.status, "outcome": proposal.outcome,
                "operation_id": proposal.application.operation_id, "note_path": proposal.application.filename,
                "undo_supported": False,
            }
        else:
            if question_id is None:
                if after and questions_after is not None:
                    raise ValueError("Review and question cursors must be requested separately.")
                questions, next_questions_after = store.question_page(questions_after or "") if not after else ([], None)
                if summary:
                    count, next_after = store.actionable_count(after) if questions_after is None else (0, None)
                    bindings = store.current_question_bindings(questions)
                    return {
                        "workspace": workspace.name, "actionable_proposals": count, "next_after": next_after,
                        "next_questions_after": next_questions_after,
                        "questions": [_question(row, bindings) for row in questions],
                    }
                rows, next_after = (
                    store.review_page(after, actionable=actionable, history=history)
                    if questions_after is None else ([], None)
                )
            else:
                rows, next_after = [], None
                questions, next_questions_after = [store.read_question(question_id)], None
            bindings = store.current_question_bindings(questions)
            return {
                "workspace": workspace.name, "next_after": next_after,
                "next_questions_after": next_questions_after,
                "note_creation_on_host": on_host,
                "questions": [_question(row, bindings) for row in questions],
                "captures": [
                    {**_source(row.source), "id": row.source.capture_id, "evidence": row.evidence}
                    for row in rows if row.status == "ready"
                ],
                "proposals": [
                    {
                        **_source(row.source), "id": item.id, "statement": item.statement,
                        "status": item.status, "revision": item.revision, "evidence_ids": item.evidence_ids,
                        "outcome": item.outcome, "basis": item.basis,
                        "application_title": item.application.title
                        if item.application is not None and item.outcome != "applied" else None,
                        "note_path": item.application.filename
                        if item.outcome == "applied" and item.application is not None else None,
                        "care_review": item.care_review.result if item.care_review is not None else None,
                    }
                    for row in rows for item in row.proposals
                    if visible_proposal(item)
                ],
            }
        return {"id": proposal.id, "revision": proposal.revision, "status": proposal.status, "outcome": proposal.outcome}


async def managed_memory_queue(request: Request) -> JSONResponse:
    config = request.app.state.config
    question_id = request.query_params.get("question_id") if request.method in {"GET", "HEAD"} else None
    question_item_id = request.query_params.get("question_item_id") if request.method in {"GET", "HEAD"} else None
    workspace = config.workspace(request.query_params.get("workspace", ""))
    if workspace is None:
        if question_id is not None or question_item_id is not None:
            return _not_found()
        return JSONResponse({"error": "A registered workspace is required."}, status_code=400, headers=_HEADERS)
    change: _Change | None = None
    cancelled = Event()
    manager = getattr(request.app.state, "project_chat_manager", None)
    on_host = host_browser_request(request)

    payload: dict | JSONResponse

    def allowed() -> bool:
        return (
            not cancelled.is_set()
            and not getattr(config, "bootstrap_mode", False)
            and not getattr(manager, "restart_draining", False)
        )

    try:
        if request.method == "POST":
            body = await request.json()
            action = body.get("action") if isinstance(body, dict) else None
            if action == "stage":
                change = _Stage.model_validate(body)
            elif action == "read_linked":
                change = _ReadLinked.model_validate(body)
            elif action == "discard":
                change = _Discard.model_validate(body)
            elif action == "answer_question":
                change = _AnswerQuestion.model_validate(body)
            elif action == "create_note":
                if not on_host:
                    return JSONResponse(
                        {"error": "Create or check this note from the device running Ciaobot."},
                        status_code=403, headers=_HEADERS,
                    )
                change = _CreateNote.model_validate(body)
            else:
                change = _Decision.model_validate(body)
        # Unsure and Captured activity can mount together. Wait outside the
        # worker pool for a busy registry; each attempt revalidates the workspace.
        delays = iter(_READ_RETRY_SECONDS)
        while True:
            try:
                if request.method == "GET" and request.query_params.get("activity") == "1":
                    payload = await asyncio.to_thread(
                        _activity_request, config, workspace, manager, request.query_params.get("after", ""),
                    )
                    break
                payload = await asyncio.to_thread(
                    _queue_request, config, workspace, request.query_params.get("after", ""),
                    request.query_params.get("questions_after"), question_id, question_item_id, change, allowed, on_host,
                    request.query_params.get("summary") == "1", request.query_params.get("actionable") == "1",
                    request.query_params.get("history") == "1",
                )
                break
            except WorkspaceRegistryBusy:
                if request.method != "GET":
                    raise
                delay = next(delays, None)
                if delay is None:
                    return JSONResponse({"error": "The Queue is busy. Try again shortly."}, status_code=503, headers=_HEADERS)
                await asyncio.sleep(delay)
    except asyncio.CancelledError:
        cancelled.set()
        raise
    except FileNotFoundError:
        return _not_found()
    except NoteApplicationConflict as exc:
        return JSONResponse({"error": str(exc)}, status_code=409, headers=_HEADERS)
    except (ReviewConflict, WorkspaceRegistryConflict):
        return JSONResponse({"error": "The Queue changed. Refresh and try again."}, status_code=409, headers=_HEADERS)
    except (ValueError, RecursionError):
        return JSONResponse({"error": "Invalid Queue request."}, status_code=400, headers=_HEADERS)
    except (OSError, UnsureError):
        if isinstance(change, _CreateNote):
            return JSONResponse(
                {"error": "Publication could not be confirmed. Retry with the same title to check the saved operation."},
                status_code=503, headers=_HEADERS,
            )
        return JSONResponse({"error": "The Queue is unavailable."}, status_code=503, headers=_HEADERS)
    return payload if isinstance(payload, JSONResponse) else JSONResponse(payload, headers=_HEADERS)


def _not_found() -> JSONResponse:
    return JSONResponse({"error": "Queue item not found."}, status_code=404, headers=_HEADERS)
