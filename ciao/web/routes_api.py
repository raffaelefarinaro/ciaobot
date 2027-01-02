"""REST API routes for the PWA."""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import errno
import functools
import gzip
import hashlib
import hmac
import html
import json
import logging
import math
import os
import posixpath
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unicodedata
from collections import defaultdict, OrderedDict
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, UTC
from pathlib import Path
from stat import S_ISDIR, S_ISLNK, S_ISREG
from typing import TYPE_CHECKING, Any, BinaryIO, Callable, Iterable, Iterator, cast

# Imported lazily inside the handlers (see `_housekeeping_context`); only
# the annotations need the name at module scope.
if TYPE_CHECKING:
    from ciao.memory_audit import EntryVerdict
    from ciao.note_entries import EntryDocument
    from ciao import operator_actions

from urllib.parse import parse_qsl, quote, urlsplit
from uuid import UUID
from zoneinfo import ZoneInfo

from starlette.datastructures import QueryParams
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response, StreamingResponse
from starlette.types import Receive, Scope, Send

from ciao.claude_trim import catalog_payload
from ciao.git_proc import EXACT_BYTES
from ciao.os_support.media_types import guess_type as guess_media_type
from ciao import host_terminal
from ciao import shared_brain
from ciao.brain_management import StarterConflict, setup_state
from ciao.brain_review import Proposal, Reviews, revision as _shared_brains_revision
from ciao import service_backend
from ciao import backup_service
from ciao import entity_types
from ciao import provider_registry
from ciao import repo_link
from ciao.repo_location import resolve_chat_location
from ciao.git_mutation import RepositoryBusyError, ensure_mutable, repository_mutation
from ciao.jsonio import loads_untrusted, write_private_text
from ciao.file_kernel import QueueLockError
from ciao.skill_proposals import ProposalConflict, decide_proposal, read_exact_proposal, read_legacy_review, read_proposals
from ciao.unsure_list import UnsureError, discussion_findings, discussion_scope, discussion_token, change_line, read_list, restore_line, is_line_id as is_unsure_line_id
from ciao.os_support.child_env import child_env
from ciao.port_in_use import BIND_PHASE
from ciao.web.auth import (
    LOOPBACK_HOST_NAMES,
    _localhost_request,
    _same_origin,
    _state_change_origin_allowed,
    _setup_finish_origin_allowed,
    _setup_finish_refusal,
    is_loopback_client,
)
from ciao.web.heif_images import HEIF_EXTENSIONS, HEIF_TOO_LARGE, HeifNotConverted
from ciao.config import CLAUDE_MODELS, MAX_IMAGE_SIZE_BYTES, CiaoConfig, SharedBrainLink, image_too_large_message, RESTART_EXIT_CODE, WorkspaceConfig, registered_workspace_name, shared_brain_row
from ciao.model_tiers import MAX_MODEL_ID_CHARS
from ciao.models import THINKING_LEVELS, ChatContext
from ciao.workspaces import (
    WORKSPACE_NAME_RE,
    WorkspaceRegistryConflict,
    agent_root_for,
    persist_workspaces,
    run_while_claimed,
    workspace_from_request,
    workspace_provider_options,
    workspace_to_dict,
)
# Kept as an alias: several call sites predate the shared module.
_WORKSPACE_NAME_RE = WORKSPACE_NAME_RE
from ciao.core_prompt import durable_memory_guide_path, managed_mcp_core
from ciao.care_report import (
    GUIDE_PATH as CARE_GUIDE_PATH,
    LEGACY_STEP_FILES as LEGACY_CARE_STEP_FILES,
    REPORT_RELATIVE_PATH as CARE_REPORT_PATH,
    STEP_FILES as CARE_STEP_FILES,
    UNSURE_RELATIVE_PATH as CARE_UNSURE_PATH,
    read_care_report,
)
from ciao.changes_feed import UNDO_LOG_RELATIVE, read_changes
from ciao.memory_queue_apply import managed_note_receipts
from ciao.memory_queue_capture import CaptureStore
from ciao.memory_queue_intake import registered_queue_or_none
from ciao.provider_service import capabilities_for, supported_providers
from ciao.subprocess_step import run_step
from ciao.schedule_command import normalize_schedule_command
from ciao.schedules import (
    CARE_SCHEDULE_BASE_ID,
    DEFAULT_INTERVAL_MINUTES,
    DEFAULT_TIMEZONE,
    FREQUENCIES,
    INTERVAL_FREQUENCY,
    ScheduleConflict,
    ScheduleDraftUnavailable,
    ScheduleEntry,
    ScheduleNotFound,
    ScheduleStoreCorrupt,
    compute_last_expected_run,
    compute_next_run,
    is_care_schedule_id,
    is_interval,
    normalize_archive_policy,
    normalize_days_of_week,
    normalize_interval_minutes,
    publish_automations_changed,
    run_failed_since,
    stamp_fallback_project,
    system_schedule_id,
    wall_clock_time_error,
    wall_clock_time_value_error,
    normalize_system_schedule_update,
    was_dispatched_since,
)
from ciao.setup_status import provider_connection_status, setup_status
from ciao.cli import _auth_command_for_provider
from ciao.skills_inventory import build_skill_inventory
from ciao.vault_index import (
    Entry,
    _build_graph,
    canonical_type,
    filter_entries,
    scan_targets,
    scan_vault,
    strip_references,
    write_vocabulary_file,
)
from ciao.vault_lint import EXCLUDE_DIRS, _links_in
from ciao.async_reads import run_read
from ciao.web.memory_pass import (
    MemoryProjectRefused,
    is_memory_pass_chat,
    is_memory_pass_project,
)
from ciao.web.project_chats import (
    MAX_SEND_IDS_PER_TURN,
    _ALLOWED_IMAGE_EXTENSIONS,
    ChatPinConflictError,
    ChatTurnClosingError,
    ChatInfo,
    ProjectChatManager,
    ProjectOrderError,
    RecoveryLifecycleConflict,
    RecoveryRequestConflict,
    RecoveryRequestChatNotFound,
    RecoveryOutcomeUnknown,
)
from ciao.web.routes_helpers import (
    _allowed_roots,
    _commit_and_push,
    _git_pull_with_retry,
    _resolve_workspace_path,
)
# The proposal queue's domain logic (scanning, rewriting, promotion) lives in
# its own module; the handlers below keep request parsing and response mapping.
# Imported as a module, not by name, so a test can patch one helper and have the
# handlers see the patch.
from ciao.web import request_limits
# Same arrangement for the chat workflow's domain rules (upload policy, handover
# trimming, title derivation, scheduled-run grading), which ProjectChatManager
# and these handlers share.
from ciao.web import chat_service
# And again for the transcript read path: everything that turns a provider's
# stored messages into the rows the PWA renders. The handlers below keep the
# query params, the pagination envelope and the part cache.
from ciao.web import conversation_log, transcript_service

logger = logging.getLogger(__name__)

_UPLOAD_READ_CHUNK_BYTES = 1024 * 1024


async def _read_upload_limited(upload, max_bytes: int, too_large: str = "file too large") -> bytes:
    """Read an UploadFile while buffering at most its size cap plus one byte.

    Starlette spools multipart files, but ``UploadFile.read()`` without a size
    copies the complete file into memory. Read at most one byte beyond the cap
    so oversized uploads are rejected before that unbounded allocation.
    """
    if max_bytes < 0:
        raise ValueError("invalid upload size limit")
    data = bytearray()
    while True:
        read_size = min(_UPLOAD_READ_CHUNK_BYTES, max_bytes + 1 - len(data))
        chunk = await upload.read(read_size)
        if not chunk:
            return bytes(data)
        data.extend(chunk)
        if len(data) > max_bytes:
            raise ValueError(too_large)


def _known_workspace_names(pcm: object) -> set[str]:
    config = getattr(pcm, "_config", None)
    workspace_names = getattr(config, "workspace_names", None)
    if callable(workspace_names):
        names = {str(name) for name in workspace_names() if str(name)}
        if names:
            return names
    return {"personal", "work"}


def _workspace_provider_options(config) -> list[dict[str, str]]:
    return workspace_provider_options(config)


# ── Auth ────────────────────────────────────────────────────────────────
# Auth handlers live in routes_auth.py; app.py imports them from there.


# ── Projects ─────────────────────────────────────────────────────────────


async def list_workspaces(request: Request) -> JSONResponse:
    """Return configured logical workspaces for the PWA sidebar."""
    config = request.app.state.config
    return JSONResponse(_workspaces_payload(config))


def _workspace_to_dict(workspace: WorkspaceConfig, config) -> dict:
    return workspace_to_dict(workspace, config)


def _workspaces_payload(config) -> dict:
    workspaces = [_workspace_to_dict(workspace, config) for workspace in config.workspaces.values()]
    return {
        "workspaces": workspaces,
        "active": workspaces[0]["name"] if workspaces else None,
        # The workspace that cannot be archived; the PWA hides its Archive
        # button rather than offering an action the server refuses.
        "primary": config.primary_workspace() or None,
        "provider_options": _workspace_provider_options(config),
        # Catalog the Settings trim card renders; engine-owned so the PWA never restates defaults.
        "claude_trim_options": catalog_payload(),
    }


def _workspace_from_request(
    data: dict,
    *,
    config,
    existing: WorkspaceConfig | None = None,
) -> WorkspaceConfig:
    return workspace_from_request(data, config=config, existing=existing)


def _persist_workspaces(config, candidate_workspaces=None, *, owner=None) -> None:
    persist_workspaces(config, candidate_workspaces, owner=owner)


def _workspace_registry_snapshot(config) -> tuple[tuple[str, dict[str, Any]], ...]:
    """Comparable snapshot for detecting registry edits across claim awaits."""
    return tuple(
        (
            name,
            {
                key: value
                for key, value in dataclasses.asdict(workspace).items()
                if not key.startswith("_")
            },
        )
        for name, workspace in config.workspaces.items()
    )


def _refresh_project_manager_workspaces(request: Request) -> None:
    pcm = getattr(request.app.state, "project_chat_manager", None)
    refresh = getattr(pcm, "refresh_workspaces", None)
    if callable(refresh):
        refresh()


def _rename_schedule_store(request: Request) -> Any:
    """The schedule store a workspace rename rewrites.

    The live manager's store when the app has one, else a store on the same
    file: the store is stateless and re-reads under its locks, so both spell
    the same rows.
    """
    from ciao.schedules import ScheduleStore  # noqa: PLC0415

    manager = _schedule_manager(request)
    if manager is not None:
        inner = getattr(manager, "_store", None)
        return inner if inner is not None else manager
    config = request.app.state.config
    return ScheduleStore(Path(config.state_path).parent)


def _rename_webhook_store(request: Request) -> Any:
    from ciao.web.routes_webhooks import webhook_store  # noqa: PLC0415

    return webhook_store(request.app.state.config)


async def _workspace_from_request_async(
    data: dict, *, config, existing: WorkspaceConfig | None = None
) -> WorkspaceConfig:
    """``_workspace_from_request`` off the event loop when it resolves shared brains.

    Resolving a new folder runs git (several short subprocesses per row), which
    must not freeze every other request while it runs.
    """
    if "shared_brains" in data:
        return await run_while_claimed(_workspace_from_request, data, config=config, existing=existing)
    return _workspace_from_request(data, config=config, existing=existing)


def _brain_reviews(request: Request) -> Reviews:
    service = getattr(request.app.state, "mcp_service", None)
    plane = getattr(service, "control_plane", None)
    if plane is None or plane.config is not request.app.state.config:
        raise ValueError("Missing review")
    reviews: Reviews = plane.brain_reviews
    return reviews


def _review_projects(request: Request, proposal: Proposal) -> None:
    if proposal.action == "brain_unlink" or (proposal.action == "brain_scope" and not proposal.enabled):
        return
    if not set(proposal.project_ids).issubset(
        p.project_id for p in request.app.state.project_chat_manager.list_projects(proposal.workspace)
        if p.workspace == proposal.workspace
    ):
        raise ValueError("Project unavailable")


_SHARED_BRAINS_CHANGED = "Shared brains changed. Review the refreshed list and try again."
_STARTER_CONFLICT = "This folder contains other files or changed starters. Keep them and choose a new empty folder."
_STARTER_RETRY = ("Setup stopped. Check whether the brain is linked. If it is missing, request a new create "
                  "review for the same path. Only unchanged starter files can be resumed.")


async def workspace_shared_brains(request: Request) -> JSONResponse:
    """Live state of each brain the workspace registers."""
    config = request.app.state.config
    workspace = config.workspace(str(request.path_params.get("name", "")))
    if workspace is None:
        return JSONResponse({"error": "unknown workspace"}, status_code=404)
    if "review" in request.query_params:
        from ciao.fts_search import ConnectedWorkspaceChanged

        try:
            reviews = _brain_reviews(request)
            key = request.query_params["review"]
            proposal = reviews.pending[key]
            proposal.rows(workspace)
            _review_projects(request, proposal)
            pin = await asyncio.to_thread(proposal.inspect, config, workspace)
            if reviews.pending.get(key) is not proposal or config.workspace(workspace.name) is not workspace:
                raise ValueError("Review expired")
            confirmation = secrets.token_hex(32)
            reviews.confirmations[key] = (confirmation, pin)
            return JSONResponse({
                "workspace": workspace.name, "action": proposal.action, "brain": proposal.brain,
                "path": proposal.path, "enabled": proposal.enabled, "project_ids": proposal.project_ids,
                "audience": proposal.audience, **proposal.public._asdict(),
                "confirmation": confirmation,
            }, headers={"Cache-Control": "no-store"})
        except StarterConflict:
            return JSONResponse({"error": _STARTER_CONFLICT}, status_code=409)
        except (KeyError, ValueError, OSError, ConnectedWorkspaceChanged):
            return JSONResponse({"error": "Review expired or folder unavailable. Check the path and request a new review."},
                                status_code=409)
    revision = _shared_brains_revision(workspace)

    def inspect(link: SharedBrainLink) -> dict[str, Any]:
        state = shared_brain.brain_state(link, config, workspace.name)
        usable = link.enabled and not state["problem"]
        return {**state, "setup": setup_state(config, workspace, link) if usable else ""}

    states = [await asyncio.to_thread(inspect, link) for link in list(workspace.shared_brains)]
    return JSONResponse({"shared_brains": states, "revision": revision}, headers={"Cache-Control": "no-store"})


async def workspace_shared_brain_folders(request: Request) -> JSONResponse:
    """Browse the engine host from the signed-in Shared brains picker."""
    response = await asyncio.to_thread(_dir_listing_response, request, exact=True)
    response.headers["Cache-Control"] = "no-store"
    return response


async def workspace_shared_brain_preview(request: Request) -> JSONResponse:
    """Review a folder without adding it or fetching anything."""
    config = request.app.state.config
    workspace = config.workspace(str(request.path_params.get("name", "")))
    if workspace is None or request.query_params.get("revision") != _shared_brains_revision(workspace):
        return JSONResponse({"error": _SHARED_BRAINS_CHANGED}, status_code=409)
    try:
        result = await asyncio.to_thread(
            shared_brain.preview_link, config, request.query_params.get("path", ""), list(workspace.shared_brains),
        )
    except (ValueError, OSError) as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


def _registry_conflicts(handler):
    from functools import wraps
    from ciao.workspace_archive import WorkspaceArchiveError

    @wraps(handler)
    async def wrapped(request):
        try:
            return await handler(request)
        except WorkspaceRegistryConflict as exc:
            return JSONResponse({"error": str(exc)}, status_code=409)
        except WorkspaceArchiveError as exc:
            return JSONResponse({"error": exc.message}, status_code=exc.status)
    return wrapped


@_registry_conflicts
async def upsert_workspace_setting(request: Request) -> JSONResponse:
    config = request.app.state.config
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse({"error": "invalid JSON"}, status_code=400)
    if not isinstance(body, dict):
        return JSONResponse({"error": "expected an object"}, status_code=400)
    route_name = request.path_params.get("name")
    proposal: Proposal | None = None
    pin = ""
    if "brain_review" in body:
        try:
            if (request.method != "PATCH" or not route_name or set(body) != {"brain_review", "confirmation"}
                    or not all(isinstance(v, str) for v in body.values())):
                raise ValueError("Invalid confirmation")
            reviewed_workspace = config.workspace(route_name)
            if reviewed_workspace is None:
                raise ValueError("Unknown workspace")
            proposal, pin = _brain_reviews(request).confirm(body["brain_review"], body["confirmation"])
            body = {"shared_brains_if": proposal.revision, "shared_brains": proposal.rows(reviewed_workspace)}
        except (KeyError, ValueError, TypeError):
            return JSONResponse({"error": _SHARED_BRAINS_CHANGED}, status_code=409)
    requested = str(body.get("name") or "").strip() if route_name else ""
    conditional = "shared_brains_if" in body
    if conditional and (
        request.method != "PATCH" or not route_name or "shared_brains" not in body
        or not isinstance(body["shared_brains_if"], str)
    ):
        return JSONResponse({"error": "A shared brain revision requires a workspace PATCH with links"}, status_code=400)
    if route_name:
        body = {**body, "name": route_name}
    # Serialized with archive and restore; see ``_workspace_archive_lock``.
    async with _workspace_archive_lock(request):
        renamed: dict[str, str] | None = None
        from ciao.workspace_rename import WorkspaceRenameBusy, preview_renamed_config, rename_workspace
        renaming = bool(route_name and requested and requested != route_name)
        from ciao.workspaces import workspace_registry_lock  # noqa: PLC0415

        from ciao.config import SHARED_BRAIN_SETTINGS
        from ciao.workspaces import check_requested_brain_kinds, requested_brain_rows

        requested_rows = []
        if "shared_brains" in body:
            try:
                requested_rows = requested_brain_rows(body["shared_brains"])
                if proposal is not None and requested_rows != proposal.rows(reviewed_workspace):
                    raise ValueError("Reviewed paths changed")
            except (ValueError, OSError) as exc:
                return JSONResponse({"error": str(exc)}, status_code=400)
            if not conditional and any(
                "sync_approval" in row or any(key in row for key in SHARED_BRAIN_SETTINGS)
                for row in requested_rows
            ):
                return JSONResponse({"error": "Shared brain settings require a shared brain revision"}, status_code=400)
            body = {**body, "shared_brains": requested_rows}

        while True:
            with workspace_registry_lock(config):
                previous_workspaces = dict(config.workspaces)
                registry_snapshot = _workspace_registry_snapshot(config)
                existing = config.workspace(str(body.get("name", "")).strip())
                if conditional and (existing is None or renaming):
                    raise WorkspaceRegistryConflict(_SHARED_BRAINS_CHANGED)
            editing = existing
            if renaming:
                if existing is None:
                    return JSONResponse({"error": f"unknown workspace '{route_name}'"}, status_code=400)
                editing = preview_renamed_config(existing, old=str(route_name), new=requested)
            existing_links = getattr(existing, "shared_brains", [])
            paths = {row["path"] for row in requested_rows}
            if renaming or "shared_brains" in body:
                paths.update(os.path.realpath(link.path) for link in existing_links)
            async with _checkout_claims_for_paths(config, paths), _workspace_registry_claim(config) as registry_owner:
                with workspace_registry_lock(config):
                    if _workspace_registry_snapshot(config) != registry_snapshot:
                        continue
                    if conditional and (
                        existing is None or body["shared_brains_if"] != _shared_brains_revision(existing)
                        or registry_owner.current != getattr(config, "_workspace_registry_bytes", None)
                    ):
                        raise WorkspaceRegistryConflict(_SHARED_BRAINS_CHANGED)
                try:
                    from ciao.fts_search import ConnectedWorkspaceChanged

                    if requested_rows:
                        check_requested_brain_kinds(
                            registry_owner, requested_rows, existing_links, replacing=existing.name if existing else "",
                        )
                    if proposal is not None:
                        assert existing is not None
                        proposal.rows(existing)
                        _review_projects(request, proposal)
                        pin = await run_while_claimed(proposal.inspect, config, existing, create=True, expected=pin)
                    workspace = await _workspace_from_request_async(
                        {**body, "name": requested} if renaming else body, config=config, existing=editing
                    )
                    if proposal is not None:
                        assert existing is not None
                        proposal.verify_candidate(existing, workspace, pin)
                    if any("project_ids" in row for row in requested_rows):
                        prior = {link.path: link.project_ids for link in existing_links}
                        added = {
                            pid for link in workspace.shared_brains for pid in link.project_ids
                            if pid not in prior.get(link.path, ())
                        }
                        if added and not added.issubset(
                            p.project_id for p in request.app.state.project_chat_manager.list_projects(workspace.name)
                            if p.workspace == workspace.name
                        ):
                            raise ValueError("Select projects from this workspace")
                except StarterConflict:
                    return JSONResponse({"error": _STARTER_CONFLICT}, status_code=409)
                except (OSError, ConnectedWorkspaceChanged):
                    if proposal is None:
                        raise
                    return JSONResponse({"error": _SHARED_BRAINS_CHANGED}, status_code=409)
                except ValueError as exc:
                    return JSONResponse({"error": str(exc)}, status_code=400)
                if not renaming and existing is not None and "shared_brains" in body:
                    from ciao.file_kernel import QueueLockError
                    from ciao.fts_search import ConnectedWorkspaceChanged
                    from ciao.memory_queue_external_care import confirm_reenabled_link_cleanup

                    try:
                        await run_while_claimed(
                            confirm_reenabled_link_cleanup, config, registry_owner, existing, workspace,
                        )
                    except (OSError, ValueError, ConnectedWorkspaceChanged, QueueLockError):
                        return JSONResponse(
                            {"error": "Could not clear old linked Queue evidence. The link remains paused."},
                            status_code=503,
                        )
                created = not renaming and workspace.name not in previous_workspaces
                candidate_workspaces = {**previous_workspaces, workspace.name: workspace}
                if proposal is not None:
                    assert existing is not None
                    try:
                        if pin:
                            await run_while_claimed(proposal.inspect, config, existing, expected=pin, initialize=True)
                        proposal.rows(existing)
                        _review_projects(request, proposal)
                    except (StarterConflict, FileExistsError):
                        return JSONResponse({"error": _STARTER_CONFLICT}, status_code=409)
                    except (ValueError, OSError, ConnectedWorkspaceChanged) as exc:
                        if proposal.action == "brain_create":
                            import errno

                            if isinstance(exc, OSError) and exc.errno in {errno.EXDEV, errno.ENOTSUP, errno.ENOSYS}:
                                return JSONResponse({"error": "This volume cannot safely publish starter files. "
                                                      "Choose a local folder on the system volume."}, status_code=409)
                            return JSONResponse({"error": _STARTER_RETRY}, status_code=409)
                        return JSONResponse({"error": _SHARED_BRAINS_CHANGED}, status_code=409)
                with workspace_registry_lock(config):
                    onboarding_target = None
                    if created:
                        # Validate receipt access before mutating the live registry.
                        # Installs without onboarding retain their old save behavior.
                        from ciao.onboarding import read_receipt  # noqa: PLC0415
                        from ciao.onboarding_progress import register_new_workspace  # noqa: PLC0415

                        if read_receipt(Path(config.state_path).parent) is not None:
                            register_new_workspace(config, workspace.name)
                            onboarding_target = {"kind": "workspace", "name": workspace.name}
                    if renaming:
                        try:
                            renamed = rename_workspace(
                                config, old=str(route_name), new=requested, owner=registry_owner,
                                updated=workspace,
                                projects=getattr(request.app.state, "project_chat_manager", None),
                                schedules=_rename_schedule_store(request),
                                webhooks=_rename_webhook_store(request),
                            )
                        except WorkspaceRenameBusy as exc:
                            return JSONResponse({"error": str(exc)}, status_code=409)
                        except ValueError as exc:
                            return JSONResponse({"error": str(exc)}, status_code=400)
                    else:
                        try:
                            _persist_workspaces(config, candidate_workspaces, owner=registry_owner)
                        except (OSError, WorkspaceRegistryConflict):
                            if proposal is not None and proposal.action == "brain_create":
                                return JSONResponse({"error": _STARTER_RETRY}, status_code=409)
                            raise
                        config.workspaces[workspace.name] = workspace
                if not renaming and existing is not None and "shared_brains" in body:
                    from ciao.memory_queue_external_care import revoke_removed_links

                    await run_while_claimed(revoke_removed_links, config, registry_owner, existing, workspace)
                _refresh_project_manager_workspaces(request)
                if created:
                    bootstrapped = await _bootstrap_new_agent_root(config, workspace.name)
            break
        # A newly linked folder gets its first update now, not at the next loop pass.
        linked_before = {link.path for link in getattr(existing, "shared_brains", [])}
        for link in workspace.shared_brains:
            if link.kind == "git" and link.path not in linked_before:
                shared_brain.schedule_update(link, config)
        payload = _workspaces_payload(config)
        if renamed is not None:
            payload["renamed"] = renamed
        if created:
            if onboarding_target is not None:
                payload["onboarding_target"] = onboarding_target
            payload["bootstrapped"] = bootstrapped
        if renamed is not None:
            _publish_workspaces_changed(request, renamed["from"], renamed["to"])
        elif "shared_brains" in body and (
            [shared_brain_row(link) for link in existing_links]
            != [shared_brain_row(link) for link in workspace.shared_brains]
        ):
            _publish_workspaces_changed(request, workspace=workspace.name)
        return JSONResponse(payload, status_code=201 if created else 200)


@_registry_conflicts
async def reorder_workspaces(request: Request) -> JSONResponse:
    """Persist a reordered workspace registry. Body: {"order": [name, ...]}."""
    config = request.app.state.config
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse({"error": "invalid JSON"}, status_code=400)
    order = body.get("order") if isinstance(body, dict) else None
    if not isinstance(order, list) or not all(isinstance(item, str) for item in order):
        return JSONResponse({"error": "order[] is required"}, status_code=400)
    # Under the registry lock, like create/update/archive/restore.
    async with _workspace_archive_lock(request):
        current = list(config.workspaces)
        if len(order) != len(set(order)) or set(order) != set(current):
            return JSONResponse(
                {"error": "order must list every registered workspace exactly once"},
                status_code=400,
            )
        if order != current:
            from ciao.workspaces import workspace_registry_lock  # noqa: PLC0415

            async with contextlib.AsyncExitStack() as claims:
                all_paths = [
                    link.path
                    for workspace in config.workspaces.values()
                    for link in getattr(workspace, "shared_brains", []) or []
                ]
                await claims.enter_async_context(_checkout_claims_for_paths(config, all_paths))
                registry_owner = await claims.enter_async_context(_workspace_registry_claim(config))
                with workspace_registry_lock(config):
                    before = config.primary_workspace()
                    previous = dict(config.workspaces)
                    rebuilt = {name: previous[name] for name in order}
                    config.workspaces.clear()
                    config.workspaces.update(rebuilt)
                    if config.primary_workspace() != before:
                        # Without a workspace named "personal" the first entry is
                        # the main workspace; reorder must not hand it away.
                        config.workspaces.clear()
                        config.workspaces.update(previous)
                        return JSONResponse(
                            {"error": f"'{before}' is the main workspace and stays first"},
                            status_code=409,
                        )
                    try:
                        _persist_workspaces(config, owner=registry_owner)
                    except (OSError, ValueError, WorkspaceRegistryConflict) as exc:
                        config.workspaces.clear()
                        config.workspaces.update(previous)
                        if isinstance(exc, WorkspaceRegistryConflict):
                            raise
                        return JSONResponse(
                            {"error": f"Failed to save the workspace order: {exc}"},
                            status_code=500,
                        )
            _refresh_project_manager_workspaces(request)
            _publish_workspaces_changed(request)
    return JSONResponse(_workspaces_payload(config))


async def _bootstrap_new_agent_root(config, name: str) -> bool:
    """Seed a freshly created workspace's own agent root.

    A new workspace's chats run from
    `<install>/<name>` immediately - but persisting the registry and refreshing
    the manager only creates the General vault document. Nothing seeded
    `CLAUDE.md`/`AGENTS.md`, commands, agents or the skill mirrors, so a chat
    started right after creation ran with NO workspace guide and none of the
    packaged or custom capabilities. The startup task repairs it, but only after
    a restart, which is far too late for the chat the operator just opened.

    Best-effort on purpose: the workspace is already registered and usable by
    the time this runs, so a sync failure is reported rather than unwound. The
    startup task remains the backstop.
    """
    from ciao.sync_skills import sync_workspace_skills

    try:
        root = Path(config.agent_root(name))
    except (AttributeError, ValueError):
        return False
    try:
        # `refresh_upstream=False`: this is a local seeding on a user-facing
        # request, not the periodic upstream regeneration.
        await run_while_claimed(sync_workspace_skills, root, refresh_upstream=False)
    except Exception:  # noqa: BLE001 - creation already succeeded
        logger.exception("Could not seed agent root for new workspace %s", name)
        return False
    return True


def _schedule_manager(request: Request) -> Any:
    return getattr(request.app.state, "schedule_manager", None)


def _publish_automations_changed(request: Request) -> None:
    pcm = getattr(request.app.state, "project_chat_manager", None)
    if pcm is None:
        return
    try:
        from ciao.schedules import publish_automations_changed  # noqa: PLC0415

        publish_automations_changed(pcm)
    except Exception:  # noqa: BLE001 - a missed nudge only delays a refresh
        logger.debug("Could not publish automations_changed", exc_info=True)


def _publish_workspaces_changed(
    request: Request, old: str | None = None, new: str | None = None, *,
    workspace: str | None = None,
) -> None:
    """Tell every open client the workspace registry changed.

    Other tabs and devices only see ``project_*`` frames when a workspace is
    archived or restored; without this their workspace list and active
    workspace stayed stale until a reload. Carries no payload by default:
    clients refetch ``/api/workspaces``. A rename passes the pair, so a
    client can follow the workspace without a second fetch. A shared-brain
    change names its workspace so maps for other workspaces can stay intact.
    Fire-and-forget, like ``schedules_changed``.
    """
    pcm = getattr(request.app.state, "project_chat_manager", None)
    events = getattr(pcm, "events", None)
    if events is None:
        return
    try:
        payload: dict[str, str] = {"type": "workspaces_changed"}
        if old and new:
            payload["from"] = old
            payload["to"] = new
        if workspace:
            payload["workspace"] = workspace
        events.publish(payload)
    except Exception:  # noqa: BLE001 - a missed nudge only delays a refresh
        logger.debug("Could not publish workspaces_changed", exc_info=True)


def _workspace_archive_lock(request: Request) -> asyncio.Lock:
    """One registry change at a time per app: archive, restore, create, update, reorder.

    Without it a double-submitted archive ran twice: the second pass found the
    folder already gone and recorded an empty "archived" copy, or its failed
    rename refreshed the manager while the workspace was still registered and
    recreated the General folder at the old path. Create and update take it
    too: a restore awaits its folder move, and a create for the archived name
    landing in that gap was silently overwritten by the archived settings.
    Kept on ``app.state`` rather
    than at module level so it binds to the app's own event loop.
    """
    lock = getattr(request.app.state, "workspace_archive_lock", None)
    if lock is None:
        lock = asyncio.Lock()
        request.app.state.workspace_archive_lock = lock
    return lock


@contextlib.asynccontextmanager
async def _checkout_claims_for_paths(config: Any, paths: Iterable[str]):
    """Claim each affected shared checkout in the same order as Settings saves."""
    async with contextlib.AsyncExitStack() as claims:
        for path in sorted(set(paths)):
            await claims.enter_async_context(shared_brain._checkout_lock(path))
            await claims.enter_async_context(shared_brain._checkout_claim(path, config))
        yield


@contextlib.asynccontextmanager
async def _workspace_registry_claim(config: Any):
    """Acquire explicit nonblocking runtime registry ownership off-loop."""
    from ciao.workspaces import acquire_workspace_registry

    acquire_task = asyncio.create_task(
        asyncio.to_thread(acquire_workspace_registry, config, blocking=False)
    )
    try:
        owner = await asyncio.shield(acquire_task)
    except asyncio.CancelledError:
        # Keep cancellation from detaching a worker that may already own the fd.
        while not acquire_task.done():
            try:
                await asyncio.shield(acquire_task)
            except asyncio.CancelledError:
                continue
            except Exception:
                break
        if not acquire_task.cancelled() and acquire_task.exception() is None:
            acquire_task.result().close()
        raise
    try:
        from ciao.workspaces import ensure_registry_current
        ensure_registry_current(config)
        yield owner
    finally:
        owner.close()


@contextlib.asynccontextmanager
async def _workspace_checkout_claims(config: Any, workspace_name: str):
    workspace = config.workspace(workspace_name)
    paths = [link.path for link in getattr(workspace, "shared_brains", []) or []]
    async with _checkout_claims_for_paths(config, paths):
        yield


@contextlib.asynccontextmanager
async def _archive_checkout_claims(config: Any, archive_id: str):
    from ciao import workspace_archive  # noqa: PLC0415

    folder = workspace_archive._archive_folder(config, archive_id)
    metadata = workspace_archive._read_metadata(folder)
    if metadata is None:
        raise workspace_archive.WorkspaceArchiveError("archive metadata is unreadable", 409)
    paths = workspace_archive.archive_checkout_paths(config, metadata)
    async with _checkout_claims_for_paths(config, paths):
        yield metadata


@_registry_conflicts
async def archive_workspace_setting(request: Request) -> JSONResponse:
    """Archive a workspace: unregister it and move its folder aside, intact.

    Nothing is merged into another workspace and nothing is deleted - see
    ``ciao/workspace_archive.py``. Order matters: everything that is refused is
    refused before anything changes; schedules are taken and the folder moves
    first, so a failed move changes nothing that cannot be put back; only then
    are the chats archived (irreversible), still while the workspace is
    registered; its webhook verifiers are revoked just after that; the registry
    entry goes last. A failure after the move puts the folder and schedules
    back so the workspace stays registered and the archive can be retried.
    """
    from ciao.fts_search import ConnectedIndexBusy
    from ciao import workspace_archive  # noqa: PLC0415
    from ciao.memory_queue_maintenance import prepare_queue_retirement
    from ciao.web.routes_webhooks import webhook_store  # noqa: PLC0415

    config = request.app.state.config
    name = str(request.path_params.get("name", "")).strip()
    async with _workspace_archive_lock(request), _workspace_checkout_claims(config, name), _workspace_registry_claim(config) as owner:
        try:
            target = workspace_archive.plan_archive(config, name)
            index_sources = config.index_source_roots()
            linked_roots = tuple(Path(link.path) for link in config.workspaces[name].shared_brains)
        except workspace_archive.WorkspaceArchiveError as exc:
            return JSONResponse({"error": exc.message}, status_code=exc.status)

        pcm = getattr(request.app.state, "project_chat_manager", None)
        busy = getattr(pcm, "workspace_busy_chat_ids", None)
        if callable(busy) and busy(name):
            return JSONResponse(
                {
                    "error": (
                        f"a chat in '{name}' is still working; "
                        "let it finish or stop it, then archive the workspace"
                    )
                },
                status_code=409,
            )

        try:
            request.app.state.project_chat_manager.refuse_workspace_teardown(name)
        except RecoveryLifecycleConflict as exc:
            return JSONResponse({"error": str(exc)}, status_code=409)

        try:
            retirement = prepare_queue_retirement(owner, config.workspaces[name])
        except (OSError, ValueError, RecursionError):
            logger.exception("Could not prepare Memory Queue retirement")
            return JSONResponse({"error": "could not prepare workspace queue retirement"}, status_code=500)

        scope = getattr(pcm, "workspace_scope", None)
        project_ids, chat_ids = scope(name) if callable(scope) else (set(), set())

        def _belongs(item: dict) -> bool:
            if item.get("owner_chat_id"):
                # A chat-owned loop ends with its chat, which the removal below
                # archives in the same pass. It is never snapshotted.
                return False
            return (
                str(item.get("workspace") or "") == name
                or str(item.get("web_project_id") or "") in project_ids
                or str(item.get("fallback_project_id") or "") in project_ids
                or str(item.get("web_chat_id") or "") in chat_ids
            )

        counts = getattr(pcm, "workspace_counts", None)
        summary: dict[str, Any] = (
            dict(counts(name)) if callable(counts) else {"projects": 0, "chats": 0}
        )
        manager = _schedule_manager(request)
        take = getattr(manager, "take_user_items", None)
        schedules: list[dict] = take(_belongs) if callable(take) else []
        summary["schedules"] = len(schedules)
        try:
            # On the event loop on purpose: from the busy check above to the
            # chats being archived below there is no await, so no turn can start
            # in this workspace in between. The move is one same-filesystem
            # rename plus two small metadata writes.
            archived = workspace_archive.move_to_archive(
                config, target, schedules=schedules, summary=summary
            )
        except (workspace_archive.WorkspaceArchiveError, OSError) as exc:
            # ``move_to_archive`` leaves the workspace where it was on every
            # failure, so the schedules it took go straight back.
            put_back = getattr(manager, "put_back_user_items", None)
            if callable(put_back) and schedules:
                put_back(schedules)
            if isinstance(exc, workspace_archive.WorkspaceArchiveError):
                return JSONResponse({"error": exc.message}, status_code=exc.status)
            logger.exception("Archiving workspace %s failed", name)
            return JSONResponse(
                {"error": f"could not archive '{name}': {exc}"}, status_code=500
            )

        def _roll_back(failure: str) -> JSONResponse:
            """Leave the workspace registered, with its folder and schedules.

            A step after the move failed while the workspace is still
            registered. Chats already archived stay archived (that part is
            irreversible and was persisted); everything else goes back so the
            archive can simply be retried. The schedules go back even when the
            folder cannot: they belong to a registered workspace, and
            ``archive.json`` keeps its own copy.
            """
            undo_error = ""
            try:
                workspace_archive.undo_move_to_archive(config, target, archived)
            except workspace_archive.WorkspaceArchiveError as undo_exc:
                undo_error = undo_exc.message
            schedules_back = True
            put_back = getattr(manager, "put_back_user_items", None)
            if callable(put_back) and schedules:
                try:
                    put_back(schedules)
                except Exception:  # noqa: BLE001 - archive.json still holds them
                    schedules_back = False
                    logger.exception(
                        "Could not put back the schedules of %s; they remain in %s",
                        name,
                        archived["path"],
                    )
            if not undo_error:
                # ``archive.json`` outlived the folder move on purpose: it is
                # the schedules' only durable copy until they are back.
                if schedules_back:
                    workspace_archive.discard_rolled_back_archive(config, archived)
                else:
                    workspace_archive.mark_rolled_back(config, archived)
                    _refresh_project_manager_workspaces(request)
                    return JSONResponse(
                        {
                            "error": (
                                f"could not archive '{name}': {failure}; the "
                                "workspace was left in place, but its automations "
                                "could not be saved back and are kept in "
                                f"{archived['path']}/{workspace_archive.METADATA_FILE}"
                            )
                        },
                        status_code=500,
                    )
            if undo_error:
                # Not refreshed: the manager would recreate the General folder
                # at the old path, where the archived folder has to go back.
                return JSONResponse(
                    {
                        "error": (
                            f"could not archive '{name}': {failure}; {undo_error}. "
                            f"It is still registered and its folder is in "
                            f"{archived['path']}"
                        )
                    },
                    status_code=500,
                )
            # Chat archival may have removed projects from memory before failing;
            # the refresh recreates the General project of the registered workspace.
            _refresh_project_manager_workspaces(request)
            return JSONResponse(
                {
                    "error": (
                        f"could not archive '{name}': {failure}; the workspace "
                        "was left in place, retry the archive"
                    )
                },
                status_code=500,
            )

        archive_chats = getattr(pcm, "archive_workspace_projects", None)
        if callable(archive_chats):
            try:
                archive_chats(name)
            except Exception as exc:  # noqa: BLE001 - unregistering now would orphan the chats
                # Unregistering with the chat registry removal not saved would
                # bring the chats back at the next start, routed through the
                # primary workspace.
                logger.exception("Could not archive every chat of workspace %s", name)
                return _roll_back(f"its chats could not be archived ({exc})")
        # The chats above are archived after the folder moved, so an archive
        # chat that wrote a transcript recreated ``<install>/<name>/Logs``.
        # Those files go into the archive before anything else can fail.
        try:
            workspace_archive.carry_late_transcripts(config, target, archived)
        except OSError:
            logger.exception("Could not move the late transcripts of %s into its archive", name)
            return _roll_back("its transcripts could not be moved into the archive")
        # Archiving destroys the workspace's webhook verifiers: a revoked
        # trigger cannot be re-enabled until it is rotated, so a restored
        # workspace name reactivates no old credential. Revoked before the
        # registry entry goes, and with no await in between: a create passes
        # the ``config.workspace(name)`` check only while the workspace is
        # registered, so this cannot race a trigger being created for a name
        # that is about to be unregistered. A failure here rolls back like any
        # other step after the move, so the archive is refused rather than
        # completed with live verifiers. If ``unregister`` then fails and rolls
        # back, the triggers stay revoked on a still-registered workspace, which
        # is the safe direction: rotating recovers.
        try:
            webhook_store(config).revoke_workspace(name)
        except Exception as exc:  # noqa: BLE001 - unregistering would leave them live
            logger.exception(
                "Could not revoke webhook triggers for archived workspace %s", name
            )
            return _roll_back(f"its webhook triggers could not be revoked ({exc})")
        try:
            workspace_archive.unregister(config, name, owner=owner, retirement=retirement)
        except (OSError, WorkspaceRegistryConflict, ValueError, RecursionError) as exc:
            logger.exception("Could not save the registry after archiving %s", name)
            return _roll_back(f"the workspace registry could not be saved ({exc})")
        _invalidate_all_acp_catalogs()
        _refresh_project_manager_workspaces(request)
        _publish_workspaces_changed(request)
        if schedules:
            _publish_automations_changed(request)

        # The archive is durable before this await. Report its identity even
        # when pruning fails so the operator can recover this specific archive.
        def _forget() -> tuple[int | None, Exception | None]:
            rows: int | None = None
            cleanup_exc: Exception | None = None
            try:
                rows = workspace_archive.forget_search_rows(
                    config, target.vault, workspace=name,
                    source_roots=index_sources, linked_roots=linked_roots,
                )
            except Exception as exc:  # noqa: BLE001 - the archive exists; report it
                logger.exception("Could not clear the search index for archived workspace %s", name)
                cleanup_exc = exc
            return rows, cleanup_exc

        search_rows, cleanup_exc = await run_while_claimed(_forget)
        cleanup_error = ""
        status = 200
        if cleanup_exc is not None:
            status = 503 if isinstance(cleanup_exc, ConnectedIndexBusy) else 500
            cleanup_error = (
                f"Workspace '{name}' was archived, but its search index cleanup failed ({cleanup_exc}). "
                "After resolving the error, restore this archive and archive the workspace again."
            )
        payload = _workspaces_payload(config)
        payload["archived"] = {
            "id": archived["id"],
            "name": name,
            "path": archived["path"],
            "archived_at": archived["archived_at"],
            "projects": int(summary.get("projects", 0)),
            "chats": int(summary.get("chats", 0)),
            "schedules": len(schedules),
            "search_rows_removed": search_rows,
        }
        if cleanup_error:
            payload["error"] = cleanup_error
        return JSONResponse(payload, status_code=status)


async def list_archived_workspaces(request: Request) -> JSONResponse:
    """Archived workspaces, newest first, with whether each can be restored."""
    from ciao import workspace_archive  # noqa: PLC0415

    config = request.app.state.config
    archives = await asyncio.to_thread(workspace_archive.list_archives, config)
    return JSONResponse({"archived": archives})


@_registry_conflicts
async def restore_archived_workspace(request: Request) -> JSONResponse:
    """Move an archived workspace back and re-register it."""
    from ciao import workspace_archive  # noqa: PLC0415

    config = request.app.state.config
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse({"error": "invalid JSON"}, status_code=400)
    if not isinstance(body, dict):
        return JSONResponse({"error": "expected an object"}, status_code=400)
    archive_id = str(body.get("id") or "").strip()
    async with _workspace_archive_lock(request), _archive_checkout_claims(config, archive_id) as expected_metadata, _workspace_registry_claim(config) as owner:
        try:
            folder, moved_metadata, destination = workspace_archive.move_back(
                config, archive_id, expected_metadata=expected_metadata,
            )
            metadata: dict[str, Any] = moved_metadata
        except workspace_archive.WorkspaceArchiveError as exc:
            return JSONResponse({"error": exc.message}, status_code=exc.status)
        # The registry is mutated here, on the event loop, never in the worker:
        # other handlers iterate ``config.workspaces`` on this thread.
        try:
            restored = workspace_archive.register_restored(
                config, folder, metadata, destination, owner=owner
            )
        except workspace_archive.WorkspaceArchiveError as exc:
            return JSONResponse({"error": exc.message}, status_code=exc.status)
        name = str(restored["name"])
        pcm = getattr(request.app.state, "project_chat_manager", None)

        def _foreign_target(kind: str, target_id: str) -> bool:
            # A chat or project that resolves right now belongs to another
            # workspace: this one's were archived with it, and its projects
            # are only rediscovered by the refresh below.
            if pcm is None:
                return False
            if kind == "chat":
                chat = pcm.get_chat(target_id)
                project = pcm.get_project(chat.project_id) if chat is not None else None
                return chat is not None and getattr(project, "workspace", "") != name
            project = pcm.get_project(target_id)
            return project is not None and getattr(project, "workspace", "") != name

        # archive.json is synced through git, so its rows are untrusted input:
        # rebuilt, pinned to this workspace and paused (see
        # ``schedules.restorable_user_schedule``).
        schedules, dropped = workspace_archive.restorable_schedules(
            config, restored, foreign_target=_foreign_target
        )
        added = 0
        manager = _schedule_manager(request)
        put_back = getattr(manager, "put_back_user_items", None)
        if callable(put_back) and schedules:
            try:
                added = int(put_back(schedules))
            except Exception as exc:  # noqa: BLE001 - archive.json is their only copy
                logger.exception("Could not put back the schedules of %s", name)
                try:
                    workspace_archive.unregister_restored(
                        config, folder, metadata, destination, owner=owner
                    )
                except workspace_archive.WorkspaceArchiveError as undo_exc:
                    _refresh_project_manager_workspaces(request)
                    return JSONResponse(
                        {
                            "error": (
                                f"'{name}' was restored but its schedules could not "
                                f"be saved ({exc}), and undoing the restore failed: "
                                f"{undo_exc.message}. The schedules are kept in "
                                f"{workspace_archive.ARCHIVE_DIR_NAME}/{restored['id']}/"
                                f"{workspace_archive.METADATA_FILE}"
                            )
                        },
                        status_code=500,
                    )
                return JSONResponse(
                    {
                        "error": (
                            f"could not restore '{name}': its schedules could not "
                            f"be saved ({exc}); the archive was left in place"
                        )
                    },
                    status_code=500,
                )
        # Only now: until the schedules are back, archive.json is their only copy.
        workspace_archive.discard_archive_folder(folder)
        _refresh_project_manager_workspaces(request)
        _publish_workspaces_changed(request)
        if added:
            _publish_automations_changed(request)
        # The root's guide and assets came back with it, but its skill mirrors
        # may point at a packaged catalog that changed while it was archived.
        await _bootstrap_new_agent_root(config, name)
        payload = _workspaces_payload(config)
        payload["restored"] = {
            "id": archive_id,
            "name": name,
            "path": restored.get("restored_to", ""),
            # Every restored automation is paused until re-enabled.
            "schedules": added,
            "schedules_paused": added,
            "schedules_dropped": dropped,
        }
        return JSONResponse(payload)


def _env_path(config) -> Path:
    return Path(config.workspace_root).resolve() / ".env"


def _read_env_lines(path: Path) -> list[str]:
    try:
        return path.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return []


def _write_env_values(path: Path, updates: dict[str, str]) -> None:
    lines = _read_env_lines(path)
    remaining = dict(updates)
    out: list[str] = []
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in line:
            out.append(line)
            continue
        key = line.split("=", 1)[0].strip()
        if key not in remaining:
            out.append(line)
            continue
        value = remaining.pop(key).strip()
        if value:
            out.append(f"{key}={value}")
    for key, value in remaining.items():
        value = value.strip()
        if value:
            out.append(f"{key}={value}")
    path.parent.mkdir(parents=True, exist_ok=True)
    # .env carries provider keys and PWA_AUTH_TOKEN, so it must be owner-only
    # from creation, not only after a follow-up chmod
    write_private_text(path, "\n".join(out).rstrip() + "\n")


def _safe_terminal_action_command(action: str) -> str:
    try:
        return host_terminal.action_command(action)
    except (KeyError, host_terminal.NotInstalled, host_terminal.NothingToUpdate, OSError):
        return ""


def _device_auth_command(descriptor: provider_registry.ProviderDescriptor) -> str:
    """The provider's supported device-authorization command, or "" when unavailable."""
    if not descriptor.supports_device_auth or not descriptor.auth_command_path:
        return ""
    try:
        return shlex.join(descriptor.auth_command(device_auth=True))
    except (FileNotFoundError, NotImplementedError):
        return ""


def _required_device_auth_command(descriptor: provider_registry.ProviderDescriptor) -> str:
    if not descriptor.supports_device_auth or not descriptor.auth_command_path:
        return ""
    try:
        return shlex.join(descriptor.auth_command(device_auth=True))
    except FileNotFoundError as exc:
        raise host_terminal.NotInstalled(str(exc)) from exc
    except NotImplementedError:
        return ""


def _labeled_connection(descriptor: provider_registry.ProviderDescriptor, row: dict) -> dict:
    labeled = {**row, "label": descriptor.cli_label, "short_label": descriptor.short_label}
    # The exact install/repair command the host terminal action would run, so a
    # remote browser terminal can offer the same flow (and include adapter repair).
    action = row.get("terminal_action")
    if isinstance(action, str) and action.endswith("-install"):
        command = _safe_terminal_action_command(action)
        if command:
            labeled["terminal_command"] = command
    # Remote browsers cannot finish Codex's default loopback-callback login;
    # expose the supported device-auth command only when the CLI is installed.
    if descriptor.supports_device_auth and row.get("state") not in {"disabled", "not_installed"}:
        command = _device_auth_command(descriptor)
        if command:
            labeled["device_auth_command"] = command
    return labeled


def _provider_config_payload(config) -> dict:
    providers = setup_status(config, env=os.environ).get("providers", {})

    return {
        # Each row carries its own labels so the Settings card does not have to
        # map provider ids to names; a new provider gets a correct card for
        # free instead of falling through to another provider's label.
        "connections": {
            descriptor.id: _labeled_connection(descriptor, providers[descriptor.id])
            for descriptor in provider_registry.descriptors()
            if descriptor.id in providers
        },
    }


def _add_opencode_inventory(config, connections: dict) -> None:
    from ciao.opencode_cli import opencode_credential_inventory
    row = connections.get("opencode")
    if row is not None and provider_registry.is_enabled(config, "opencode"):
        row["credential_inventory"] = opencode_credential_inventory()


def _provider_config_payload_with_inventory(config) -> dict:
    payload = _provider_config_payload(config)
    _add_opencode_inventory(config, payload["connections"])
    return payload


_CONNECT_NOT_ON_HOST = "This browser cannot open a terminal window on the computer running Ciaobot."


def _connect_hint(command: str) -> str:
    return (
        "Run this in the Ciaobot terminal (Terminal on any chat or project) or another "
        f"shell on the computer running Ciaobot, as the account Ciaobot runs as: {command}"
    )


async def provider_connection_action(request: Request) -> JSONResponse:
    provider = request.path_params["provider"]
    action = request.path_params["action"]
    config = request.app.state.config
    if not provider_registry.is_provider(provider):
        return JSONResponse({"error": "unsupported provider"}, status_code=404)
    if action in {"enable", "disable"}:
        store = request.app.state.app_settings
        if store is None:
            return JSONResponse({"error": "Settings are unavailable"}, status_code=503)
        disabled = set(store.settings.disabled_providers)
        if action == "disable":
            disabled.add(provider)
        else:
            disabled.discard(provider)
        store.update({"disabled_providers": sorted(disabled)})
        store.apply_to_config(config)
        descriptor = provider_registry.require(provider)
        descriptor.factory().invalidate_model_catalog()
        row = await asyncio.to_thread(
            provider_connection_status, descriptor, config, os.environ,
            workspace_root=Path(config.workspace_root),
        )
        await asyncio.to_thread(_add_opencode_inventory, config, {provider: row})
        return JSONResponse(_labeled_connection(descriptor, row), headers={"Cache-Control": "no-store"})
    if not provider_registry.is_enabled(config, provider):
        return JSONResponse({"error": "Provider is disabled", "reason": "disabled"}, status_code=409)
    if action == "connect":
        descriptor = provider_registry.require(provider)
        login_action = f"{provider}-login"
        if login_action not in host_terminal.ACTION_IDS:
            return JSONResponse({"error": "this provider has no sign-in action"}, status_code=404)
        try:
            command = await asyncio.to_thread(host_terminal.action_command, login_action)
        except host_terminal.NotInstalled as exc:
            return JSONResponse({"ok": False, "reason": "not_installed", "error": str(exc)}, status_code=409)
        device_command = ""
        if not host_browser_request(request):
            if descriptor.supports_device_auth:
                try:
                    device_command = await asyncio.to_thread(_required_device_auth_command, descriptor)
                except host_terminal.NotInstalled as exc:
                    return JSONResponse({"ok": False, "reason": "not_installed", "error": str(exc)}, status_code=409)
            if device_command:
                # Remote Codex sign-in runs the CLI's own device-auth flow in the
                # existing browser terminal; no terminal window or auth proxy.
                return JSONResponse(
                    {
                        "ok": True,
                        "launched": "browser_terminal",
                        "mode": "device_auth",
                        "device_auth": True,
                        "command": device_command,
                        "fallback_command": command,
                    },
                    status_code=202,
                )
            return JSONResponse(
                {
                    "ok": False,
                    "reason": "not_on_host",
                    "command": command,
                    "error": f"{_CONNECT_NOT_ON_HOST} {_connect_hint(command)}",
                },
                status_code=403,
            )
        workspace = Path(config.workspace_root)
        folder = workspace if workspace.is_dir() else Path.home()
        try:
            launched = await asyncio.to_thread(
                host_terminal.launch,
                folder,
                action=login_action,
                runtime_dir=Path(config.state_path).parent,
            )
        except host_terminal.TerminalUnavailable as exc:
            fallback = command
            if exc.reason == "unavailable_headless" and descriptor.supports_device_auth:
                try:
                    candidate = await asyncio.to_thread(_required_device_auth_command, descriptor)
                except host_terminal.NotInstalled:
                    candidate = ""
                if candidate:
                    fallback = candidate
                    device_command = candidate
            body: dict[str, Any] = {
                "ok": False,
                "reason": exc.reason,
                "command": fallback,
                "error": f"{exc} {_connect_hint(fallback)}",
            }
            if device_command and fallback == device_command:
                body["mode"] = "device_auth"
                body["device_auth"] = True
            return JSONResponse(body, status_code=409)
        except OSError as exc:
            return JSONResponse(
                {"ok": False, "reason": "launch_failed", "command": command,
                 "error": f"Could not open a terminal: {exc}. {_connect_hint(command)}"},
                status_code=500,
            )
        return JSONResponse({"ok": True, "launched": launched, "command": command}, status_code=202)
    if action in {"verify", "sign-in-status"}:
        adapter = provider_registry.require(provider).factory()
        # A sign-in screen polls repeatedly. Do not rediscover every installed
        # provider or invalidate unrelated model reads while waiting for OAuth.
        if action == "sign-in-status":
            if not await adapter.wait_for_model_catalog_mutations():
                return JSONResponse({"error": "Provider logout is still running"}, status_code=503)
            epoch = adapter.model_catalog_epoch()
            descriptor = provider_registry.require(provider)
            row = await asyncio.to_thread(
                descriptor.status_probe, os.environ, config=config, config_path=None,
                workspace_root=Path(config.workspace_root), inventory=False,
            )
            if epoch != adapter.model_catalog_epoch() or not provider_registry.is_enabled(config, provider):
                return JSONResponse({"error": "Provider status changed"}, status_code=409)
            if row.get("ok") and row.get("auth") in {"oauth", "signed_in"}:
                adapter.invalidate_model_catalog()
            return JSONResponse({**row, "label": descriptor.cli_label}, headers={"Cache-Control": "no-store"})
        adapter.invalidate_model_catalog()
        try:
            if not await adapter.wait_for_model_catalog_mutations():
                return JSONResponse(
                    {"error": "Provider logout is still running; status was not verified."},
                    status_code=503,
                    headers={"Cache-Control": "no-store"},
                )
            verification_epoch = adapter.model_catalog_epoch()

            def status_changed_during_verification() -> JSONResponse | None:
                if adapter.model_catalog_epoch() == verification_epoch:
                    return None
                return JSONResponse(
                    {"error": "Provider status changed during verification; status was not verified."},
                    status_code=503,
                    headers={"Cache-Control": "no-store"},
                )

            if provider == "claude":
                from ciao.setup_status import clear_claude_discovery_cache

                await asyncio.to_thread(clear_claude_discovery_cache)
            if provider == "opencode":
                payload = await asyncio.to_thread(_provider_config_payload_with_inventory, config)
                changed = status_changed_during_verification()
                if changed is not None:
                    return changed
                return JSONResponse(payload["connections"].get(provider, {}), headers={"Cache-Control": "no-store"})
            payload = await asyncio.to_thread(_provider_config_payload, config)
            changed = status_changed_during_verification()
            if changed is not None:
                return changed
            return JSONResponse(payload["connections"].get(provider, {}))
        finally:
            adapter.invalidate_model_catalog()
    if action == "logout":
        descriptor = provider_registry.require(provider)
        if not descriptor.logout_args:
            return JSONResponse({"error": "unsupported action"}, status_code=404)
        adapter = descriptor.factory()
        adapter.invalidate_model_catalog()
        logout_worker: asyncio.Task[subprocess.CompletedProcess[str]] | None = None
        try:
            logout_command = [_auth_command_for_provider(provider)[0], *descriptor.logout_args]
            async def run_logout() -> subprocess.CompletedProcess[str]:
                worker = asyncio.current_task()
                try:
                    return await asyncio.to_thread(
                        subprocess.run,
                        logout_command,
                        capture_output=True,
                        text=True,
                        timeout=30,
                        check=False,
                        env=child_env(),
                    )
                finally:
                    adapter.invalidate_model_catalog()
                    if worker is not None:
                        adapter.unregister_model_catalog_mutation(worker)

            # Keep a strong reference before the first await. Shielding lets the
            # subprocess finish, invalidate, and release model readers if this
            # HTTP request is canceled or the browser disconnects.
            logout_worker = asyncio.create_task(run_logout())
            adapter.register_model_catalog_mutation(logout_worker)

            def consume_worker_error(task: asyncio.Task[Any]) -> None:
                if not task.cancelled():
                    task.exception()

            logout_worker.add_done_callback(consume_worker_error)
            run = await asyncio.shield(logout_worker)
        except (FileNotFoundError, OSError, subprocess.SubprocessError) as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
        finally:
            if logout_worker is None:
                adapter.invalidate_model_catalog()
        if run.returncode != 0:
            return JSONResponse(
                {"error": (run.stderr or run.stdout or "logout failed").strip()},
                status_code=400,
            )
        return JSONResponse({"ok": True})
    return JSONResponse({"error": "unsupported action"}, status_code=404)


async def provider_config_settings(request: Request) -> JSONResponse:
    config = request.app.state.config
    return JSONResponse(
        await asyncio.to_thread(_provider_config_payload_with_inventory, config),
        headers={"Cache-Control": "no-store"},
    )


async def list_projects(request: Request) -> JSONResponse:
    pcm = request.app.state.project_chat_manager
    workspace = request.query_params.get("workspace")
    projects = pcm.list_projects(workspace)
    return JSONResponse([p.to_dict() for p in projects])


async def create_project(request: Request) -> JSONResponse:
    pcm = request.app.state.project_chat_manager
    config = request.app.state.config
    body = await request.json()
    repo_path = body.get("repo_path") or ""
    if not isinstance(repo_path, str):
        return JSONResponse({"error": "repo_path must be a string"}, status_code=400)
    try:
        project = pcm.create_project(
            name=body["name"],
            # An omitted workspace has to resolve to one that exists: create_project
            # does not validate the name, so an unknown one yields a project that is
            # filtered out of every workspace's sidebar.
            workspace=body.get("workspace") or config.primary_workspace(),
            context=body.get("context", ""),
            scaffold=True,
            repo_path=repo_path,
        )
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    return JSONResponse(project.to_dict(), status_code=201)


async def reorder_projects(request: Request) -> JSONResponse:
    """Persist a drag-reordered project sequence for one workspace."""
    pcm = request.app.state.project_chat_manager
    body = await request.json()
    workspace = body.get("workspace") if isinstance(body, dict) else None
    ordered_ids = body.get("order") if isinstance(body, dict) else None
    expected = body.get("expected_order") if isinstance(body, dict) else None
    if (
        not isinstance(workspace, str)
        or not workspace
        or not isinstance(ordered_ids, list)
        or not all(isinstance(pid, str) for pid in ordered_ids)
        or not isinstance(expected, list)
        or not all(isinstance(pid, str) for pid in expected)
    ):
        return JSONResponse(
            {
                "error": "workspace, order[] and expected_order[] are required",
                "code": "project_order_invalid",
            },
            status_code=400,
        )
    try:
        projects = pcm.reorder_projects(workspace, ordered_ids, expected)
    except ProjectOrderError as exc:
        if exc.code == "project_order_conflict":
            return JSONResponse(
                {"error": str(exc), "code": exc.code, "order": exc.current},
                status_code=409,
            )
        return JSONResponse({"error": str(exc), "code": exc.code}, status_code=400)
    return JSONResponse([p.to_dict() for p in projects])


async def project_detail(request: Request) -> JSONResponse:
    pcm = request.app.state.project_chat_manager
    project_id = request.path_params["project_id"]
    if request.method == "DELETE":
        # `?delete_vault=1` removes the vault entry too (the folder under
        # projects/active/ and the inbound links into it). Omitting it keeps
        # the guarded default: a vault-backed project is refused.
        raw_delete_vault = request.query_params.get("delete_vault", "")
        delete_vault = raw_delete_vault.strip().lower() in {"1", "true"}
        try:
            result = pcm.delete_project(project_id, delete_vault=delete_vault)
        except RecoveryLifecycleConflict as exc:
            return JSONResponse({"error": str(exc)}, status_code=409)
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
        return JSONResponse({
            "ok": result["deleted"],
            **{k: v for k, v in result.items() if k != "deleted"},
        })
    # PATCH
    body = await request.json()
    repo_path = body.get("repo_path")
    if repo_path is not None and not isinstance(repo_path, str):
        return JSONResponse({"error": "repo_path must be a string"}, status_code=400)
    require_canonical_repo = body.get("require_canonical_repo", False)
    if not isinstance(require_canonical_repo, bool):
        return JSONResponse({"error": "require_canonical_repo must be a boolean"}, status_code=400)
    try:
        project = pcm.update_project(
            project_id,
            name=body.get("name"),
            context=body.get("context"),
            vault_folder=body.get("vault_folder"),
            repo_path=repo_path,
            require_canonical_repo=require_canonical_repo,
        )
    except repo_link.RepoPathConfirmationRequired as exc:
        return JSONResponse({"error": str(exc), "canonical_repo_path": exc.canonical_path}, status_code=409)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    if project is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    return JSONResponse(project.to_dict())


async def project_complete(request: Request) -> JSONResponse:
    pcm = request.app.state.project_chat_manager
    project_id = request.path_params["project_id"]
    raw = await request.body()
    if raw:
        try:
            body = json.loads(raw)
        except json.JSONDecodeError:
            return JSONResponse({"error": "invalid JSON"}, status_code=400)
    else:
        body = {}
    if not isinstance(body, dict):
        return JSONResponse({"error": "invalid JSON"}, status_code=400)
    outcome = body.get("outcome", "completed")
    note = body.get("note", "")
    if not isinstance(outcome, str) or not isinstance(note, str):
        return JSONResponse({"error": "outcome and note must be strings"}, status_code=400)
    try:
        result = pcm.complete_project(project_id, outcome=outcome, note=note)
    except RecoveryLifecycleConflict as exc:
        return JSONResponse({"error": str(exc)}, status_code=409)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    return JSONResponse(result)


async def list_completed_projects(request: Request) -> JSONResponse:
    """List completed (archived) projects by scanning the vault completed/ tree.

    Read-only. Optional ``workspace`` query param scopes to one workspace.
    """
    pcm = request.app.state.project_chat_manager
    workspace = request.query_params.get("workspace")
    return JSONResponse(pcm.list_completed_projects(workspace))


async def repo_candidates(request: Request) -> JSONResponse:
    """Git checkouts the project Repository picker can offer. Read-only."""
    payload = await asyncio.to_thread(repo_link.candidates_payload)
    return JSONResponse(payload)


async def project_restore(request: Request) -> JSONResponse:
    """Restore a completed project back to active/. Body: ``{workspace, stem}``."""
    pcm = request.app.state.project_chat_manager
    body = await request.json()
    try:
        result = pcm.restore_project(
            workspace=body.get("workspace", ""),
            stem=body.get("stem", ""),
        )
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    return JSONResponse(result)


async def project_chats(request: Request) -> JSONResponse:
    pcm = request.app.state.project_chat_manager
    project_id = request.path_params["project_id"]
    chats = (chat for chat in pcm.list_chats(project_id) if not is_care_schedule_id(chat.schedule_id))
    if request.query_params.get("archived") == "1":
        if pcm.get_project(project_id) is None:
            return JSONResponse({"error": "not found"}, status_code=404)
        try:
            offset = int(request.query_params.get("offset", "0"))
            limit = int(request.query_params.get("limit", "10"))
        except ValueError:
            return JSONResponse({"error": "invalid pagination"}, status_code=400)
        if offset < 0 or not 1 <= limit <= 100:
            return JSONResponse({"error": "invalid pagination"}, status_code=400)
        archived = sorted(
            (chat for chat in chats if chat.archived),
            key=lambda chat: (chat.created_at, chat.chat_id),
            reverse=True,
        )
        return JSONResponse({
            "items": [
                {
                    "chat_id": chat.chat_id,
                    "title": chat.title,
                    "created_at": chat.created_at,
                    "archive_path": chat.archive_path,
                }
                for chat in archived[offset:offset + limit]
            ],
            "total": len(archived),
            "offset": offset,
            "limit": limit,
        })
    rows = [c.to_dict() for c in chats]
    await pcm.add_archive_flags(rows)
    return JSONResponse(rows)


async def project_files_list(request: Request) -> JSONResponse:
    """List files under a project's vault folder.

    Returns 200 with ``[]`` for projects without a folder-backed vault entry
    (manual projects, single-file personal projects, missing folders), so the
    UI can hide the section without distinguishing the cases.
    """
    pcm = request.app.state.project_chat_manager
    project_id = request.path_params["project_id"]
    project = pcm.get_project(project_id)
    if project is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    files = pcm.list_project_files(project_id)
    return JSONResponse(files)


async def chat_attachments_upload(request: Request) -> JSONResponse:
    pcm = request.app.state.project_chat_manager
    chat = pcm.get_chat(request.path_params["chat_id"])
    if chat is None:
        return JSONResponse({"error": "chat not found"}, status_code=404)
    form = await request.form()
    saved: list[dict] = []
    errors: list[dict[str, str]] = []
    total_bytes = 0
    upload_count = 0
    for key in form:
        upload = form[key]
        if not hasattr(upload, "read"):
            continue
        if upload_count >= _DESKTOP_DROP_MAX_FILES:
            errors.append({"filename": "file", "error": "too many files"})
            break
        upload_count += 1
        filename = getattr(upload, "filename", "") or ""
        display_name = _drop_display_name(Path(filename))
        try:
            data = await _read_upload_limited(upload, chat_service._PROJECT_UPLOAD_MAX_BYTES)
            total_bytes += len(data)
            if total_bytes > _DESKTOP_DROP_MAX_TOTAL_BYTES:
                errors.append({"filename": display_name, "error": "upload is too large"})
                continue
            entry = await asyncio.to_thread(
                pcm.save_chat_attachment_upload, chat.project_id, data, filename
            )
            saved.append(_desktop_drop_ref(pcm, chat.chat_id, Path(entry["absolute_path"])))
        except LookupError as exc:
            return JSONResponse({"error": str(exc)}, status_code=409)
        except (ValueError, RuntimeError, OSError) as exc:
            errors.append(
                {
                    "filename": display_name,
                    "error": _safe_desktop_drop_error(Path(filename), exc),
                }
            )
    return JSONResponse({"file_refs": saved, "errors": errors})


_DESKTOP_DROP_GRANT_TTL_SECONDS = 5 * 60
_DESKTOP_DROP_MAX_FILES = 100
_DESKTOP_DROP_MAX_PATH_BYTES = 4096
_DESKTOP_DROP_MAX_TOTAL_BYTES = 512 * 1024 * 1024
_DESKTOP_DROP_MAX_ERROR_BYTES = 512
_DESKTOP_DROP_MAX_GRANT_BYTES = 512 * 1024


def _read_native_file_limited(path: Path, max_bytes: int) -> bytes:
    """Read a dropped file without trusting a size that can change after stat."""
    if max_bytes < 0:
        raise ValueError("invalid file size limit")
    with path.open("rb") as source:
        data = source.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError("file too large")
    return data


def _utf8_size(value: str) -> int:
    return len(value.encode("utf-8", "surrogatepass"))


def _looks_like_nsird_screenshot(path: Path) -> bool:
    """True if ``path`` points into a macOS ``screencaptureui`` staging directory.

    Files freshly captured to the clipboard by ``screencaptureui`` land under
    ``.../TemporaryItems/NSIRD_screencaptureui_<id>/Screenshot *.png`` and the
    kernel only lets the capturing process read them, so another process
    reading them raises ``OSError`` (EPERM). Detect the case by path: match a
    ``NSIRD_`` path component rather than the errno (EPERM and EACCES both map
    to ``PermissionError``, so the subclass tells us nothing) or the literal
    ``screencaptureui`` name, which the id suffix changes per capture.
    """
    return any(part.startswith("NSIRD_") for part in path.parts)


def _desktop_drop_read_error(path: Path, exc: OSError) -> str:
    """User-facing text for a dropped file this process cannot read.

    A drag straight from the macOS screenshot thumbnail hands over a path only
    the app that received the drop may read, so the shell that received it
    staged a copy first. When there is no staged copy, because the shell is
    older than that fix or the drop was not an image, the raw errno tells the
    user nothing they can act on.

    Four tiers, narrowest first. An NSIRD path gets screenshot-specific advice.
    ``EDEADLK`` means a cloud placeholder (see below). Any other permission
    denial still gets actionable text, just without naming a screenshot, so a
    plain unreadable drop is not mislabelled and does not regress to a raw
    errno. Unknown filesystem errors use a bounded generic message rather than
    echoing an errno string that may contain the source path.
    """
    if _looks_like_nsird_screenshot(path):
        return (
            "macOS won't let us read this screenshot directly. "
            "Save it to disk first, then drag it in."
        )
    if exc.errno == errno.EDEADLK:
        # A file dragged out of iCloud Drive (or any other File Provider) whose
        # bytes are not on disk: `stat` reports the real size, so the grant's
        # existence check passes, and the read is then refused with EDEADLK
        # ("Resource deadlock avoided") because this process may not ask the
        # provider to materialise it. Unlike EPERM the errno is unambiguous
        # here, so it needs no corroborating path check. The shell that
        # received the drop stages unreadable drops past this; a file over the
        # staging limit or an older shell still lands here. A non-image
        # dropped on this Mac does
        # not: the path is handed to the agent unread, so the agent hits the
        # same errno on its own.
        return (
            f"{_drop_display_name(path)} is not downloaded to this Mac yet. Right-click it in "
            "Finder, choose Download Now, then drag it in again."
        )
    if isinstance(exc, PermissionError):
        return (
            f"macOS would not let Ciaobot read {_drop_display_name(path)}. Save the file to a "
            "folder first, then drag it in."
        )
    # Do not echo arbitrary OSError text: errno implementations commonly append
    # the source filename, which would turn a per-file error into an absolute
    # path disclosure.  The dropped basename is enough for the user to act.
    return f"Ciaobot could not read {_drop_display_name(path)}. Save the file to a folder and try again."


def _safe_desktop_drop_error(path: Path, exc: Exception) -> str:
    if isinstance(exc, OSError):
        return _desktop_drop_read_error(path, exc)
    message = " ".join(str(exc).split()) or "could not be imported"
    display_name = _drop_display_name(path)
    candidates = [str(path), display_name]
    try:
        candidates.append(str(path.resolve(strict=False)))
    except OSError:
        pass
    for candidate in candidates:
        if candidate:
            message = message.replace(candidate, display_name)
    # A conversion/import failure can mention a different source path than the
    # browser filename.  Redact any remaining absolute-looking token before the
    # message crosses the drop API boundary.
    message = re.sub(
        r"(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/]|/)[^\s\"']*",
        display_name,
        message,
    )
    return message[:_DESKTOP_DROP_MAX_ERROR_BYTES]


def _desktop_drop_ref(pcm, chat_id: str, path: Path) -> dict[str, str]:
    ref = pcm.register_file_ref(chat_id, path)
    return {"ref": ref, "name": _drop_display_name(path)}


def _drop_display_name(path: Path) -> str:
    name = "".join(char for char in path.name if char.isprintable()).strip()
    return (name or "file")[:255]


def _clear_desktop_drop_staging(
    request: Request,
    grant_id: str,
    *,
    keep_paths: set[Path] | None = None,
) -> None:
    try:
        if str(UUID(grant_id)) != grant_id:
            return
    except (ValueError, AttributeError):
        return
    grant_dir = request.app.state.config.state_path.parent / "desktop-drop-grants"
    staged_dir = grant_dir / "staged" / grant_id
    keep = {path.resolve(strict=False) for path in (keep_paths or set())}
    try:
        for index_dir in staged_dir.iterdir():
            if not index_dir.is_dir():
                continue
            for staged in index_dir.iterdir():
                try:
                    if staged.resolve(strict=False) in keep:
                        continue
                except OSError:
                    pass
                if staged.is_file() or staged.is_symlink():
                    staged.unlink(missing_ok=True)
            try:
                index_dir.rmdir()
            except OSError:
                pass
        staged_dir.rmdir()
    except OSError:
        pass


def _tidy_desktop_drop_grants(grant_dir: Path) -> None:
    """Keep the grant folder owner-only and drop grant files past their TTL.

    Runs on every consume, so a grant that was never used (a page that never
    asked, an app that quit) does not keep its paths on disk. Only plain files
    are swept; the old shell's ``staged/`` folder is left to its own cleanup.
    """
    try:
        grant_dir.chmod(0o700)
    except OSError:
        return
    cutoff = time.time() - _DESKTOP_DROP_GRANT_TTL_SECONDS - 60
    try:
        entries = list(grant_dir.iterdir())
    except OSError:
        return
    for entry in entries:
        if not entry.name.endswith((".json", ".writing", ".consuming")):
            continue
        try:
            if entry.is_file() and not entry.is_symlink() and entry.stat().st_mtime < cutoff:
                entry.unlink(missing_ok=True)
        except OSError:
            continue


def _consume_desktop_drop_grant(
    request: Request, grant_id: str, *, in_place: bool
) -> list[Path]:
    """Consume a native-app grant and return only its explicitly dropped paths.

    Imports validate the total bytes before copying; in-place grants validate
    each path separately after consumption (the path count applies to both).
    """
    try:
        canonical_id = str(UUID(grant_id))
    except (ValueError, AttributeError) as exc:
        raise ValueError("invalid desktop drop grant") from exc
    if canonical_id != grant_id:
        raise ValueError("invalid desktop drop grant")

    config = request.app.state.config
    grant_dir = config.state_path.parent / "desktop-drop-grants"
    _tidy_desktop_drop_grants(grant_dir)
    source = grant_dir / f"{grant_id}.json"
    consuming = grant_dir / f".{grant_id}.consuming"
    try:
        source.replace(consuming)
    except FileNotFoundError as exc:
        raise LookupError("desktop drop grant not found or already used") from exc

    try:
        if consuming.stat().st_size > _DESKTOP_DROP_MAX_GRANT_BYTES:
            raise ValueError("invalid desktop drop grant")
        with consuming.open("rb") as source:
            raw_grant = source.read(_DESKTOP_DROP_MAX_GRANT_BYTES + 1)
        if len(raw_grant) > _DESKTOP_DROP_MAX_GRANT_BYTES:
            raise ValueError("invalid desktop drop grant")
        payload = json.loads(raw_grant.decode("utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("invalid desktop drop grant")
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        raise ValueError("invalid desktop drop grant") from exc
    finally:
        consuming.unlink(missing_ok=True)

    if not isinstance(payload, dict):
        raise ValueError("invalid desktop drop grant")
    created_at = payload.get("created_at")
    raw_paths = payload.get("paths")
    if isinstance(created_at, bool) or not isinstance(created_at, (int, float)):
        raise ValueError("invalid desktop drop grant")
    try:
        created_at_seconds = float(created_at)
    except (OverflowError, TypeError, ValueError) as exc:
        raise ValueError("invalid desktop drop grant") from exc
    if not math.isfinite(created_at_seconds):
        raise ValueError("invalid desktop drop grant")
    age = datetime.now(UTC).timestamp() - created_at_seconds
    if age < -30 or age > _DESKTOP_DROP_GRANT_TTL_SECONDS:
        # The two failure modes are different bugs and must not be reported
        # identically. Log the grant id, timestamp, age and reason so a 400
        # leaves evidence even though the grant file is already consumed.
        reason = (
            "grant timestamp is in the future"
            if age < -30
            else "grant is too old"
        )
        logger.warning(
            "Rejecting desktop drop grant %s: %s "
            "(created_at=%s, age=%.1fs, ttl=%ds)",
            grant_id,
            reason,
            created_at,
            age,
            _DESKTOP_DROP_GRANT_TTL_SECONDS,
        )
        raise ValueError(f"desktop drop grant expired: {reason}")
    if (
        not isinstance(raw_paths, list)
        or not raw_paths
        or len(raw_paths) > _DESKTOP_DROP_MAX_FILES
        or not all(isinstance(path, str) for path in raw_paths)
        or any(_utf8_size(path) > _DESKTOP_DROP_MAX_PATH_BYTES for path in raw_paths)
    ):
        raise ValueError("invalid desktop drop grant")

    paths = [Path(path) for path in raw_paths]
    if in_place:
        # In-place validation reports failures per item; a vanished file must
        # not prevent the remaining paths from reaching the draft.
        return paths
    total_bytes = 0
    for path in paths:
        if not path.is_absolute() or not path.exists():
            raise ValueError("a dropped file is no longer available")
        try:
            size = path.stat().st_size
        except OSError as exc:
            raise ValueError("a dropped file is no longer available") from exc
        total_bytes += size
        if total_bytes > _DESKTOP_DROP_MAX_TOTAL_BYTES:
            raise ValueError("desktop drop is too large")
    return paths


#: Characters that could leave the backtick-quoted path in the prompt's
#: ``Attached files:`` line: controls (newlines included), Unicode line
#: separators and the backtick itself. A path carrying one is refused rather
#: than escaped, so a filename can never write a line of its own into the prompt.
_IN_PLACE_UNSAFE_PATH = re.compile("[\\x00-\\x1f\\x7f\\x85\\u2028\\u2029`]")
_IN_PLACE_UNQUOTABLE = (
    "its path has characters that cannot be quoted safely in a message. "
    "Attach a copy instead."
)


def _in_place_path(raw: Path) -> tuple[Path, bool]:
    """Validate one dropped path for use where it is: its real path, and whether it is a folder.

    The path came from a native grant, never from the page. It must be
    absolute and free of ``..`` parts, and both the dropped spelling and its
    real path (symlinks followed, so the agent is handed what it will actually
    read) must quote safely. Only regular files and folders this process can
    read qualify; a device, socket or pipe does not.
    """
    if not raw.is_absolute() or ".." in raw.parts or _IN_PLACE_UNSAFE_PATH.search(str(raw)):
        raise ValueError(_IN_PLACE_UNQUOTABLE)
    real = Path(os.path.realpath(raw))
    if _IN_PLACE_UNSAFE_PATH.search(str(real)):
        raise ValueError(_IN_PLACE_UNQUOTABLE)
    try:
        mode = real.stat().st_mode
    except OSError as exc:
        raise ValueError("it is no longer available") from exc
    if S_ISDIR(mode):
        readable = os.access(real, os.R_OK | os.X_OK)
    elif S_ISREG(mode):
        readable = os.access(real, os.R_OK)
    else:
        raise ValueError("only files and folders can be used where they are")
    if not readable:
        raise ValueError("Ciaobot cannot read it. Check its permissions, or attach a copy instead.")
    return real, S_ISDIR(mode)


#: Folders under the home folder that hold credentials. A path in one is still
#: handed over when the user drops it (Ciaobot sets no file policy), but the
#: reference says so and the PWA warns before the message is sent.
_SECRET_HOME_FOLDERS = (".ssh", ".aws", ".gnupg", "Library/Keychains")


def _under(path: Path, root: Path) -> bool:
    return path == root or root in path.parents


def _secret_folder_path(path: Path) -> bool:
    try:
        home = Path(os.path.realpath(Path.home()))
    except (OSError, RuntimeError):
        return False
    return any(_under(path, Path(os.path.realpath(home / name))) for name in _SECRET_HOME_FOLDERS)


def _inside_chat_roots(config, pcm, chat, path: Path) -> bool:
    """Whether ``path`` lies in one of the chat's own folders (workspace, vault, linked repo).

    Display only: Ciaobot sets no file policy of its own, so a path outside
    these folders is still handed over, and the agent CLI's permission mode
    decides whether it may read it.
    """
    try:
        candidates = _chat_dir_root_candidates(config, pcm, chat)
    except (OSError, ValueError, AttributeError):
        return False
    for _name, root in candidates:
        try:
            resolved = Path(os.path.realpath(root))
        except (OSError, ValueError):
            continue
        if path == resolved or resolved in path.parents:
            return True
    return False


def _desktop_drop_in_place(request: Request, pcm, chat, paths: list[Path]) -> JSONResponse:
    """Reference each dropped path where it is: no bytes are read or copied.

    Folders are allowed. A chat receives opaque references as well as paths;
    Home has no chat to register against and receives paths only.
    """
    config = request.app.state.config
    runtime_root = Path(os.path.realpath(config.state_path.parent))
    file_refs: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []
    for raw in paths:
        try:
            real, is_dir = _in_place_path(raw)
            if _under(real, runtime_root):
                raise ValueError(
                    "it is in Ciaobot's own runtime folder, which holds its secrets"
                )
        except ValueError as exc:
            errors.append({"filename": _drop_display_name(raw), "error": str(exc)})
            continue
        name = _drop_display_name(raw)
        sensitive = _secret_folder_path(real)
        entry: dict[str, Any] = {
            "name": f"{name}/" if is_dir else name,
            "kind": "folder" if is_dir else "file",
            # The editable draft uses the path independently of the ref's lifetime.
            # Only a loopback peer reaches this branch.
            "path": str(real),
            "sensitive": sensitive,
        }
        if chat is not None:
            entry["ref"] = pcm.register_file_ref(chat.chat_id, real, allow_dir=is_dir)
            entry["outside"] = sensitive or not _inside_chat_roots(config, pcm, chat, real)
        file_refs.append(entry)
    return JSONResponse({"file_refs": file_refs, "image_refs": [], "errors": errors, "notices": []})


async def desktop_drop_import(request: Request) -> JSONResponse:
    grant_id = ""
    keep_paths: set[Path] = set()
    preserve_staged = False
    try:
        try:
            body = await request.json()
        except Exception:
            return JSONResponse({"error": "invalid JSON"}, status_code=400)
        if not isinstance(body, dict):
            return JSONResponse({"error": "invalid JSON"}, status_code=400)
        grant_id = str(body.get("grant_id") or "")
        project_id = str(body.get("project_id") or "")
        chat_id = str(body.get("chat_id") or "")
        # "import" (the default) copies documents and images into the project;
        # "in_place" hands the agent each dropped path as it is. Checked before
        # the grant is consumed, so a bad request does not burn the drop.
        mode = body.get("mode", "import")
        if mode not in ("import", "in_place"):
            grant_id = ""
            return JSONResponse({"error": "invalid desktop drop mode"}, status_code=400)
        if mode == "in_place" and not is_loopback_client(request):
            # Defence in depth: the grant can only be written on this machine,
            # and the reply carries real paths, so only a local peer may use it.
            grant_id = ""
            return JSONResponse(
                {"error": "use in place works only on the engine's own machine"},
                status_code=403,
            )
        try:
            paths = _consume_desktop_drop_grant(
                request, grant_id, in_place=mode == "in_place"
            )
        except LookupError as exc:
            return JSONResponse({"error": str(exc)}, status_code=404)
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)

        if mode == "in_place":
            pcm = getattr(request.app.state, "project_chat_manager", None)
            if pcm is None:
                return JSONResponse({"error": "project chat manager unavailable"}, status_code=503)
            chat = pcm.get_chat(chat_id) if chat_id else None
            if chat_id and chat is None:
                return JSONResponse({"error": "chat not found"}, status_code=404)
            return _desktop_drop_in_place(request, pcm, chat, paths)

        image_paths: list[tuple[int, Path]] = []
        regular_paths: list[Path] = []
        for index, path in enumerate(paths):
            if path.is_file() and path.suffix.lower() in _ALLOWED_IMAGE_EXTENSIONS | HEIF_EXTENSIONS:
                image_paths.append((index, path))
            else:
                regular_paths.append(path)
        errors: list[dict[str, str]] = []
        notices: list[dict[str, str]] = []
        file_refs: list[dict[str, str]] = []

        pcm = getattr(request.app.state, "project_chat_manager", None)
        if pcm is None:
            return JSONResponse({"error": "project chat manager unavailable"}, status_code=503)
        chat = pcm.get_chat(chat_id)
        if chat is None:
            return JSONResponse({"error": "chat not found"}, status_code=404)
        project_id = chat.project_id
        image_refs: list[str] = []
        # Match the original Finder selection even when names repeat or a
        # preceding photo becomes a file. Never send paths back to the page.
        image_source_indices: list[int] = []
        for index, path in image_paths:
            heif = path.suffix.lower() in HEIF_EXTENSIONS
            try:
                if path.stat().st_size > MAX_IMAGE_SIZE_BYTES:
                    if heif:
                        raise HeifNotConverted(None, HEIF_TOO_LARGE)
                    raise ValueError(image_too_large_message(MAX_IMAGE_SIZE_BYTES))
                try:
                    image_data = await asyncio.to_thread(
                        _read_native_file_limited, path, MAX_IMAGE_SIZE_BYTES
                    )
                except OSError as exc:
                    if heif:
                        # Handed over unread, like any other non-image drop.
                        raise HeifNotConverted(None, "Ciaobot could not read it to convert it") from exc
                    raise
                attachment = await asyncio.to_thread(pcm.save_image_upload, image_data, path.name)
                image_refs.append(attachment.path.name)
                image_source_indices.append(index)
            except HeifNotConverted as exc:
                # The dropped file is on this host already: hand the agent that
                # path, as for any other non-image drop, not the media copy.
                if exc.original is not None:
                    exc.original.unlink(missing_ok=True)
                file_refs.append(_desktop_drop_ref(pcm, chat_id, path))
                keep_paths.add(path)
                notices.append({
                    "filename": _drop_display_name(path),
                    "message": _heif_file_notice(exc.reason),
                })
            except (OSError, ValueError) as exc:
                errors.append(
                    {
                        "filename": _drop_display_name(path),
                        "error": _safe_desktop_drop_error(path, exc),
                    }
                )
        for path in regular_paths:
            if not path.is_file():
                errors.append(
                    {
                        "filename": _drop_display_name(path),
                        "error": "folders cannot be attached",
                    }
                )
                continue
            try:
                if path.suffix.lower() in chat_service.PROJECT_DOCUMENT_EXTENSIONS:
                    data = await asyncio.to_thread(
                        _read_native_file_limited, path, chat_service._PROJECT_UPLOAD_MAX_BYTES
                    )
                    entry = await asyncio.to_thread(
                        pcm.save_chat_attachment_upload, project_id, data, path.name
                    )
                    file_refs.append(_desktop_drop_ref(pcm, chat_id, Path(entry["absolute_path"])))
                else:
                    file_refs.append(_desktop_drop_ref(pcm, chat_id, path))
                    keep_paths.add(path)
            except (OSError, LookupError, RuntimeError, ValueError) as exc:
                errors.append(
                    {
                        "filename": _drop_display_name(path),
                        "error": _safe_desktop_drop_error(path, exc),
                    }
                )
        preserve_staged = True
        return JSONResponse(
            {
                "file_refs": file_refs,
                "image_refs": image_refs,
                "image_source_indices": image_source_indices,
                "errors": errors,
                "notices": notices,
            }
        )
    except (OSError, ValueError) as exc:
        return JSONResponse({"error": _safe_desktop_drop_error(Path("file"), exc)}, status_code=502)
    except Exception:
        logger.exception("Desktop drop import failed")
        return JSONResponse({"error": "desktop drop import failed"}, status_code=500)
    finally:
        if grant_id:
            _clear_desktop_drop_staging(
                request,
                grant_id,
                keep_paths=keep_paths if preserve_staged else set(),
            )


async def create_project_chat(request: Request) -> JSONResponse:
    pcm = request.app.state.project_chat_manager
    project_id = request.path_params["project_id"]
    body = await request.json()
    if "care_key" in body:
        project = pcm.get_project(project_id)
        config = request.app.state.config
        workspace = config.workspace(project.workspace) if project else None
        key = body["care_key"]
        if (not workspace or not project.is_auto or project.name != "General"
                or not isinstance(key, str) or set(body) - {"title", "care_key", "model", "mode", "provider"}):
            return JSONResponse({"error": "Invalid care discussion."}, status_code=400)
        vault = config.workspace_vault_root(workspace.name)
        scope = discussion_scope(workspace, vault)
        report = await asyncio.to_thread(read_care_report, vault)
        current = config.workspace(workspace.name)
        if (pcm.get_project(project_id) is not project or not current
                or discussion_scope(current, config.workspace_vault_root(current.name)) != scope
                or key not in _care_keys(report, scope)
                or key in pcm.care_discussions(workspace.name)):
            return JSONResponse({"error": "The care item changed. Refresh Workspace care."}, status_code=409)
        try:
            chat = pcm.create_chat(project_id, title=body.get("title", "Workspace care"),
                                   model=body.get("model"), mode=body.get("mode"),
                                   provider=body.get("provider"), _care_key=key)
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
        return JSONResponse(chat.to_dict(local=True), status_code=201)
    if "unsure_item_id" in body:
        item_id = body["unsure_item_id"]
        project = pcm.get_project(project_id)
        config = request.app.state.config
        workspace = config.workspace(project.workspace) if project else None
        if (workspace is None or not project.is_auto or project.name != "General"
                or not isinstance(item_id, str) or not is_unsure_line_id(item_id)
                or not isinstance(body.get("unsure_section"), str)
                or not isinstance(body.get("unsure_token"), str)
                or set(body) - {"title", "unsure_item_id", "unsure_section", "unsure_token"}):
            return JSONResponse({"error": "Invalid Unsure discussion."}, status_code=400)
        try:
            with registered_queue_or_none(config, workspace) as queue:
                vault = config.workspace_vault_root(workspace.name)
                scope = discussion_scope(workspace, vault)
                snapshot = read_list(vault)
                revision = snapshot.get("revision", "")
                if body["unsure_token"] != discussion_token(scope, revision):
                    return _unsure_error("The finding changed; reload the list.", 409, "line_changed")
                items = snapshot["items"]
                finding_key = next((key for key, current_id in discussion_findings(items, revision).items() if current_id == item_id), "")
                if (not finding_key or not any(i["id"] == item_id and i["section"] == body["unsure_section"] for i in items)
                        or (queue is not None and queue.question_for_item(item_id) is not None)):
                    return JSONResponse({"error": "This finding is no longer available for discussion."}, status_code=409)
                existing = pcm.unsure_discussions(workspace.name, scope).get(finding_key, [])
                if len(existing) > 1:
                    return JSONResponse({"error": "More than one discussion is linked to this finding."}, status_code=409)
                if existing:
                    return JSONResponse({**pcm.get_chat(existing[0]).to_dict(local=True), "discussion_reused": True})
                chat = pcm.create_chat(project_id, title=body.get("title", "Unsure discussion"),
                                       _unsure_scope=scope, _unsure_finding_key=finding_key,
                                       _initial_pin=(vault.resolve() / CARE_UNSURE_PATH).as_posix())
                return JSONResponse(chat.to_dict(local=True), status_code=201)
        except UnsureError as exc:
            return _unsure_error(str(exc), exc.status, exc.code)
        except MemoryProjectRefused as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=404)
        except (WorkspaceRegistryConflict, QueueLockError, OSError):
            return JSONResponse({"error": "The discussion could not be opened. Try again."}, status_code=503)
    draft = {}
    if "memory_capture_id" in body:
        from ciao.memory_queue_intake import read_draft_evidence

        capture_id = body["memory_capture_id"]
        project = pcm.get_project(project_id)
        config = request.app.state.config
        workspace = config.workspace(project.workspace) if project is not None else None
        if (
            not isinstance(capture_id, str) or re.fullmatch(r"[0-9a-f]{64}", capture_id) is None
            or workspace is None or not project.is_auto or project.name != "General"
            or any(key in body for key in ("helper", "model", "mode", "provider"))
        ):
            return JSONResponse({"error": "Invalid Memory Queue chat draft."}, status_code=400)
        try:
            await asyncio.to_thread(read_draft_evidence, config, workspace, capture_id)
        except (OSError, ValueError, WorkspaceRegistryConflict):
            return JSONResponse({"error": "Captured evidence is no longer available."}, status_code=409)
        current = config.workspace(project.workspace)
        if pcm.get_project(project_id) is not project or current is None or current.lifetime_id != workspace.lifetime_id:
            return JSONResponse({"error": "The draft's workspace changed."}, status_code=409)
        draft["_memory_draft"] = (workspace.lifetime_id, capture_id)
    helper = body.get("helper")
    if isinstance(helper, dict) and helper.get("kind") == "memory_pass":
        # A pass helper marks the chat as the engine's own housekeeping, and
        # that is what silences its notifications. The helper is the engine's
        # to write: a client that could set it could silence any chat it
        # created. Read on the raw kind, so a malformed forgery is refused
        # as well.
        return JSONResponse(
            {"error": "a memory pass helper is the engine's own"}, status_code=400
        )
    try:
        chat = pcm.create_chat(
            project_id,
            title=body.get("title", "New Chat"),
            model=body.get("model"),
            mode=body.get("mode"),
            provider=body.get("provider"),
            helper=helper,
            **draft,
        )
    except MemoryProjectRefused as exc:
        # The Memory project is app-owned: it holds the engine's own memory
        # passes, and an ordinary chat there would be silenced by the
        # project-kind half of the pass predicate without being one.
        return JSONResponse({"error": str(exc)}, status_code=400)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=404)
    payload = chat.to_dict(local=True)
    if draft:
        from ciao.memory_queue_intake import QUEUE_DRAFT_STARTER

        payload["draft_prompt"] = QUEUE_DRAFT_STARTER
    return JSONResponse(payload, status_code=201)


# ── Chats ────────────────────────────────────────────────────────────────

# The only top-level keys an ordinary `PATCH /api/chats/{id}` body may carry. A
# pin write is a dedicated body (`{"pin": {...}}`) and cannot bring any of them
# along: a pin is one shared selection per chat, so a combined write could land
# the title change and then conflict on the pin, leaving half the request
# applied. Checked by exclusion, so a new chat field does not silently become
# combinable with a pin.
_CHAT_PATCH_FIELDS = frozenset({
    "title", "model", "provider", "mode", "project_id", "thinking_level",
})


def _chat_pin_request(body: dict) -> tuple[str, int]:
    """Validate a `{"pin": {...}}` chat PATCH body. Returns ``(path, revision)``.

    Deliberately separate from `update_chat`: pins are one shared selection per
    chat with their own optimistic-concurrency revision, so they get their own
    parser rather than an extra optional argument on a function whose `None`
    already means "leave this field alone" — which is precisely the ambiguity an
    empty pin path would otherwise collide with.

    Raises ``ValueError`` with a caller-facing message for every malformed
    shape. The path itself is *not* resolved here: a nonempty path has to go
    through the viewer's exact resolver, and an empty one must not touch the
    filesystem at all so a deleted file can still be closed.
    """
    if set(body) - {"pin"}:
        raise ValueError(
            "pin cannot be combined with other chat updates "
            f"(ordinary fields: {', '.join(sorted(_CHAT_PATCH_FIELDS))})"
        )
    pin = body["pin"]
    if not isinstance(pin, dict):
        raise ValueError("pin must be an object")
    extra = set(pin) - {"path", "expected_revision"}
    if extra:
        raise ValueError(
            f"pin has unknown keys: {', '.join(sorted(extra))} "
            "(allowed: path, expected_revision)"
        )
    raw_path = pin.get("path")
    if not isinstance(raw_path, str):
        raise ValueError("pin.path must be a string")
    if any(unicodedata.category(c) == "Cc" for c in raw_path):
        # Control characters only (NUL included), matching the folder listing.
        # `str.isprintable()` would also refuse U+202F, the space macOS puts in
        # screenshot names, so a folder the browser lists could not be pinned.
        # The empty-path branch skips the resolver, so this check lives here.
        raise ValueError("pin.path contains characters that cannot be a path")
    revision = pin.get("expected_revision")
    # bool is an int subclass, so `True` must not be read as revision 1.
    if (
        not isinstance(revision, int)
        or isinstance(revision, bool)
        or revision < 0
    ):
        raise ValueError("pin.expected_revision must be a non-negative integer")
    return raw_path.strip(), revision


def _unsupported_file_type(operation: str, extension: str) -> JSONResponse:
    if extension in {"", "."}:
        reason = "the file has no extension"
    elif re.fullmatch(r"\.[a-z0-9_+-]{1,32}", extension):
        reason = f"the {extension} file extension is unsupported"
    else:
        reason = "the file extension is unsupported"
    return JSONResponse({"error": f"Cannot {operation}: {reason}."}, status_code=415)


def _resolve_pin_path(config, raw_path: str, *, agent_root: Path | None = None) -> Path | Response:
    """Resolve a nonempty manual pin path to the identity that gets stored.

    Reuses the viewer's resolver with fuzzy matching off. A pin is an identity
    key held for as long as the chat lives and matched exactly against later
    dismissals and agent surfaces, so a fuzzy hit would store a path nobody
    asked for. `_resolve_workspace_path` returns a real file only, so a
    directory is answered with its own 404 and needs no second check here.
    """
    roots = _allowed_roots(config)
    if agent_root is not None:
        roots = [agent_root, *roots]
    resolved = _resolve_workspace_path(roots, raw_path, allow_fuzzy=False)
    if isinstance(resolved, Response):
        return resolved
    extension = resolved.suffix.lower()
    if extension not in _WORKSPACE_PINNABLE_EXTS:
        return _unsupported_file_type("pin this file", extension)
    return resolved


def _chat_memory_source(pcm: ProjectChatManager, chat: ChatInfo) -> dict[str, Any] | None:
    """The small source record Home needs for an open memory pass."""
    if chat.helper.get("kind") != "memory_pass":
        return None
    source = pcm.get_chat(str(chat.helper.get("source_chat_id") or ""))
    if source is None:
        return None
    return {
        "chat_id": source.chat_id,
        "title": source.title,
        "created_at": source.created_at,
        "last_activity_at": source.last_activity_at,
        "archive_path": source.archive_path,
    }


async def list_all_chats(request: Request) -> JSONResponse:
    pcm = request.app.state.project_chat_manager
    # `?active_only=1` skips archived chats. The PWA's frequent syncLatest poll
    # uses it: the archive can be huge (thousands of rows) and is not needed to
    # keep the sidebar/home in sync — archived rows are already held locally and
    # loaded on demand. Filter before sorting and skip session probes.
    active_only = request.query_params.get("active_only") in {"1", "true"}
    if active_only:
        rows = []
        for chat in pcm.list_chats(active_only=True):
            row = chat.to_dict(local=True)
            source = _chat_memory_source(pcm, chat)
            if source is not None:
                row["memory_source"] = source
            rows.append(row)
    else:
        rows = pcm.list_chats_dicts()
    await pcm.add_archive_flags(rows)
    return JSONResponse(rows)


async def search_chats(request: Request) -> JSONResponse:
    """Search bounded saved transcript text in one registered workspace."""
    if not _state_change_origin_allowed(request):
        return JSONResponse({"error": "forbidden origin"}, status_code=403)
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > 4096:
            return JSONResponse({"error": "request body too large"}, status_code=413,
                                headers={"Cache-Control": "no-store"})
    try:
        body = json.loads(raw)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return JSONResponse({"error": "invalid JSON body"}, status_code=400,
                            headers={"Cache-Control": "no-store"})
    if not isinstance(body, dict):
        return JSONResponse({"error": "body must be a JSON object"}, status_code=400,
                            headers={"Cache-Control": "no-store"})
    workspace, query, cursor = body.get("workspace"), body.get("q"), body.get("cursor")
    if (not isinstance(workspace, str) or not isinstance(query, str)
            or (cursor is not None and not isinstance(cursor, str))):
        return JSONResponse({"error": "workspace, q, and cursor must be text"}, status_code=400,
                            headers={"Cache-Control": "no-store"})
    query = query.strip()
    if not 2 <= len(query) <= 200:
        return JSONResponse({"error": "q must be 2 to 200 characters"}, status_code=400,
                            headers={"Cache-Control": "no-store"})
    if cursor is not None and (not cursor or len(cursor) > 2048):
        return JSONResponse({"error": "invalid cursor"}, status_code=400,
                            headers={"Cache-Control": "no-store"})
    config = request.app.state.config
    if config.workspace(workspace) is None:
        return JSONResponse({"error": "workspace not found"}, status_code=404,
                            headers={"Cache-Control": "no-store"})
    pcm = request.app.state.project_chat_manager
    try:
        result = await run_read(
            "chat-search:" + hashlib.sha256(
                json.dumps([workspace, query.casefold(), cursor], separators=(",", ":")).encode()
            ).hexdigest(),
            lambda: transcript_service.search_workspace_chats(pcm, workspace, query, cursor),
        )
    except ValueError:
        return JSONResponse({"error": "invalid cursor"}, status_code=400,
                            headers={"Cache-Control": "no-store"})
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


async def chat_detail(request: Request) -> Response:
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    if request.method == "GET":
        chat = pcm.get_chat(chat_id)
        if chat is None:
            return JSONResponse({"error": "not found"}, status_code=404)
        row = chat.to_dict(local=True if chat.archived else pcm.is_session_local(chat))
        await pcm.add_archive_flags([row])
        source = _chat_memory_source(pcm, chat)
        if source is not None:
            row["memory_source"] = source
        return JSONResponse(row)
    if request.method == "DELETE":
        import logging
        # Log who deletes a chat so an unexpected deletion is auditable: the
        # explicit close (only_if_empty) vs a plain DELETE.
        logging.getLogger("ciao.web.routes").info(
            "chat DELETE %s only_if_empty=%r", chat_id,
            request.query_params.get("only_if_empty"),
        )
        # `only_if_empty` is how closing a chat discards a never-used draft.
        # The check has to happen here: "empty" means default title, no user
        # turns, no session and no live stream, and `user_turn_count` is not
        # in any payload the PWA receives — a client-side approximation of the
        # rule deletes chats the server would have kept.
        if request.query_params.get("only_if_empty") in {"1", "true"}:
            if not pcm.is_empty_chat(chat_id):
                return JSONResponse({"ok": False, "deleted": False, "reason": "not empty"})
        try:
            ok = pcm.delete_chat(chat_id)
        except RecoveryLifecycleConflict as exc:
            return JSONResponse({"error": str(exc)}, status_code=409)
        logging.getLogger("ciao.web.routes").info("chat DELETE %s -> ok=%r", chat_id, ok)
        return JSONResponse({"ok": ok, "deleted": ok})
    # PATCH
    # The body is read once, here, and it has to be a JSON object before
    # anything else happens: a chat update is a set of named fields, and
    # a body that is malformed JSON, or JSON that is not an object, has
    # no fields to read. Refusing it here is what keeps a 500 out of a
    # request the engine was going to refuse anyway.
    #
    # Both refusals are static strings, and the raw body is never echoed:
    # it can carry a command, a credential or a private path, and an
    # error string ends up in a log line and a browser console.
    try:
        body = await request.json()
    except ValueError:
        # `json.JSONDecodeError` and a `UnicodeDecodeError` on a body
        # that is not UTF-8 are both `ValueError`s.
        return JSONResponse({"error": "invalid JSON body"}, status_code=400)
    if not isinstance(body, dict):
        return JSONResponse({"error": "body must be a JSON object"}, status_code=400)
    if "archive_suggestion_dismissed" in body or "temporary" in body:
        if (body.keys() - {"archive_suggestion_dismissed", "temporary"}
                or body.get("archive_suggestion_dismissed") is not True
                or not isinstance(body.get("temporary", False), bool)):
            return JSONResponse({"error": "expected archive_suggestion_dismissed: true"}, status_code=400)
        chat = pcm.get_chat(chat_id)
        if chat is None:
            return JSONResponse({"error": "not found"}, status_code=404)
        pcm.dismiss_archive_suggestion(chat, temporary=body.get("temporary", False))
        return JSONResponse(chat.to_dict(local=pcm.is_session_local(chat)))
    # A pin write is its own body shape, not another `update_chat` field
    # (#1118). It never falls through to `update_chat`, so `path: ""` cannot be
    # read as "no change" there.
    if "pin" in body:
        return await _chat_pin_patch(request, pcm, chat_id, body)
    # A model id is user-controlled and can reach a status line, so it is bounded as a
    # delegation's is. None leaves the chat's model alone.
    model = body.get("model")
    if isinstance(model, str) and len(model) > MAX_MODEL_ID_CHARS:
        return JSONResponse(
            {"error": f"model must be text of at most {MAX_MODEL_ID_CHARS} characters"},
            status_code=400,
        )
    try:
        chat = pcm.update_chat(
            chat_id,
            title=body.get("title"),
            model=body.get("model"),
            provider=body.get("provider"),
            mode=body.get("mode"),
            project_id=body.get("project_id"),
            thinking_level=body.get("thinking_level"),
        )
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    if chat is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    return JSONResponse(chat.to_dict(local=pcm.is_session_local(chat)))


async def _chat_pin_patch(
    request: Request, pcm, chat_id: str, body: dict
) -> Response:
    """`PATCH /api/chats/{id}` with a `{"pin": {...}}` body (#1118).

    Sets or closes the chat's pinned file. Reuses the existing signed-session,
    origin-gated route: pins get no new endpoint and no auth exception.
    A path ending in a slash pins a folder instead (see the branch below).

    Ordering is deliberate. Shape first (400), then existence (404) *before*
    any filesystem probing, then the resolver, and only then the write: a
    nonexistent chat must not be answerable as "that file does not exist", and
    an invalid body must not cost a `resolve()`.

    The empty path never touches the filesystem, which is what lets a user
    close a pin whose file has since been deleted.
    """
    try:
        raw_path, expected_revision = _chat_pin_request(body)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)

    if pcm.get_chat(chat_id) is None:
        return JSONResponse({"error": "not found"}, status_code=404)

    path = ""
    if raw_path:
        if raw_path.endswith(("/", "\\")):
            # A trailing slash pins a folder: confined to the roots the folder
            # browser lists (GET /api/workspace-dir?chat_id=), stored with one
            # trailing "/" so every client can tell it from a file pin.
            chat = pcm.get_chat(chat_id)  # non-None: checked above
            candidates = _chat_dir_root_candidates(request.app.state.config, pcm, chat)
            folder: tuple[Path, tuple[str, Path]] | Response = await asyncio.to_thread(
                lambda: _resolve_dir_target(_distinct_dir_roots(candidates), raw_path)
            )
            if isinstance(folder, Response):
                return folder
            posix = folder[0].as_posix()
            path = posix if posix.endswith("/") else f"{posix}/"
        else:
            resolved = _resolve_pin_path(
                request.app.state.config, raw_path, agent_root=pcm._agent_root_for_chat(chat_id)
            )
            if isinstance(resolved, Response):
                return resolved
            # Store the canonical absolute POSIX identity: relative and `~` forms
            # would not match a later surface or dismissal of the same file.
            path = resolved.as_posix()

    try:
        # Raises ChatPinConflictError before mutating anything when the quoted
        # revision is stale, so a 409 leaves the newer selection untouched.
        pcm.set_chat_pin(chat_id, path, expected_revision=expected_revision)
    except ChatPinConflictError as exc:
        return JSONResponse(
            {"error": "pin_revision_conflict", "pin": exc.pin}, status_code=409
        )
    except Exception as exc:
        # The write rolled back in the manager; report the failure rather than
        # a 200 for a pin that is not on disk.
        logger.exception("Failed to persist pin for chat %s", chat_id)
        return JSONResponse({"error": f"Failed to set pin: {exc}"}, status_code=500)
    chat = pcm.get_chat(chat_id)
    if chat is None:  # pragma: no cover — deleted between the checks above
        return JSONResponse({"error": "not found"}, status_code=404)
    return JSONResponse(chat.to_dict(local=pcm.is_session_local(chat)))


async def chat_new_session(request: Request) -> JSONResponse:
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    try:
        chat = pcm.new_session(chat_id)
    except RecoveryLifecycleConflict as exc:
        return JSONResponse({"error": str(exc)}, status_code=409)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    if chat is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    return JSONResponse(chat.to_dict(local=True))


async def chat_handover(request: Request) -> JSONResponse:
    """Explicitly continue a chat on a fresh provider session."""
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    body = await request.json()
    provider = str(body.get("provider", "")).strip()
    model = str(body.get("model", "")).strip()
    if len(model) > MAX_MODEL_ID_CHARS:
        return JSONResponse(
            {"error": f"model must be text of at most {MAX_MODEL_ID_CHARS} characters"},
            status_code=400,
        )
    try:
        chat = pcm.handover_chat(chat_id, provider=provider, model=model)
    except RecoveryLifecycleConflict as exc:
        return JSONResponse({"error": str(exc)}, status_code=409)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    if chat is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    return JSONResponse(chat.to_dict(local=pcm.is_session_local(chat)))


async def chat_fork(request: Request) -> JSONResponse:
    """Create an independent chat from history through one final answer."""
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "Invalid JSON body"}, status_code=400)
    if not isinstance(body, dict):
        return JSONResponse({"error": "JSON body must be an object"}, status_code=400)
    messages = body.get("messages")
    if not isinstance(messages, list):
        return JSONResponse({"error": "messages must be a list"}, status_code=400)
    turn_index = body.get("turn_index")
    if (
        not isinstance(turn_index, int)
        or isinstance(turn_index, bool)
        or turn_index < 0
    ):
        return JSONResponse(
            {"error": "turn_index must be a non-negative integer"},
            status_code=400,
        )
    try:
        fork = pcm.fork_chat(
            chat_id,
            messages=[row for row in messages if isinstance(row, dict)],
            turn_index=turn_index,
        )
    except KeyError:
        return JSONResponse({"error": "not found"}, status_code=404)
    except ValueError as exc:
        status = 404 if str(exc) == "Source project not found" else 400
        return JSONResponse({"error": str(exc)}, status_code=status)
    except Exception as exc:
        logger.exception("Failed to fork chat %s", chat_id)
        return JSONResponse({"error": f"Failed to fork chat: {exc}"}, status_code=500)
    return JSONResponse(fork.to_dict(local=True))


async def chat_continue(request: Request) -> JSONResponse:
    """Create a new active chat that continues from an archived chat."""
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    try:
        chat = pcm.continue_archived_chat(chat_id)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    except Exception as exc:
        return JSONResponse({"error": f"Failed to continue chat: {exc}"}, status_code=500)
    return JSONResponse(chat.to_dict(local=pcm.is_session_local(chat)))


async def chat_retry(request: Request) -> JSONResponse:
    """Manage deferred retry state for a chat."""
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    body = await request.json()
    if not isinstance(body, dict):
        return JSONResponse({"error": "body must be an object"}, status_code=400)
    action = str(body.get("action", "try_now"))
    request_id = body.get("request_id")
    if action == "issue_recovery_request":
        if set(body) != {"action"} or len(chat_id) > 128:
            return JSONResponse({"error": "invalid recovery request"}, status_code=400)
        try:
            record, _ = await asyncio.to_thread(pcm.recovery_request_record, chat_id, None)
        except RecoveryRequestChatNotFound:
            return JSONResponse({"error": "not found"}, status_code=404)
        except (OSError, ValueError):
            return JSONResponse({"status": "unknown"}, status_code=503)
        return JSONResponse({"request_id": record["request_id"], "expires": record["expires"]})
    if "request_id" in body or action == "recovery_request_status":
        if (len(chat_id) > 128 or not isinstance(request_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", request_id)
                or action not in {"recovery_request_status", "continue_recovery", "continue_recovery_now"}):
            return JSONResponse({"error": "invalid recovery request"}, status_code=400)
        if action == "recovery_request_status":
            if set(body) != {"action", "request_id"}:
                return JSONResponse({"error": "invalid recovery request"}, status_code=400)
            intent = None
        else:
            failure_id = body.get("failure_id")
            if (set(body) != {"action", "failure_id", "request_id"} or not isinstance(failure_id, str)
                    or not failure_id or len(failure_id) > 128):
                return JSONResponse({"error": "invalid recovery request"}, status_code=400)
            intent = {"action": action, "failure_id": failure_id}
        # Cancellation cannot stop a worker thread. Retain the whole handler's
        # ownership until admission, effects, and terminal writes have all finished.
        operation = asyncio.create_task(_chat_recovery_request(request, body, intent))
        cancelled = False
        while True:
            try:
                response = await asyncio.shield(operation)
                break
            except asyncio.CancelledError:
                cancelled = True
                if operation.cancelled():
                    raise
        if cancelled:
            raise asyncio.CancelledError
        return response
    return await _chat_retry_action(request, body)


async def _chat_recovery_request(
    request: Request, body: dict[str, Any], intent: dict[str, str] | None,
) -> JSONResponse:
    pcm = request.app.state.project_chat_manager
    chat_id, request_id = request.path_params["chat_id"], body["request_id"]

    async def receipt(**kwargs: Any) -> tuple[dict[str, Any], bool]:
        # An executor Future (not a Task) also survives shutdown cancelling all
        # asyncio Tasks. Never close the ownership handle while its worker runs.
        pending = asyncio.get_running_loop().run_in_executor(
            None, functools.partial(pcm.recovery_request_record, chat_id, request_id, intent=intent, **kwargs)
        )
        cancelled = False
        result: tuple[dict[str, Any], bool]
        while True:
            try:
                result = await asyncio.shield(pending)
                break
            except asyncio.CancelledError:
                cancelled = True
        if cancelled:
            raise asyncio.CancelledError
        return cast(tuple[dict[str, Any], bool], result)

    with contextlib.ExitStack() as lifetime:
        try:
            record, admitted = await receipt(lifetime=lifetime)
        except RecoveryRequestConflict:
            return JSONResponse({"error": "request ID conflict"}, status_code=409)
        except RecoveryRequestChatNotFound:
            return JSONResponse({"error": "not found", "request_id": request_id, "status": "unknown"}, status_code=404)
        except (OSError, ValueError):
            return JSONResponse({"request_id": request_id, "status": "unknown"}, status_code=503)
        if not admitted:
            status = record.get("status", "unknown")
            response = {"request_id": request_id, "status": status}
            if status == "completed":
                response["result"] = record.get("result")
            code = 503 if status == "unknown" else (200 if body["action"] == "recovery_request_status" or status == "completed" else (409 if status == "cancelled" else 202))
            return JSONResponse(response, status_code=code)
        try:
            inner = await _chat_retry_action(request, {key: value for key, value in body.items() if key != "request_id"})
            if inner.status_code >= 500:
                await receipt(outcome_unknown=True)
                return JSONResponse({"request_id": request_id, "status": "unknown"}, status_code=503)
            result = {"http_status": inner.status_code}
            record, _ = await receipt(result=result)
        except Exception:
            try:
                await receipt(outcome_unknown=True)
            except Exception:
                pass
            return JSONResponse({"request_id": request_id, "status": "unknown"}, status_code=503)
        return JSONResponse({"request_id": request_id, "status": record["status"], "result": record.get("result")})


async def _chat_retry_action(request: Request, body: dict[str, Any]) -> JSONResponse:
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    action = str(body.get("action", "try_now"))
    schedule_id = body.get("schedule_id")
    if "require_empty" in body and action != "set":
        return JSONResponse({"error": "require_empty is only valid for set"}, status_code=400)
    if "schedule_id" in body and (action not in {"stop", "try_now"} or not isinstance(schedule_id, str) or not schedule_id):
        return JSONResponse({"error": "invalid schedule_id"}, status_code=400)
    if action == "stop":
        status = pcm.recovery_status(chat_id)
        if status and status["mode"] == "continue_recovery" and status["status"] == "pending":
            return JSONResponse({"error": "use stop_recovery with the observed recovery_id"}, status_code=409)
        try:
            chat = pcm.stop_chat_retry(chat_id, allow_recovery=False, **({"schedule_id": schedule_id} if schedule_id is not None else {}))
        except ValueError:
            return JSONResponse({"error": "recovery is in flight or changed"}, status_code=409)
    elif action == "stop_recovery":
        recovery_id = body.get("recovery_id")
        if set(body) != {"action", "recovery_id"} or not isinstance(recovery_id, str) or not recovery_id:
            return JSONResponse({"error": "only action and recovery_id are accepted"}, status_code=400)
        if not pcm.stop_recovery(chat_id, recovery_id):
            return JSONResponse({"error": "recovery is in flight, changed, or not pending"}, status_code=409)
        return JSONResponse({"stopped": True})
    elif action == "recovery_status":
        if set(body) != {"action"}:
            return JSONResponse({"error": "only action is accepted"}, status_code=400)
        try:
            status = pcm.recovery_status(chat_id)
        except (OSError, ValueError):
            return JSONResponse({"error": "recovery status unavailable"}, status_code=503)
        if status is None:
            return JSONResponse({"error": "not found"}, status_code=404)
        return JSONResponse(status)
    elif action == "set":
        if "require_empty" in body and body["require_empty"] is not True:
            return JSONResponse({"error": "require_empty must be true"}, status_code=400)
        prompt = str(body.get("prompt", ""))
        if body.get("require_empty") is True and not prompt.strip():
            return JSONResponse({"error": "prompt is required"}, status_code=400)
        images = [str(x) for x in body.get("images", []) if str(x)]
        chat = pcm.set_chat_retry(chat_id, prompt, image_refs=images, reason="manual",
                                  _prompt_parts=(("", prompt.strip()),),
                                  **({"require_empty": True} if body.get("require_empty") is True else {}))
        if chat is None and body.get("require_empty") is True and pcm.get_chat(chat_id) is not None:
            return JSONResponse({"error": "retry slot is not empty or unavailable"}, status_code=409)
    elif action in {"continue_recovery", "continue_recovery_now"}:
        failure_id = body.get("failure_id")
        if set(body) != {"action", "failure_id"} or not isinstance(failure_id, str) or not failure_id:
            return JSONResponse({"error": "only action and failure_id are accepted"}, status_code=400)
        chat = pcm.get_chat(chat_id)
        if chat is None:
            return JSONResponse({"error": "not found"}, status_code=404)
        if getattr(chat, "memory_draft", None):
            return JSONResponse({"error": "Use an attended send or Retry now for this Queue draft."}, status_code=409)
        if chat.failure_id != failure_id or not chat.session_id or not chat.last_error or chat.last_response_status != "error":
            return JSONResponse({"error": "failure or session changed, chat is busy, or a retry is pending"}, status_code=409)
        if chat.failure_resend:
            # The failed request never reached the agent: "continue" would answer
            # a turn it never saw. The request is re-sent with `resend_failed`.
            return JSONResponse(
                {"error": "the failed request never reached the agent; use resend_failed", "code": "resend_required"},
                status_code=409,
            )
        if chat.retry_status == "pending":
            if action != "continue_recovery_now" or not pcm._valid_recovery_retry(chat) or chat.retry_recovery == "":
                return JSONResponse({"error": "retry already pending"}, status_code=409)
        else:
            try:
                armed = pcm.schedule_continue_recovery(chat_id, chat.session_id, chat.last_error, chat.user_turn_count, failure_id, manual=action == "continue_recovery_now")
            except RecoveryOutcomeUnknown:
                return JSONResponse({"error": "recovery outcome unknown", "code": "recovery_outcome_unknown"}, status_code=503)
            if not armed:
                return JSONResponse({"error": "failure or session changed, chat is busy, or a retry is pending"}, status_code=409)
        if action == "continue_recovery_now" and pcm.try_chat_retry_now(chat_id) is None:
            return JSONResponse({"error": "recovery not started"}, status_code=409)
    elif action in {"resend_failed", "confirm_replay"}:
        failure_id = body.get("failure_id")
        if set(body) != {"action", "failure_id"} or not isinstance(failure_id, str) or not failure_id:
            return JSONResponse({"error": "only action and failure_id are accepted"}, status_code=400)
        chat = pcm.get_chat(chat_id)
        if chat is None:
            return JSONResponse({"error": "not found"}, status_code=404)
        if pcm.resend_failed_turn(chat_id, failure_id, confirm_replay=action == "confirm_replay") is None:
            return JSONResponse(
                {"error": "failure changed, chat is busy, or a retry is pending"}, status_code=409,
            )
        chat = pcm.get_chat(chat_id)
    elif action == "try_now":
        chat = pcm.get_chat(chat_id)
        draft_intent = {"_confirmed_draft": True} if (
            getattr(chat, "memory_draft", None) and body.get("action") == "try_now" and schedule_id is not None
        ) else {}
        stream = pcm.try_chat_retry_now(
            chat_id, **({"schedule_id": schedule_id} if schedule_id is not None else {}), **draft_intent,
        )
        chat = pcm.get_chat(chat_id)
        if chat is not None and stream is None and (schedule_id is not None or chat.retry_status == "pending"):
            return JSONResponse({"error": "retry not started"}, status_code=409)
    else:
        return JSONResponse({"error": "unknown retry action"}, status_code=400)
    if chat is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    return JSONResponse(chat.to_dict(local=pcm.is_session_local(chat)))


async def chat_stop(request: Request) -> JSONResponse:
    """Stop an in-flight turn over plain HTTP.

    The websocket ``stop`` message (see routes_chat.py) is the normal path,
    but it depends on that chat's socket being connected at the moment the
    user clicks Stop. A socket cycling through reconnects (e.g. the per-chat
    liveness watchdog force-reconnecting under load) can swallow the message
    indefinitely with no visible error, leaving a turn nobody can interrupt.
    This route reaches ``stop_chat`` independently of any socket state.
    """
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    if pcm.get_chat(chat_id) is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    stopped = await pcm.stop_chat(chat_id)
    return JSONResponse({"stopped": stopped})


async def chat_prompt(request: Request) -> JSONResponse:
    """Send a prompt to start a model turn in the chat (background task)."""
    from ciao.models import ImageAttachment

    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    body = await request.json()
    prompt = body.get("prompt", "")
    if not isinstance(prompt, str) or not prompt.strip():
        return JSONResponse({"error": "prompt is required"}, status_code=400)

    chat = pcm.get_chat(chat_id)
    if chat is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    if chat.archived:
        # Reject before starting a doomed stream: stream_chat would raise
        # "Cannot send messages to an archived chat" from the background
        # task, producing a server traceback + a raw error bubble. Same
        # guard the loop dispatcher uses (issue #126).
        return JSONResponse(
            {"error": "chat is archived", "archived": True}, status_code=409
        )

    refs = body.get("images") or []
    if not isinstance(refs, list) or not all(isinstance(ref, str) and ref for ref in refs):
        return JSONResponse({"error": "images must be a list of image refs"}, status_code=400)
    images: list[ImageAttachment] = []
    for ref in refs:
        attachment = pcm.resolve_image_ref(ref)
        if attachment is None:
            # Refuse rather than send without it: the sender believes the
            # image is attached (an expired or mistyped ref from /images).
            return JSONResponse({"error": f"image not found: {ref[:80]}"}, status_code=400)
        images.append(attachment)

    try:
        draft_intent = {"_memory_draft_intent": "foreground"} if getattr(chat, "memory_draft", None) else {}
        if not (
            pcm.queue_background_followup(chat_id, prompt, images or None)
            or pcm.queue_message(chat_id, prompt, images or None)
        ):
            pcm.start_stream(chat_id, prompt, images=images or None, **draft_intent)
    except ChatTurnClosingError as exc:
        return JSONResponse({"error": str(exc), "retryable": True}, status_code=409)
    except Exception as exc:
        logger.exception("Failed to start stream for %s", chat_id)
        return JSONResponse({"error": str(exc)}, status_code=500)

    return JSONResponse({"ok": True, "chat_id": chat_id})


async def chat_compact(request: Request) -> JSONResponse:
    """Compact the chat's provider session to shrink its context window.

    Runs as a stream like any turn, so the PWA sees the same status and result
    events. A chat with no provider session yet has nothing to compact, and a
    chat with a live user turn must wait for it to finish.
    """
    from ciao.models import COMPACT_COMMAND

    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    chat = pcm.get_chat(chat_id)
    if chat is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    if chat.archived:
        return JSONResponse(
            {"error": "chat is archived", "archived": True}, status_code=409
        )
    active = pcm.get_active_stream(chat_id)
    # A between-turns drain is background work that a real run replaces.
    if active is not None and not active.background:
        return JSONResponse({"error": "chat is busy"}, status_code=409)
    if not chat.session_id:
        return JSONResponse({"error": "nothing to compact yet"}, status_code=409)

    try:
        pcm.start_stream(chat_id, COMPACT_COMMAND, compact=True)
    except ValueError as exc:
        # An open question the user has not answered yet.
        return JSONResponse({"error": str(exc)}, status_code=409)
    except Exception as exc:
        logger.exception("Failed to start compaction for %s", chat_id)
        return JSONResponse({"error": str(exc)}, status_code=500)

    return JSONResponse({"ok": True, "chat_id": chat_id})


async def chat_mark_read(request: Request) -> JSONResponse:
    """Mark a chat as read on the server. Emits a chat_read event so other
    tabs/devices clear their unread state, and cancels any pending delayed
    push for this chat.
    """
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    chat = pcm.mark_read(chat_id)
    if chat is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    return JSONResponse({"ok": True, "last_read_at": chat.last_read_at})


async def chat_mark_unread(request: Request) -> JSONResponse:
    """Mark a chat as unread on purpose ("come back to this"). Clears the
    server-side read stamp and emits a chat_unread event so other tabs and
    devices raise their unread state too.
    """
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    chat = pcm.mark_unread(chat_id)
    if chat is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    return JSONResponse({"ok": True, "last_read_at": chat.last_read_at})


async def chats_mark_all_read(request: Request) -> JSONResponse:
    """Mark every unread, non-archived chat as read. Returns the affected ids."""
    pcm = request.app.state.project_chat_manager
    touched = pcm.mark_all_read()
    return JSONResponse({"ok": True, "chat_ids": touched})


async def chat_archive(request: Request) -> JSONResponse:
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    try:
        body = await request.json() if await request.body() else {}
    except ValueError:
        return JSONResponse({"error": "invalid JSON body"}, status_code=400)
    if not isinstance(body, dict) or body.keys() - {"archive_if_unchanged"}:
        return JSONResponse({"error": "invalid archive request"}, status_code=400)
    expected = body.get("archive_if_unchanged")
    if body and (not isinstance(expected, str) or not expected.strip()):
        return JSONResponse({"error": "expected last_activity_at string"}, status_code=400)
    # Capture chat/project metadata BEFORE archive_chat() mutates the chat
    # (it flips ``archived=True`` but leaves project_id intact).
    chat_meta = pcm.get_chat(chat_id)
    project_meta = (
        pcm.get_project(chat_meta.project_id) if chat_meta is not None else None
    )
    from ciao.interaction_learning import archive_request

    attribution = "manual"
    if expected is not None:
        attribution = "accepted" if getattr(chat_meta, "archive_suggested_at", "") == expected else "age_review"
    token = archive_request.set((chat_id, attribution))
    try:
        if expected is not None:
            outcome = await pcm.archive_if_unchanged(chat_meta, expected) if chat_meta else None
            if outcome is None:
                return JSONResponse({"error": "chat no longer available"}, status_code=409)
        else:
            outcome = await pcm.archive_chat(chat_id)
    except RecoveryLifecycleConflict as exc:
        return JSONResponse({"error": str(exc)}, status_code=409)
    finally:
        archive_request.reset(token)
    if outcome is not None:
        await pcm.run_archive_postprocess(chat_id, outcome, chat_meta, project_meta)
    return JSONResponse({
        "ok": True,
        "archived_to": str(outcome.path) if outcome is not None else None,
        # The initiating client clears the active pane as soon as this response
        # arrives. Return the memory-pass record as well as publishing it over
        # /ws/events, so that client cannot miss it in the archive/event race.
        "postprocess": (
            dict(chat_meta.postprocess)
            if chat_meta and chat_meta.postprocess
            else None
        ),
    })


_MSG_PAGE_DEFAULT_LIMIT = 50
_HISTORY_GZIP_MIN_BYTES = 16 * 1024
_MSG_PAGE_MAX_LIMIT = 200


def accepts_gzip(value: str) -> bool:
    """Require an explicit gzip token with positive quality."""
    for item in value.split(","):
        token, _, parameters = item.strip().partition(";")
        if token.strip().lower() != "gzip":
            continue
        for parameter in parameters.split(";"):
            key, equals, raw = parameter.strip().partition("=")
            if equals and key.strip().lower() == "q":
                try:
                    return 0 < float(raw.strip()) <= 1
                except ValueError:
                    return False
        return True
    return False


def _request_params(request: Request) -> QueryParams:
    """Query params tolerant of hand-built request scopes.

    Real HTTP requests always carry ``scope["query_string"]``, but unit tests
    construct bare scopes; Starlette's ``query_params`` raises KeyError there.
    """
    raw = request.scope.get("query_string", b"")
    return QueryParams(parse_qsl(raw.decode("latin-1")))


def _activity_revision(key: str, slot: int, run: list[dict]) -> str:
    digest = hashlib.sha256(f"{key}:{slot}:".encode())
    digest.update(json.dumps(run, ensure_ascii=False, separators=(",", ":")).encode())
    return digest.hexdigest()


def _intact_run(run: list[dict]) -> list[dict]:
    """A run that keeps its tool detail, without bytes history never renders.

    The reducer keeps a subagent's own prose out of the transcript, and joins
    text deltas, so drop the former and send adjacent pieces as one event.
    """
    result: list[dict] = []
    parts: list[str] = []
    for event in run:
        kind = event["type"]
        if kind.startswith(("REASONING_", "TEXT_MESSAGE_")):
            if event.get("subagentRunId") or (event.get("ciao") or {}).get("parent_tool_use_id"):
                continue
            last = result[-1] if result else {}
            if (kind in {"REASONING_MESSAGE_CONTENT", "TEXT_MESSAGE_CONTENT"} and last.get("type") == kind
                    and last.get("messageId") == event.get("messageId") and last.get("ciao") == event.get("ciao")):
                parts.append(event["delta"])
                continue
        if len(parts) > 1:
            result[-1] = {**result[-1], "delta": "".join(parts)}
        parts = [event["delta"]] if kind in {"REASONING_MESSAGE_CONTENT", "TEXT_MESSAGE_CONTENT"} else []
        result.append(event)
    if len(parts) > 1:
        result[-1] = {**result[-1], "delta": "".join(parts)}
    return result


def _collapsed_run(run: list[dict], key: str, slot: int) -> list[dict]:
    """Keep the reducer's text boundaries, visible cards and terminal facts.

    Detail replays one run in isolation. An earlier run's child tool would
    become a foreground row there, shifting every subsequent tool ordinal.
    Keep such runs intact so expansion and forks use the page's grouping.
    """
    if (run[0]["type"] != "RUN_STARTED" or not run[0].get("runId")
            or not any(e["type"] in {"RUN_FINISHED", "RUN_ERROR"} for e in run)):
        return _intact_run(run)
    result = [run[0]]
    preserved: set[str] = set()
    skills: set[str] = set()
    agents: set[str] = set()
    workflows: set[str] = set()
    workflow_agents: set[str] = set()
    nested: set[str] = set()
    shells: set[str] = set()
    ordinary: set[str] = set()
    batch: dict | None = None
    previous_call = ""
    thinking = False
    deferred = False
    for index, event in enumerate(run[1:], 1):
        kind = event["type"]
        if kind in {"RUN_FINISHED", "RUN_ERROR"}:
            result.extend(run[index:])
            break
        details = event.get("ciao") or {}
        child = event.get("subagentRunId") or details.get("parent_tool_use_id")
        call = event.get("toolCallId", "")
        if kind in {"TOOL_CALL_START", "SUBAGENT_STARTED"}:
            parent = event.get("parentSubagentRunId") if kind == "SUBAGENT_STARTED" else child
            if parent and parent not in agents and parent not in workflow_agents:
                return _intact_run(run)
        if kind == "REASONING_MESSAGE_CONTENT":
            if not child and not thinking and event["delta"].strip():
                result.append({**event, "delta": "…"})
                thinking = deferred = True
                batch = None
            continue
        if kind == "TEXT_MESSAGE_CONTENT":
            if child:
                continue
            batch = None
            thinking = False
            last = result[-1]
            if (last["type"] == kind and last["messageId"] == event["messageId"]
                    and last.get("ciao") == event.get("ciao")):
                last["delta"].append(event["delta"])
            else:
                result.append({**event, "delta": [event["delta"]]})
            continue
        if kind.startswith(("REASONING_", "TEXT_MESSAGE_")):
            continue
        if kind == "TOOL_CALL_START":
            name = event["toolCallName"].strip().lower()
            if name == "workflow" and not child:
                workflows.add(call)
            if name in {"agent", "subagent", "task"}:
                workflow = details.get("workflow_tool_use_id")
                if not workflow:
                    agents.add(call)
                elif workflow in workflows:
                    # Workflow cards keep nested steps inline. A late launch
                    # depends on the earlier wrapper to create its card.
                    workflow_agents.add(call)
            elif child in agents and not details.get("workflow_tool_use_id"):
                nested.add(call)
                deferred = True
                continue
            if not child and name in {"workflow", "askuserquestion"}:
                # History never renders a question form or workflow script.
                if name == "workflow":
                    batch = None
                    thinking = False
            elif child or details.get("workflow_tool_use_id") or call in agents:
                preserved.add(call)
                if not child and not details.get("workflow_tool_use_id"):
                    batch = None
                    thinking = False
            elif details.get("file_touch") or details.get("file_touches") or details.get("shell"):
                batch = None
                thinking = False
                if details.get("shell"):
                    shells.add(call)
                    deferred = True
            elif name == "skill" or "_" in name:
                # Chat details needs skill identifiers and connector names.
                # Keep only skill arguments; tool results remain deferred.
                if name == "skill":
                    skills.add(call)
                batch = None
                thinking = False
                deferred = True
            else:
                thinking = False
                deferred = True
                if batch is None:
                    batch = {"activity_count": 0}
                    result.extend([
                        {"type": kind, "toolCallId": call, "toolCallName": "Activity", "ciao": batch},
                        {"type": "TOOL_CALL_END", "toolCallId": call},
                    ])
                # A provider may re-announce the same call with more detail.
                if not batch["activity_count"] or call != previous_call:
                    batch["activity_count"] += 1
                previous_call = call
                ordinary.add(call)
                continue
        elif kind == "TOOL_CALL_ARGS" and call not in preserved and call not in skills:
            continue
        elif kind == "TOOL_CALL_END" and (call in ordinary or call in nested):
            continue
        elif kind == "TOOL_CALL_RESULT":
            if details.get("schedule") or details.get("artifact"):
                batch = None
            elif call in ordinary or call in nested:
                continue
            if call in shells or call in agents or (call not in preserved and not child and not details.get("subagent_status")):
                event = {**event, "content": "", "ciao": {k: v for k, v in details.items() if k != "output_tail"}}
        result.append(event)
    for event in result:
        if event["type"] == "TEXT_MESSAGE_CONTENT" and isinstance(event["delta"], list):
            event["delta"] = "".join(event["delta"])
    if deferred:
        result[0] = {**run[0], "ciao": {"activity_revision": _activity_revision(key, slot, run)}}
    return result


def _history_window(params: QueryParams, slot: int | None = None) -> conversation_log.HistoryWindow:
    try:
        limit = int(params.get("limit", _MSG_PAGE_DEFAULT_LIMIT))
    except ValueError:
        limit = _MSG_PAGE_DEFAULT_LIMIT
    limit = max(1, min(limit, _MSG_PAGE_MAX_LIMIT))
    try:
        offset = int(params.get("offset", 0))
    except ValueError:
        offset = 0
    return conversation_log.HistoryWindow(limit, max(0, offset), slot)


def _messages_json_response(
    params: QueryParams, rows: list[dict], send_receipts: dict | None = None,
    *, chat_id: str, runs: list[list[dict]], history_key: str = "",
    window: conversation_log.HistoryWindow | None = None,
) -> JSONResponse:
    """Page migrated messages and whole runs so deltas never lose their start."""
    if "offset" not in params and "limit" not in params:
        events = [conversation_log.snapshot(chat_id, rows)] if rows else []
        events.extend(event for run in runs for event in run)
        return JSONResponse(events)

    page = window or _history_window(params)
    total = len(rows) + (page.total_runs if window else len(runs))
    limit, offset = page.limit, page.offset

    end = max(0, total - offset)
    start = max(0, end - limit)
    items = transcript_service._prune_rows_for_wire(rows[start:end], start=start)
    events = [conversation_log.snapshot(chat_id, items, start)] if items else []
    for slot in range(max(start, len(rows)), end):
        run = runs[slot - len(rows) - page.first_run]
        events.extend(_collapsed_run(run, history_key, slot) if history_key else run)
    has_more = start > 0
    return JSONResponse({
        "events": events,
        "total": total,
        "offset": offset,
        "limit": limit,
        "hasMore": has_more,
        "nextOffset": offset + limit if has_more else None,
        **({"send_receipts": send_receipts} if send_receipts is not None else {}),
    }, headers={"Cache-Control": "no-store"} if send_receipts is not None else None)


async def chat_messages(request: Request) -> JSONResponse:
    """Return chronological AG-UI events, optionally paginated from the tail."""
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    chat = pcm.get_chat(chat_id)
    if chat is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    params = _request_params(request)
    slot = None
    if "activity_slot" in params:
        try:
            slot = int(params["activity_slot"])
        except ValueError:
            return JSONResponse({"error": "Invalid activity slot"}, status_code=400)
        if not re.fullmatch(r"[0-9a-f]{64}", params.get("revision", "")):
            return JSONResponse({"error": "Invalid activity revision"}, status_code=400)
    compact = params.get("activity") == "summary" and ("limit" in params or "offset" in params)
    requested_ids = params.getlist("send_id")
    if len(requested_ids) > MAX_SEND_IDS_PER_TURN:
        return JSONResponse({"error": f"Request at most {MAX_SEND_IDS_PER_TURN} send IDs."}, status_code=400)
    if slot is None and params.get("offset") in (None, "", "0"):
        pcm.schedule_repo_location_refresh(chat_id)
    try:
        key = conversation_log.history_key(pcm, chat) if compact or slot is not None else ""
        window = _history_window(params, slot) if compact or slot is not None else None
        rows, runs = await conversation_log.history(pcm, chat, window)
    except (OSError, ValueError):
        return JSONResponse({"error": "Conversation history unavailable"}, status_code=503)

    def current() -> bool:
        try:
            return pcm.get_chat(chat_id) is chat and conversation_log.history_key(pcm, chat) == key
        except ValueError:
            return False

    if key and not current():
        return JSONResponse({"error": "not found"}, status_code=404)
    if slot is not None:
        if not runs:
            return JSONResponse({"error": "Activity unavailable"}, status_code=404)
        run = runs[0]
        revision = await asyncio.to_thread(_activity_revision, key, slot, run)
        if revision != params.get("revision"):
            return JSONResponse({"error": "Activity changed"}, status_code=409)
        response = await asyncio.to_thread(JSONResponse, {"events": run, "revision": revision})
    receipts = None
    if slot is None and requested_ids and ("limit" in params or "offset" in params):
        # Use the same ownership checks as a duplicate WebSocket send, after
        # the asynchronous history read. An absent ID may have aged out.
        receipts = {}
        for send_id in dict.fromkeys(requested_ids):
            turn = pcm.find_turn_by_send_id(chat_id, send_id)
            if turn is not None:
                receipts[send_id] = {"turn_index": turn["turn_index"]}
            elif pcm.has_pending_send(chat_id, send_id):
                receipts[send_id] = {"pending": True}
    # A single page can include thousands of tool events. Project and
    # compress large pages off the event loop. Never mix reflected
    # send IDs with private history in a compressed response.
    if slot is None:
        response = await asyncio.to_thread(
            _messages_json_response, params, rows, receipts, chat_id=chat_id, runs=runs, history_key=key, window=window,
        )
        if receipts is not None or ("limit" not in params and "offset" not in params):
            if key and not current():
                return JSONResponse({"error": "not found"}, status_code=404)
            return response
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Vary"] = "Accept-Encoding"
    if len(response.body) >= _HISTORY_GZIP_MIN_BYTES and accepts_gzip(request.headers.get("accept-encoding", "")):
        packed = await asyncio.to_thread(gzip.compress, bytes(response.body), compresslevel=1)
        if len(packed) < len(response.body):
            response.body = packed
            response.headers["Content-Length"] = str(len(packed))
            response.headers["Content-Encoding"] = "gzip"
    if key and not current():
        return JSONResponse({"error": "not found"}, status_code=404)
    return response


async def chat_message_part(request: Request) -> JSONResponse:
    """Return one unpruned history row by absolute index.

    Serves ``GET /api/chats/{id}/messages/part?i=<index>`` where the index is
    the ``i`` annotated on paginated list rows. Indices are positions in the
    full assembled list (handover messages included), stable while history is
    append-only.
    """
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    chat = pcm.get_chat(chat_id)
    if chat is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    try:
        idx = int(_request_params(request).get("i", ""))
    except ValueError:
        return JSONResponse({"error": "invalid i"}, status_code=400)
    try:
        rows, _ = await conversation_log.history(pcm, chat)
    except (OSError, ValueError):
        return JSONResponse({"error": "Conversation history unavailable"}, status_code=503)
    if idx < 0 or idx >= len(rows):
        return JSONResponse({"error": "out of range"}, status_code=404)
    row = dict(rows[idx])
    row["i"] = idx
    return JSONResponse(row)


async def chat_worktree_changes(request: Request) -> Response:
    """Return one bounded, read-only Git snapshot for this authenticated chat."""
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    if pcm.get_chat(chat_id) is None:
        return JSONResponse({"error": "not found"}, status_code=404,
                            headers={"Cache-Control": "no-store"})
    try:
        result = await pcm.worktree_changes_for_chat(chat_id)
    except Exception:
        return JSONResponse({"error": "unable to read checkout changes"}, status_code=503,
                            headers={"Cache-Control": "no-store"})
    if result is None:
        return JSONResponse({"error": "not found"}, status_code=404,
                            headers={"Cache-Control": "no-store"})
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


# ── Images ───────────────────────────────────────────────────────────────

def _heif_file_notice(reason: str) -> str:
    # The PWA titles the toast "<name> attached as a file" and clamps the body,
    # so the consequence comes first.
    return f"The agent can read it by path but cannot see it as an image: {reason}."


async def chat_images(request: Request) -> JSONResponse:
    """Upload images and return references.

    A HEIC/HEIF photo that cannot be converted to JPEG is still kept: its entry
    carries a ``file_ref`` (an opaque chat file reference, like
    ``/attachments``) and a ``notice`` for the user instead of a ``ref``.
    """
    pcm = request.app.state.project_chat_manager
    chat_id = request.path_params["chat_id"]
    chat = pcm.get_chat(chat_id)
    if chat is None:
        return JSONResponse({"error": "chat not found"}, status_code=404)

    form = await request.form()
    results = []
    for key in form:
        upload = form[key]
        if not hasattr(upload, "read"):
            continue
        filename = getattr(upload, "filename", "image.jpg") or "image.jpg"
        # A HEIC over the image limit is still kept, as a file, up to the
        # chat attachment limit it had when it went up as a plain file.
        heif = Path(filename).suffix.lower() in HEIF_EXTENSIONS
        limit = chat_service._PROJECT_UPLOAD_MAX_BYTES if heif else MAX_IMAGE_SIZE_BYTES
        try:
            data = await _read_upload_limited(
                upload, limit, "file too large" if heif else image_too_large_message(limit)
            )
            attachment = await asyncio.to_thread(pcm.save_image_upload, data, filename)
            results.append({
                "ref": attachment.path.name,
                "mime_type": attachment.mime_type,
                "filename": attachment.original_filename,
            })
        except HeifNotConverted as exc:
            name = _drop_display_name(Path(filename))
            if exc.original is None:  # save_image_upload always keeps the upload
                results.append({"error": exc.reason, "filename": filename})
                continue
            kept = await asyncio.to_thread(pcm.keep_unconverted_upload, chat_id, exc.original)
            results.append({
                "filename": name,
                "file_ref": _desktop_drop_ref(pcm, chat_id, kept) | {"name": name},
                "notice": _heif_file_notice(exc.reason),
            })
        except ValueError as exc:
            results.append({"error": str(exc), "filename": filename})

    return JSONResponse(results)


async def image_blob(request: Request) -> Response:
    """Serve an uploaded image file by its ref (filename under media_root)."""
    pcm = request.app.state.project_chat_manager
    ref = request.path_params["ref"]
    attachment = pcm.resolve_image_ref(ref)
    if attachment is None:
        return Response(status_code=404)
    return FileResponse(attachment.path, media_type=attachment.mime_type)


# Extensions the workspace-file viewer is allowed to serve. Keep this
# conservative: the PWA viewer is a read-only inspector, not a generic file
# server, and binary/media types are served by other dedicated endpoints.
_WORKSPACE_FILE_EXTS = frozenset({
    ".md", ".markdown", ".txt",
    ".py", ".ts", ".tsx", ".js", ".jsx", ".vue",
    ".css", ".html", ".htm", ".json",
    ".yaml", ".yml", ".toml",
    ".sh", ".rs", ".go", ".java", ".xml", ".sql",
    ".cfg", ".ini", ".log", ".csv",
})
# Intentionally excluded: .env, .example — these commonly hold secrets or
# sample secrets. The viewer is a read-only inspector and should not serve
# them even though they are under workspace_root.
_WORKSPACE_FILE_MAX_BYTES = 2 * 1024 * 1024  # 2 MB
_WORKSPACE_FILE_DISPLAY_BYTES = 10 * 1024 * 1024
_WORKSPACE_FILE_LARGE_DISPLAY_BYTES = 50 * 1024 * 1024
_HTML_FILE_EXTS = frozenset({".html", ".htm"})
_LINE_SUFFIX_RE = re.compile(r":\d+$")

# Images embedded in vault markdown docs (e.g. `![](images/foo.png)`) are
# served by a dedicated endpoint so the text viewer stays strictly text.
# MIME types are derived from the extension whitelist below.
_WORKSPACE_IMAGE_EXTS = frozenset({
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".bmp", ".ico",
})
# Larger cap than the text viewer: screenshots and dashboard captures are
# commonly a few MB. Still bounded so a pathological request can't stream a
# gigabyte.
_WORKSPACE_IMAGE_MAX_BYTES = 15 * 1024 * 1024  # 15 MB




def _is_same_chat_target(requested: str, found: Path) -> bool:
    """Whether a fuzzy match is the file a chat link named.

    Fuzzy search may drop leading directories or the extension, which can pick
    `scripts/report.py` for a missing `report.md`. A bare filename may match a
    file in a subdirectory, but a requested path with directories must keep its
    trailing path parts: otherwise a missing `Artifacts/active/A/index.html`
    could silently open `Artifacts/active/B/index.html`. Case is ignored.
    """
    wanted = Path(requested)
    count = len(wanted.parts)
    if count > len(found.parts):
        return False
    if count == 1:
        return found.name.lower() == wanted.name.lower()
    return [p.lower() for p in found.parts[-count:]] == [p.lower() for p in wanted.parts]


def _resolve_chat_file(roots: list[Path], raw: str, *, fuzzy: bool = True) -> Path | Response:
    """Resolve a chat link against the chat's own roots only.

    Each root is tried on its own, exact matches before fuzzy ones, so a
    fuzzy match can only land inside a root the chat owns. Passing the roots
    together would let relative-path fuzzy search reach just the first one,
    and a single-root call per attempt keeps every search inside its root.
    A fuzzy match is kept only if it is the requested file (see
    ``_is_same_chat_target``). A root nested inside an earlier root is skipped
    for the fuzzy pass, since that earlier root's search already covers it.
    """
    for root in roots:
        result = _resolve_workspace_path([root], raw, allow_fuzzy=False)
        if not isinstance(result, Response) or result.status_code != 404:
            return result
    if not fuzzy:
        return JSONResponse({"error": "not found"}, status_code=404)
    requested = _LINE_SUFFIX_RE.sub("", raw)
    fuzzy_roots = [
        root for index, root in enumerate(roots)
        if not any(root.is_relative_to(earlier) for earlier in roots[:index])
    ]
    for root in fuzzy_roots:
        found = _resolve_workspace_path([root], raw, allow_fuzzy=True)
        if isinstance(found, Path):
            if _is_same_chat_target(requested, found):
                return found
        elif found.status_code != 404:
            return found
    return JSONResponse({"error": "not found"}, status_code=404)


async def _resolve_in_chat(
    request: Request, chat_id: str, *, fuzzy: bool = True
) -> Path | Response:
    """Resolve the request's ``path`` the way *chat_id*'s file links resolve.

    A relative path anchors to the chat's agent root, then its workspace vault
    root, and fuzzy matching (when *fuzzy*) stays inside those roots. This is
    anchoring, not confinement: an absolute or ``..`` path follows the viewers'
    existing no-sandbox policy (``_resolve_workspace_path``). ``fuzzy=False``
    skips the directory walk and answers 404 when no exact match exists.
    """
    pcm = request.app.state.project_chat_manager
    config = request.app.state.config
    if pcm.get_chat(chat_id) is None:
        return JSONResponse({"error": "chat not found"}, status_code=404)
    workspace = pcm._workspace_for_chat(chat_id)
    roots = list(dict.fromkeys([
        config.agent_root(workspace).resolve(),
        config.workspace_vault_root(workspace).resolve(),
    ]))
    # The fuzzy pass walks the directory tree, so it runs off the event loop.
    return await asyncio.to_thread(
        _resolve_chat_file, roots, request.query_params.get("path", "").strip(), fuzzy=fuzzy
    )


async def chat_file_path(request: Request) -> Response:
    """Canonical file identity for a link emitted in a chat's workspace.

    Resolves against the chat's agent root and its workspace vault root, and
    nothing else. A missing file must not match a same-named file in another
    workspace, so fuzzy matching is confined to those two roots. Absolute
    paths retain the viewer's existing policy.
    """
    result = await _resolve_in_chat(request, request.path_params["chat_id"])
    if isinstance(result, Response):
        return result
    extensions = _WORKSPACE_FILE_EXTS | _WORKSPACE_IMAGE_EXTS | _WORKSPACE_BINARY_EXTS
    extension = result.suffix.lower()
    if extension not in extensions:
        return _unsupported_file_type("open this file from chat", extension)
    return JSONResponse({"path": result.as_posix()})


# Browser-only discovery of files a completed reply mentions (#2118). Exact
# lookups inside the owning workspace's own roots: no fuzzy search, no content
# read, and no fallback to the primary workspace or the install root.
FILE_MENTION_MAX_BODY_BYTES = request_limits.FILE_MENTION_BODY_LIMIT
FILE_MENTION_MAX_PATHS = 50
FILE_MENTION_MAX_PATH_CHARS = 4096
_FILE_MENTION_MAX_LINE = 2147483647
_FILE_MENTION_LINE_RE = re.compile(r"(.+):([0-9]+)")
_FILE_MENTION_LOCATION_KEYS = ("path", "exists", "is_worktree", "branch")


@dataclass(frozen=True)
class _FileMentionContext:
    """The roots one batch may search, and the layout they were derived from.

    A batch's rows are returned only when a fresh snapshot compares equal, so any
    change to membership, roots, layout or repo state during the lookup nulls them.
    """

    roots: tuple[Path, ...]
    identity: tuple[object, ...]
    runtime: Path | None = None


def _no_store_json(content: object, status: int = 200) -> JSONResponse:
    return JSONResponse(content, status_code=status, headers={"Cache-Control": "no-store"})


def _valid_mention_string(value: object) -> bool:
    if not isinstance(value, str) or not value or len(value) > FILE_MENTION_MAX_PATH_CHARS:
        return False
    # Printable means "no control character or lone surrogate". str.isprintable()
    # would also refuse U+202F, which macOS puts in screenshot names.
    return all(
        not 0xD800 <= ord(char) <= 0xDFFF and unicodedata.category(char) != "Cc"
        for char in value
    )


async def _read_file_mention_request(request: Request) -> list[str] | Response:
    """The validated `paths` list, or the error response for the whole body."""
    body = await request.body()
    if len(body) > FILE_MENTION_MAX_BODY_BYTES:
        return _no_store_json({"error": "request body too large"}, 413)
    try:
        payload = loads_untrusted(body)
    except (ValueError, RecursionError):
        return _no_store_json({"error": "bad json"}, 400)
    if not isinstance(payload, dict) or set(payload) != {"paths"}:
        return _no_store_json({"error": "invalid request"}, 400)
    paths = payload["paths"]
    if not isinstance(paths, list) or not all(_valid_mention_string(item) for item in paths):
        return _no_store_json({"error": "invalid request"}, 400)
    if len(paths) > FILE_MENTION_MAX_PATHS:
        return _no_store_json({"error": "too many paths"}, 413)
    return paths


def _owning_mention_roots(config: CiaoConfig, name: str) -> tuple[Path, ...] | None:
    """The canonical roots one registered workspace may search, or None (fail closed).

    The agent root and the nested vault both count.
    """
    try:
        vault = config.workspace_vault_root(name)
        agent = config.agent_root(name)
        roots: list[Path] = []
        for raw in [agent, vault]:
            if raw.is_symlink():
                return None
            canon = raw.resolve(strict=True)
            if not canon.is_dir() or canon == Path(canon.anchor):
                return None
            roots.append(canon)
        config.workspace_root.resolve(strict=True)
        for other in config.workspaces:
            if other == name:
                continue
            other_vault = config.workspace_vault_root(other).resolve(strict=True)
            other_agent = config.agent_root(other).resolve(strict=True)
            for root in roots:
                if root == other_vault or other_vault.is_relative_to(root):
                    return None
                if root in (other_agent, other_vault):
                    return None
        return tuple(dict.fromkeys(roots))
    except (OSError, RuntimeError, ValueError):
        return None


def _mention_protected_roots(config: CiaoConfig) -> tuple[Path, ...] | None:
    """The install root and every registered workspace's agent root and vault.

    A linked repo may not equal or contain any of them. None when one cannot be
    resolved, which fails the repo closed.
    """
    try:
        protected = [config.workspace_root.resolve(strict=True)]
        for name in config.workspaces:
            protected.append(config.agent_root(name).resolve(strict=True))
            protected.append(config.workspace_vault_root(name).resolve(strict=True))
    except (OSError, RuntimeError, ValueError):
        return None
    return tuple(protected)


def _mention_repo_root(
    repo_path: str,
    recorded: bool,
    repo_now: dict[str, Any],
    protected: tuple[Path, ...] | None,
) -> Path | None:
    """The linked repo's root for this batch, or None when it is unavailable."""
    if not repo_path or protected is None:
        return None
    if recorded:
        # A recorded worktree that is gone or belongs elsewhere is unavailable.
        # Never substitute the main checkout for it.
        if not repo_now.get("exists"):
            return None
        raw = str(repo_now.get("path") or "")
    else:
        raw = repo_path
    path = Path(raw)
    if not raw or not path.is_dir():
        return None
    canon = path.resolve()
    if canon == Path(canon.anchor):
        return None
    # A repo that equals or contains another root would expose that root's files.
    if any(item.is_relative_to(canon) for item in protected):
        return None
    return canon


def _file_mention_identity(
    config: CiaoConfig,
    chat_id: str,
    workspace: str | None,
    repo_path: str,
    recorded: bool,
    location: tuple[object, ...],
    repo_now: dict[str, Any],
) -> _FileMentionContext:
    registered = tuple(sorted((name, item.vault_root) for name, item in config.workspaces.items()))
    head: tuple[object, ...] = (
        chat_id,
        workspace,
        registered,
        str(config.workspace_root),
        str(config.vault_root),
        str(config.state_path.parent),
        repo_path,
        location,
        tuple(repo_now.get(key) for key in _FILE_MENTION_LOCATION_KEYS),
    )
    if not workspace or config.workspace(workspace) is None:
        return _FileMentionContext((), (*head, "unavailable"))
    owning = _owning_mention_roots(config, workspace)
    if owning is None:
        return _FileMentionContext((), (*head, "unavailable"))
    repo = _mention_repo_root(repo_path, recorded, repo_now, _mention_protected_roots(config))
    roots = tuple(dict.fromkeys([*owning, *([repo] if repo is not None else [])]))
    return _FileMentionContext(roots, (*head, roots), config.state_path.parent.resolve())


async def _snapshot_file_mention_context(request: Request, chat_id: str) -> _FileMentionContext | None:
    """The batch's roots and layout, or None when the chat does not exist."""
    pcm = request.app.state.project_chat_manager
    config = request.app.state.config
    chat = pcm.get_chat(chat_id)
    if chat is None:
        return None
    project = pcm.get_project(chat.project_id)
    # The repo's is_dir/resolve are filesystem work, so they stay off the event loop.
    repo_path = await asyncio.to_thread(pcm.linked_repo_for_chat, chat)
    location = dict(chat.repo_location or {})
    recorded = bool(location.get("path"))
    repo_now: dict[str, Any] = {}
    if repo_path and recorded:
        # One repo-identity check per snapshot. Its git common-dir match is enforced inside.
        repo_now = await resolve_chat_location(repo_path=repo_path, hints=[], previous=location)
    return await asyncio.to_thread(
        _file_mention_identity,
        config,
        chat.chat_id,
        project.workspace if project is not None else None,
        repo_path,
        recorded,
        tuple(location.get(key) for key in _FILE_MENTION_LOCATION_KEYS),
        dict(repo_now),
    )


# Looking up a path below these can contact the host it names.
_NETWORK_AUTOMOUNTS = frozenset({"net", "network"})
# macOS also reaches every root folder through this one.
_MAC_DATA_VOLUME = ("system", "volumes", "data")
_MENTION_MAX_SYMLINKS = 40


def _may_reach_network_automount(path: Path) -> bool:
    """Whether looking up this symlink-free path could reach a network automount."""
    parts = tuple(part.casefold() for part in path.parts[1:])
    if parts[:3] == _MAC_DATA_VOLUME:
        parts = parts[3:]
    # Hidden root folders such as macOS's `/.nofollow` are other names for `/`.
    return bool(parts) and (parts[0] in _NETWORK_AUTOMOUNTS or parts[0].startswith("."))


def _resolve_mention_path(path: Path) -> Path | None:
    """`path.resolve(strict=True)`, stopping before any lookup that could reach a network automount.

    `resolve()` follows `..` and symlinks into an automount before a caller can
    check the result, so each step is checked here before it is looked up.
    """
    current = Path(path.anchor)
    pending = list(reversed(path.parts[1:]))
    links = 0
    while pending:
        part = pending.pop()
        if part == "..":
            current = current.parent
            continue
        step = current / part
        if _may_reach_network_automount(step):
            return None
        if not S_ISLNK(step.lstat().st_mode):
            current = step
            continue
        links += 1
        if links > _MENTION_MAX_SYMLINKS:
            return None
        target = step.readlink()
        if target.is_absolute():
            current = Path(target.anchor)
            pending.extend(reversed(target.parts[1:]))
        else:
            pending.extend(reversed(target.parts))
    return current


def _is_in_folder(path: Path, folder: Path) -> bool:
    """Whether `path` is in `folder` by file identity, so another spelling of the folder still counts."""
    return any(os.path.samefile(parent, folder) for parent in path.parents)


def _strip_mention_line(raw: str) -> str | None:
    """`raw` without a final valid `:line`; None when a `:line` suffix is malformed."""
    match = _FILE_MENTION_LINE_RE.fullmatch(raw)
    # A bare drive letter ("C:17") is a drive, not a line suffix.
    if match is None or re.fullmatch(r"[A-Za-z]", match.group(1)):
        return raw
    digits = match.group(2)
    if digits[0] == "0" or not 1 <= int(digits) <= _FILE_MENTION_MAX_LINE:
        return None
    return match.group(1)


def _absolute_mention_candidate(roots: tuple[Path, ...], runtime: Path | None, path: Path) -> set[Path]:
    """The file a full path names, anywhere on this machine except hidden and runtime folders.

    The viewers open any absolute path by design. A link only offers it, so this
    keeps a reply from offering hidden credential folders or engine state. A chat without a
    usable workspace links nothing.
    """
    if not roots:
        return set()
    try:
        canon = _resolve_mention_path(path)
        if canon is None:
            return set()
        if any(canon.is_relative_to(root) for root in roots):
            return {canon}
        if runtime is None or _is_in_folder(canon, runtime):
            return set()
    except (OSError, RuntimeError):
        return set()
    hidden = any(part.startswith(".") for item in (path, canon) for part in item.parts if part != "..")
    return set() if hidden else {canon}


def _mention_candidates(roots: tuple[Path, ...], runtime: Path | None, target: str) -> set[Path]:
    """The canonical file a full path names, or one per root that confines a relative path."""
    if target == "~" or target.startswith(("~/", "~\\")):
        return _absolute_mention_candidate(roots, runtime, Path.home() / target[2:])
    if target.startswith(("~", "\\\\", "//")):
        # `~otheruser`, UNC, device and network-share forms are never looked up.
        return set()
    if re.match(r"[A-Za-z]:([\\/]|$)", target):
        # A drive path names no file on this machine.
        return set()
    path = Path(target)
    if path.is_absolute():
        return _absolute_mention_candidate(roots, runtime, path)
    found: set[Path] = set()
    for root in roots:
        try:
            canon = _resolve_mention_path(root / path)
        except (OSError, RuntimeError):
            continue
        if canon is not None and canon.is_relative_to(root):
            found.add(canon)
    return found


def _mention_file_path(canon: Path) -> str | None:
    """The canonical path if it is a readable regular file the viewers serve, within its size cap."""
    suffix = canon.suffix.lower()
    if suffix in _WORKSPACE_FILE_EXTS:
        cap = _WORKSPACE_FILE_DISPLAY_BYTES if suffix in _HTML_FILE_EXTS else _WORKSPACE_FILE_LARGE_DISPLAY_BYTES
    elif suffix in _WORKSPACE_IMAGE_EXTS:
        cap = _WORKSPACE_IMAGE_MAX_BYTES
    elif suffix in _WORKSPACE_BINARY_EXTS:
        cap = _WORKSPACE_BINARY_MAX_BYTES
    else:
        return None
    info = canon.stat()
    if not S_ISREG(info.st_mode) or info.st_size > cap or not os.access(canon, os.R_OK):
        return None
    return canon.as_posix()


def _resolve_one_file_mention(roots: tuple[Path, ...], runtime: Path | None, raw: str) -> str | None:
    try:
        target = _strip_mention_line(raw)
        if target is None:
            return None
        found = _mention_candidates(roots, runtime, target)
        if len(found) != 1:
            # No match, or distinct exact targets (ambiguous): both are null.
            return None
        (canon,) = found
        return _mention_file_path(canon)
    except (OSError, ValueError, RuntimeError):
        return None


def _resolve_file_mention_batch(
    roots: tuple[Path, ...], runtime: Path | None, paths: list[str],
) -> list[dict[str, str | None]]:
    resolved: dict[str, str | None] = {}
    rows: list[dict[str, str | None]] = []
    for raw in paths:
        if raw not in resolved:
            resolved[raw] = _resolve_one_file_mention(roots, runtime, raw)
        rows.append({"input": raw, "path": resolved[raw]})
    return rows


async def resolve_chat_file_paths(request: Request) -> Response:
    """Exact canonical paths for the files a completed chat reply mentions (#2118).

    Browser-only and read-only: each input gets its canonical path or null. A
    response never carries content, reasons, stat data or possible matches.
    """
    chat_id = request.path_params["chat_id"]
    paths = await _read_file_mention_request(request)
    if isinstance(paths, Response):
        return paths
    snapshot = await _snapshot_file_mention_context(request, chat_id)
    if snapshot is None:
        return _no_store_json({"error": "chat not found"}, 404)
    rows = await asyncio.to_thread(_resolve_file_mention_batch, snapshot.roots, snapshot.runtime, paths)
    fresh = await _snapshot_file_mention_context(request, chat_id)
    if fresh is None:
        return _no_store_json({"error": "chat not found"}, 404)
    if fresh != snapshot:
        rows = [{"input": raw, "path": None} for raw in paths]
    return _no_store_json({"results": rows})


# The folder browser's listing. Unlike the file viewers above, browsing is
# confined to named roots: a listing route that followed any absolute path
# would let a session walk the whole disk one folder at a time.
_WORKSPACE_DIR_MAX_ENTRIES = 2000


def _distinct_dir_roots(candidates: list[tuple[str, Path]]) -> list[tuple[str, Path]]:
    """Resolve each candidate root; drop missing ones and any nested in an earlier root."""
    kept: list[tuple[str, Path]] = []
    for name, raw in candidates:
        try:
            root = raw.expanduser().resolve()
        except (OSError, ValueError):
            continue
        if not root.is_dir():
            continue
        if any(root == prev or root.is_relative_to(prev) for _, prev in kept):
            continue
        kept.append((name, root))
    return kept


def _resolve_dir_target(
    roots: list[tuple[str, Path]], raw: str
) -> tuple[Path, tuple[str, Path]] | Response:
    """Resolve and classify a folder path against the browsable roots; shared by the listing and folder pins."""
    if any(unicodedata.category(c) == "Cc" for c in raw):
        return JSONResponse({"error": "bad path"}, status_code=400)
    raw = _LINE_SUFFIX_RE.sub("", raw.strip())
    if not roots:
        return JSONResponse({"error": "not found"}, status_code=404)
    try:
        if raw == "":
            target = roots[0][1]
        else:
            candidate = Path(raw).expanduser()
            if candidate.is_absolute():
                target = candidate.resolve()
            else:
                target = (roots[0][1] / candidate).resolve()
                for _, root in roots:
                    if (root / candidate).exists():
                        target = (root / candidate).resolve()
                        break
        if target.is_file():
            return JSONResponse(
                {"error": "not_a_directory", "kind": "file", "path": target.as_posix()},
                status_code=400,
            )
        if not target.is_dir():
            return JSONResponse({"error": "not found"}, status_code=404)
    except (OSError, ValueError):
        return JSONResponse({"error": "bad path"}, status_code=400)
    owner = next(((n, r) for n, r in roots if target == r or target.is_relative_to(r)), None)
    if owner is None:
        return JSONResponse({"error": "outside_roots"}, status_code=403)
    return target, owner


def _list_workspace_dir(roots: list[tuple[str, Path]], raw: str) -> dict[str, Any] | Response:
    """Resolve ``raw`` against the roots and list it, or return the error response."""
    resolved = _resolve_dir_target(roots, raw)
    if isinstance(resolved, Response):
        return resolved
    target, owner = resolved
    entries: list[dict[str, Any]] = []
    try:
        with os.scandir(target) as scanned:
            children = list(scanned)
    except OSError:
        return JSONResponse({"error": "unreadable"}, status_code=403)
    for entry in children:
        if entry.name.startswith("."):
            continue
        try:
            is_dir = entry.is_dir()
            st = entry.stat()
        except OSError:  # broken symlink or vanished entry
            continue
        entries.append({
            "name": entry.name,
            "path": (target / entry.name).as_posix(),
            "type": "dir" if is_dir else "file",
            "size": None if is_dir else st.st_size,
            "mtime": int(st.st_mtime),
            "ext": "" if is_dir else Path(entry.name).suffix.lower().lstrip("."),
        })
    entries.sort(key=lambda e: (e["type"] != "dir", e["name"].casefold(), e["name"]))
    limit = _WORKSPACE_DIR_MAX_ENTRIES
    return {
        "path": target.as_posix(),
        "root": {"name": owner[0], "path": owner[1].as_posix()},
        "roots": [{"name": n, "path": r.as_posix()} for n, r in roots],
        "parent": None if target == owner[1] else target.parent.as_posix(),
        "entries": entries[:limit],
        "truncated": len(entries) > limit,
    }


def _chat_dir_root_candidates(config, pcm, chat) -> list[tuple[str, Path]]:
    """The chat's browsable roots: its agent root, workspace vault and linked repo.

    Shared by the folder listing and folder pins, so the tile can never pin a
    folder the browser would refuse to list.
    """
    return _dir_root_candidates(
        config, pcm._workspace_for_chat(chat.chat_id), pcm.get_project(chat.project_id)
    )


def _dir_root_candidates(config, workspace: str, project) -> list[tuple[str, Path]]:
    """A workspace's agent root and vault, plus the project's linked repo."""
    try:
        agent_root = config.agent_root(workspace)
    except ValueError:  # no registered workspace name
        agent_root = config.workspace_root
    candidates: list[tuple[str, Path]] = [("workspace", agent_root)]
    try:
        candidates.append(("vault", config.workspace_vault_root(workspace)))
    except ValueError:  # unresolvable vault: browse without it
        pass
    if project is not None and project.repo_path:
        candidates.append(("repo", Path(project.repo_path)))
    return candidates


async def workspace_dir(request: Request) -> Response:
    """Read-only folder listing for the PWA folder browser (`GET /api/workspace-dir`).

    With a chat or project, an empty path starts in the project's vault folder
    (where its work lives) rather than the workspace root.
    """
    config = request.app.state.config
    chat_id = request.query_params.get("chat_id", "").strip()
    project_id = request.query_params.get("project_id", "").strip()
    raw = request.query_params.get("path", "")
    candidates: list[tuple[str, Path]]
    home: Path | None = None
    if chat_id or project_id:
        pcm = request.app.state.project_chat_manager
    if chat_id:
        chat = pcm.get_chat(chat_id)
        if chat is None:
            return JSONResponse({"error": "chat not found"}, status_code=404)
        candidates = _chat_dir_root_candidates(config, pcm, chat)
        if chat.project_id:
            home = pcm.active_project_vault_dir(chat.project_id)
    elif project_id:
        project = pcm.get_project(project_id)
        if project is None:
            return JSONResponse({"error": "project not found"}, status_code=404)
        workspace = project.workspace
        if not pcm._is_known_workspace(workspace):
            workspace = config.primary_workspace()
        candidates = _dir_root_candidates(config, workspace, project)
        home = pcm.active_project_vault_dir(project_id)
    else:
        allowed = _allowed_roots(config)
        candidates = [("workspace", allowed[0])] + [("vault", r) for r in allowed[1:2]]
    roots = _distinct_dir_roots(candidates)
    if not raw.strip() and home is not None:
        raw = home.as_posix()
    result = await asyncio.to_thread(_list_workspace_dir, roots, raw)
    if isinstance(result, Response):
        return result
    return JSONResponse(result)


async def system_prompt(request: Request) -> Response:
    """The Ciaobot core every provider receives in its context capsule (read-only)."""
    text = managed_mcp_core()
    return JSONResponse({"text": text, "chars": len(text)})


async def workspace_file(request: Request) -> Response:
    """Serve a read-only allowlisted text file from the host filesystem.

    Path is provided as a query string (`?path=...`). The path may be
    workspace-relative or absolute, with an optional `:line` suffix that is
    stripped. All results canonicalise via ``Path.resolve()``. There is no
    workspace sandbox: any allowlisted-extension file on disk is served.
    Relative paths anchor to ``config.workspace_root``.
    """
    config = request.app.state.config
    raw = request.query_params.get("path", "").strip()
    roots = _allowed_roots(config)
    display = request.query_params.get("display")
    if display == "large" and not Path(raw).is_absolute():
        return JSONResponse({"error": "large preview requires the resolved file path"}, status_code=400)
    # `exact=1` turns the fuzzy fallback off. Fuzzy resolution ends in a bare
    # filename match against the primary root, which is right for a link a
    # model emitted with an approximate path and wrong for a caller naming one
    # specific file: asking for `work/AGENTS.md` on a workspace that has none
    # would otherwise serve `personal/AGENTS.md` with a 200, and the caller
    # cannot tell. The sidebar's guide card probes with it for that reason.
    exact = request.query_params.get("exact", "").strip().lower() in {"1", "true", "yes"}
    result = _resolve_workspace_path(roots, raw, allow_fuzzy=not exact and display != "large")
    if isinstance(result, Response):
        return result
    resolved = result
    if display == "large" and resolved != Path(raw):
        return JSONResponse({"error": "file location changed"}, status_code=404)

    extension = resolved.suffix.lower()
    if extension not in _WORKSPACE_FILE_EXTS:
        return _unsupported_file_type("preview as text", extension)
    if extension not in _HTML_FILE_EXTS and display in {"normal", "large"}:
        return _workspace_text_display(resolved, large=display == "large", head=request.method == "HEAD")
    if resolved.stat().st_size > _WORKSPACE_FILE_MAX_BYTES:
        return JSONResponse({"error": "file too large"}, status_code=413)

    # Force revalidation on every load. Without this, browsers fall back to
    # heuristic freshness (~10% of file age since Last-Modified). Two consequences
    # that bit us in practice:
    #   1. Different callers can encode the same file under different paths
    #      (workspace-relative vs absolute), giving each its own cache entry.
    #      A stale entry then sticks around even after the file has been edited.
    #   2. Markdown previews kept showing pre-edit content for minutes/hours.
    # ETag + Last-Modified are still emitted by FileResponse, so a 304 path
    # remains available; we only change *whether* the browser asks.
    return FileResponse(
        resolved,
        media_type="text/plain; charset=utf-8",
        headers={"Cache-Control": "no-cache"},
    )


class _TextDisplayResponse(StreamingResponse):
    def __init__(self, stream: BinaryIO, size: int, headers: dict[str, str]):
        self._stream = stream
        super().__init__(self._chunks(size), media_type="text/plain; charset=utf-8", headers=headers)

    def _chunks(self, remaining: int) -> Iterator[bytes]:
        while remaining:
            chunk = self._stream.read(min(64 * 1024, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            self._stream.close()


def _workspace_text_display(path: Path, *, large: bool, head: bool) -> Response:
    limit = _WORKSPACE_FILE_LARGE_DISPLAY_BYTES if large else _WORKSPACE_FILE_DISPLAY_BYTES
    headers = {"Cache-Control": "no-store"}
    try:
        stream = os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb")
    except OSError:
        return JSONResponse({"error": "file unavailable"}, status_code=404, headers=headers)
    response: _TextDisplayResponse | None = None
    try:
        info = os.fstat(stream.fileno())
        if not S_ISREG(info.st_mode):
            return JSONResponse({"error": "file unavailable"}, status_code=404, headers=headers)
        if info.st_size > limit:
            if not large and info.st_size <= _WORKSPACE_FILE_LARGE_DISPLAY_BYTES:
                headers["X-Ciao-Display-Path"] = quote(path.as_posix(), safe="", errors="surrogateescape")
            return JSONResponse({"error": "file too large"}, status_code=413, headers=headers)
        if large or info.st_size > _WORKSPACE_FILE_MAX_BYTES:
            headers["X-Ciao-Plain-Text"] = "1"
        if head:
            return Response(headers=headers, media_type="text/plain; charset=utf-8")
        response = _TextDisplayResponse(stream, info.st_size, headers)
    except OSError:
        return JSONResponse({"error": "file unavailable"}, status_code=404, headers=headers)
    finally:
        if response is None:
            stream.close()
    return response


async def workspace_file_path(request: Request) -> Response:
    """Canonical absolute identity of a path the standalone viewer opens.

    The file viewer anchors a relative path to `workspace_root` (the install
    root), while a chat pin anchors it to the chat's agent root. A caller that
    holds a viewer path (the care report, the workspace guide, the viewer's own
    open file) and has to pin it resolves it here first, with the viewer's own
    resolver and no fuzzy matching, and pins the absolute result.
    """
    config = request.app.state.config
    raw = request.query_params.get("path", "").strip()
    result = _resolve_workspace_path(_allowed_roots(config), raw, allow_fuzzy=False)
    if isinstance(result, Response):
        return result
    extension = result.suffix.lower()
    if extension not in _WORKSPACE_PINNABLE_EXTS:
        return _unsupported_file_type("pin this file", extension)
    return JSONResponse({"path": result.as_posix()}, headers={"Cache-Control": "no-store"})


# ── HTML artifacts ───────────────────────────────────────────────────────
# An artifact is a self-contained page the model authored (a dashboard, an
# annotated diff, a comparison) that the PWA embeds in the pinned panel.
# It is served from this host, so it needs a policy of its own.

_WORKSPACE_HTML_EXTS = frozenset({".html", ".htm"})

# Read this before "hardening" it: `script-src 'unsafe-inline'` is load-bearing.
# An artifact inlines its own <script> and <style> — that is the entire point of
# a single self-contained file — so removing 'unsafe-inline' does not tighten
# this policy, it breaks every artifact and leaves a blank frame with a console
# error the user never sees.
#
# Containment comes from the other directives, not from script-src:
#   - `sandbox allow-scripts` (no allow-same-origin) puts the document in an
#     opaque origin. It cannot read the session cookie, localStorage, or the
#     embedding page, even though it is served from the same host.
#   - `connect-src 'none'` kills fetch, XHR, WebSocket and EventSource.
#   - `img-src data:` (no http/https) closes the beacon-through-an-image-URL
#     exfiltration path that a permissive img-src leaves open.
#   - `form-action 'none'` and `base-uri 'none'` stop navigation-based leaks.
# The net effect: an artifact can render and respond to clicks, and has no way
# to reach /api/*, phone home, or read anything of the user's.
#
# `allow-popups` and `blob:` sources remain absent. Self-contained audio/video
# artifacts use data URLs, so media access is allowed only for embedded data.
_ARTIFACT_CSP = "; ".join(
    [
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline'",
        "img-src data:",
        "media-src data:",
        "font-src data:",
        "connect-src 'none'",
        "form-action 'none'",
        "base-uri 'none'",
        "frame-ancestors 'self'",
        "sandbox allow-scripts",
    ]
)

# CSP for host-rendered binary previews (PDF, and PPTX after conversion).
# Looser than _ARTIFACT_CSP because the renderer here is the browser's own
# viewer loading our assets, not model-authored markup.
_EMBEDDED_PREVIEW_CSP = "; ".join(
    [
        "default-src 'self'",
        "base-uri 'self'",
        "object-src 'none'",
        "frame-ancestors 'self'",
        "form-action 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        "font-src 'self' data: https://fonts.gstatic.com",
        "connect-src 'self' ws: wss: https://fonts.googleapis.com https://fonts.gstatic.com",
    ]
)

# Error responses from workspace_html are rendered inside the same Preview
# iframe as the artifact, so they must be frameable, and must carry no script.
# This is a separate constant from _ARTIFACT_CSP on purpose.
_ARTIFACT_ERROR_CSP = "; ".join(
    [
        "default-src 'none'",
        "style-src 'unsafe-inline'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'self'",
        "sandbox",
    ]
)

_ARTIFACT_ERROR_MESSAGES: dict[int, str] = {
    400: "No file path was given.",
    403: "This file is outside the folders Ciaobot can show.",
    404: "File not found.",
    415: "Only .html and .htm files can be previewed.",
}


def _artifact_error_page(status_code: int, message: str) -> Response:
    """Frameable HTML error for the artifact Preview iframe (same status)."""
    body = (
        '<!DOCTYPE html><html><head><meta charset="utf-8">'
        "<title>Preview unavailable</title>"
        "<style>body{font-family:system-ui,sans-serif;font-size:14px;"
        "color:#9aa0c0;background:transparent;padding:16px;margin:0}</style>"
        f"</head><body><p>{html.escape(message)}</p></body></html>"
    )
    return Response(
        content=body,
        status_code=status_code,
        media_type="text/html; charset=utf-8",
        headers={
            "Content-Security-Policy": _ARTIFACT_ERROR_CSP,
            "X-Frame-Options": "SAMEORIGIN",
            "Cache-Control": "no-cache",
        },
    )


def _managed_html_store(config, path: Path):
    """Only the entry point of a registered artifact can load its data."""
    if (path.name != "index.html" or path.parent.parent.name not in ("active", "archived")
            or path.parent.parent.parent.name != "Artifacts"):
        return None
    from ciao.artifacts import ArtifactStore

    vault = path.parents[3]
    if any(config.workspace_vault_root(name).resolve() == vault for name in config.workspace_names()):
        if (path.parent / ".artifact.json").is_file():
            return ArtifactStore(vault)
    return None


def _html_too_large(path: Path, size: int) -> Response:
    limit_mib = _WORKSPACE_FILE_DISPLAY_BYTES // (1024 * 1024)
    error = _artifact_error_page(
        413,
        f"This page is {size / (1024 * 1024):.1f} MiB, over the {limit_mib} MiB preview limit. "
        "Use the ⋯ menu → Download to open it in your browser.",
    )
    error.headers["X-Ciao-File-Size"] = str(size)
    error.headers["X-Ciao-Display-Path"] = quote(path.as_posix(), safe="", errors="surrogateescape")
    return error


async def workspace_html(request: Request) -> Response:
    """Serve a workspace ``.html`` file as a renderable page, not as source.

    ``/api/workspace-file`` already serves ``.html`` but as ``text/plain``,
    which is what the panel's Code view wants. This endpoint is the Preview
    side: same file, ``text/html``, under ``_ARTIFACT_CSP``. See that constant
    for why the policy is shaped the way it is.

    Why a real endpoint instead of an ``srcdoc`` iframe: ``srcdoc`` and
    ``blob:`` documents inherit the *embedder's* CSP, which is ``script-src
    'self'`` (``ciao/web/security.py``). Inline artifact script would be
    silently blocked. A frame loaded from a URL gets its own CSP from these
    response headers instead.

    Ordinary previews share the normal display cap, independent of source
    editing and snapshots. On error the response is a small frameable HTML page
    (``_artifact_error_page``) with the same status, so the Preview frame shows
    why instead of the browser's blocked-frame page.

    Fuzzy resolution is kept for parity with the Code view, so the same path
    string that shows the source also renders the page. Note that this means
    fuzzy matching decides which document gets to execute script; the sandbox
    above is what keeps that from mattering.
    """
    config = request.app.state.config
    raw = request.query_params.get("path", "").strip()
    roots = _allowed_roots(config)
    # An archived pin must never fall through to another dashboard's index.html.
    managed_pin = raw.endswith("/index.html") and "/Artifacts/" in f"/{raw}"
    result = _resolve_workspace_path(roots, raw, allow_fuzzy=not managed_pin)
    if isinstance(result, Response):
        return _artifact_error_page(
            result.status_code,
            _ARTIFACT_ERROR_MESSAGES.get(
                result.status_code, f"Preview failed (HTTP {result.status_code})."
            ),
        )
    resolved = result

    if resolved.suffix.lower() not in _WORKSPACE_HTML_EXTS:
        return _artifact_error_page(415, _ARTIFACT_ERROR_MESSAGES[415])
    store = _managed_html_store(config, resolved)
    head = request.method == "HEAD"
    if store is None:
        limit = _WORKSPACE_FILE_DISPLAY_BYTES
        try:
            size = resolved.stat().st_size
            if size > limit:
                return _html_too_large(resolved, size)
            if not head:
                with resolved.open("rb") as stream:
                    # A concurrent rewrite can grow the file after stat.
                    data = stream.read(limit + 1)
                    if len(data) > limit:
                        return _html_too_large(resolved, max(len(data), os.fstat(stream.fileno()).st_size))
                source = data.decode("utf-8", errors="replace")
        except OSError:
            return _artifact_error_page(404, _ARTIFACT_ERROR_MESSAGES[404])
    elif not head:
        from ciao.file_kernel import QueueLockError
        try:
            source = await asyncio.to_thread(store.render, resolved.parent.name)
        except (OSError, ValueError, QueueLockError):
            return _artifact_error_page(409, "Could not load this artifact. Check its files and try again.")

    # The bridge script is what makes the rendered page commentable: it watches
    # selections inside the sandboxed frame and posts anchors to the panel via
    # postMessage — the only channel an opaque-origin frame has. Inline script
    # is already permitted ('unsafe-inline' is load-bearing for artifacts), and
    # a fragment without <head> still gets the bridge prepended. Injecting
    # model-authored text is not a concern: we append our own markup, never
    # user content.
    from ciao.web.artifact_bridge import inject_bridge, inject_managed_bridge

    template_headers: dict[str, str] = {}
    content: str | bytes = b""
    if not head:
        if store is None:
            content = inject_bridge(source)
        else:
            content, template = await asyncio.to_thread(inject_managed_bridge, source)
            template_headers["X-Artifact-Template"] = template
    response = Response(
        content=content,
        media_type="text/html; charset=utf-8",
        headers={
            **template_headers,
            "Content-Security-Policy": _ARTIFACT_CSP,
            # SecurityHeadersMiddleware sets X-Frame-Options: DENY through
            # setdefault, so an explicit value here wins and lets the PWA
            # embed the frame. frame-ancestors above is the modern equivalent;
            # both are sent because the desktop shell's webview is older.
            "X-Frame-Options": "SAMEORIGIN",
            # Same revalidation reasoning as workspace_file: the panel reloads
            # the frame after the model revises an artifact, and a heuristically
            # fresh cache entry would show the pre-edit page.
            "Cache-Control": "no-cache",
        },
    )
    if head:
        # The rendered length is unknown until the bridge is injected.
        del response.headers["content-length"]
    return response


_VAULT_MD_EXCLUDE_DIRS = frozenset({"Logs", "Templates", ".obsidian"})


def _collect_vault_markdown_paths(config) -> list[str]:
    """Walk the allowed roots for markdown paths, relative to the workspace.

    Synchronous on purpose: this whole traversal is one read operation that the
    route hands to a bounded worker, so the event loop never runs it inline.
    """
    workspace = config.workspace_root.resolve()
    paths: list[str] = []
    seen: set[str] = set()
    for root in _allowed_roots(config):
        if not root.is_dir():
            continue
        for md_path in root.rglob("*.md"):
            try:
                rel = md_path.relative_to(root)
            except ValueError:
                continue
            if any(part.startswith(".") for part in rel.parts):
                continue
            if any(part in _VAULT_MD_EXCLUDE_DIRS for part in rel.parts):
                continue
            try:
                resolved = md_path.resolve()
            except OSError:
                continue
            try:
                display = resolved.relative_to(workspace).as_posix()
            except ValueError:
                display = str(resolved)
            if display in seen:
                continue
            seen.add(display)
            paths.append(display)
        for md_path in root.rglob("*.markdown"):
            try:
                rel = md_path.relative_to(root)
            except ValueError:
                continue
            if any(part.startswith(".") for part in rel.parts):
                continue
            if any(part in _VAULT_MD_EXCLUDE_DIRS for part in rel.parts):
                continue
            try:
                resolved = md_path.resolve()
            except OSError:
                continue
            try:
                display = resolved.relative_to(workspace).as_posix()
            except ValueError:
                display = str(resolved)
            if display in seen:
                continue
            seen.add(display)
            paths.append(display)
    paths.sort()
    return paths


async def vault_markdown_paths(request: Request) -> JSONResponse:
    """Return workspace-relative paths to markdown files for link resolution."""
    config = request.app.state.config
    key = f"vault_markdown_paths:{config.workspace_root.resolve()}:{getattr(config, 'vault_root', '')}"
    paths = await run_read(key, lambda: _collect_vault_markdown_paths(config))
    return JSONResponse({"paths": paths})


_BACKLINKS_LIMIT = 30


def _without_markdown_extension(path: str) -> str:
    return re.sub(r"\.(?:md|markdown)$", "", path, flags=re.IGNORECASE)


def _normalize_vault_link_ref(ref: str) -> str:
    normalized = ref.strip().replace("\\", "/")
    if normalized.startswith("memory-vault/"):
        normalized = normalized[len("memory-vault/"):]
    return _without_markdown_extension(normalized)


def _add_backlink_index_entry(
    index: dict[str, list[str]],
    key: str,
    path: str,
) -> None:
    if not key:
        return
    matches = index.setdefault(key, [])
    if path not in matches:
        matches.append(path)


def _build_backlink_index(paths: Iterable[str]) -> dict[str, list[str]]:
    """Build the same path/stem lookup keys as the frontend vault-link index."""
    index: dict[str, list[str]] = {}
    for path in paths:
        no_ext = _without_markdown_extension(path)
        _add_backlink_index_entry(index, no_ext, path)
        _add_backlink_index_entry(index, posixpath.basename(no_ext), path)
        marker = "memory-vault/"
        marker_index = no_ext.find(marker)
        if marker_index >= 0:
            _add_backlink_index_entry(
                index,
                no_ext[marker_index + len(marker):],
                path,
            )
    return index


def _resolve_backlink_target(
    ref: str,
    current_path: str,
    index: dict[str, list[str]],
    path_set: set[str],
) -> str | None:
    """Resolve one link ref using the frontend's relative/path/stem rules.

    ``ref`` comes from ``vault_lint._links_in`` and is already note-relative and
    extension-less (`./People/Mo`), so the relative candidates below are the
    exact target in the common case. The path/stem fallbacks still matter: a
    note under ``Logs/`` cites vault-root-relative paths (see
    ``ciao/insights.py``), and those only resolve through the index.
    """
    normalized = _normalize_vault_link_ref(ref)
    if not normalized:
        return None

    current_dir = posixpath.dirname(current_path)
    relative_candidates = [
        posixpath.normpath(posixpath.join(current_dir, f"{normalized}.md")),
        posixpath.normpath(posixpath.join(current_dir, f"{normalized}.markdown")),
    ]
    for candidate in relative_candidates:
        if candidate in path_set:
            return candidate

    direct = index.get(normalized, [])
    if len(direct) == 1:
        return direct[0]
    if len(direct) > 1:
        relative_pick = next(
            (path for path in direct if path in relative_candidates),
            None,
        )
        if relative_pick is not None:
            return relative_pick
        if "/" in normalized:
            return direct[0]
        return None

    tail = posixpath.basename(normalized)
    stem_matches = index.get(tail, [])
    if len(stem_matches) == 1:
        return stem_matches[0]
    return None


def _references_note(
    content: str,
    current_path: str,
    target_path: str,
    index: dict[str, list[str]],
    path_set: set[str],
) -> bool:
    """True if ``content`` has a markdown link resolving to ``target_path``.

    Reuses ``vault_lint._links_in`` so links documented inside code fences/spans
    or escaped (``\\[label](x.md)``) don't count, and so a backlink and a
    broken-link finding can never disagree about what a link is. Resolution
    mirrors the frontend so two notes with the same filename stem do not share
    false backlinks.
    """
    for ref in _links_in(content):
        if _resolve_backlink_target(ref, current_path, index, path_set) == target_path:
            return True
    return False


def _collect_vault_backlinks(config, target_path: str) -> list[dict[str, str]]:
    """Traverse candidate notes and return incoming links to ``target_path``.

    The whole read — walk, index build, and per-note read/link parse — is one
    synchronous operation for the route to hand to a bounded worker.
    """
    workspace_root = config.workspace_root.resolve()
    candidates: list[tuple[Path, str]] = []
    seen_paths: set[str] = set()

    for root in _allowed_roots(config):
        if not root.is_dir():
            continue
        for pattern in ("*.md", "*.markdown"):
            for md_path in root.rglob(pattern):
                try:
                    relative_parts = md_path.relative_to(root).parts
                    resolved = md_path.resolve()
                except (OSError, ValueError):
                    continue
                if any(
                    part.startswith(".") or part in EXCLUDE_DIRS
                    for part in relative_parts
                ):
                    continue
                try:
                    display_path = str(resolved.relative_to(workspace_root))
                except ValueError:
                    display_path = str(resolved)
                display_path = display_path.replace("\\", "/")
                if display_path in seen_paths:
                    continue
                seen_paths.add(display_path)
                candidates.append((resolved, display_path))

    candidates.sort(key=lambda item: item[1])
    path_set = {display_path for _path, display_path in candidates}
    clean_target = _LINE_SUFFIX_RE.sub("", target_path).replace("\\", "/")
    resolved_target = next(
        (display for _path, display in candidates if display == clean_target),
        None,
    )
    if resolved_target is None:
        try:
            raw_target = Path(clean_target)
            target_on_disk = (
                raw_target.resolve()
                if raw_target.is_absolute()
                else (workspace_root / raw_target).resolve()
            )
        except (OSError, ValueError):
            return []
        resolved_target = next(
            (display for path, display in candidates if path == target_on_disk),
            None,
        )
    if resolved_target is None:
        return []

    index = _build_backlink_index(path_set)
    target_stem = Path(resolved_target).stem.casefold()
    backlinks: list[dict[str, str]] = []
    for md_path, display_path in candidates:
        if display_path == resolved_target:
            continue
        try:
            content = md_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue

        # Cheap gate before the code-fence stripping + link parse in _links_in.
        if target_stem not in content.casefold():
            continue

        if _references_note(
            content,
            display_path,
            resolved_target,
            index,
            path_set,
        ):
            backlinks.append({"path": display_path, "title": md_path.stem})
            if len(backlinks) >= _BACKLINKS_LIMIT:
                return backlinks
    return backlinks


async def vault_backlinks(request: Request) -> JSONResponse:
    """Return notes that link to the given markdown path (incoming links)."""
    target_path = request.query_params.get("path", "").strip()
    if not target_path:
        return JSONResponse({"backlinks": []})
    config = request.app.state.config
    key = (
        f"vault_backlinks:{config.workspace_root.resolve()}:"
        f"{getattr(config, 'vault_root', '')}:{target_path}"
    )
    backlinks = await run_read(key, lambda: _collect_vault_backlinks(config, target_path))
    return JSONResponse({"backlinks": backlinks})


# How many overdue entries one Memory Map node names inline. The counts beside
# them are uncapped, so the cap costs the reader nothing but a "+N more" — and
# the alternative is a node card the height of a note with fifty overdue
# bullets, inside a graph that is a picture of the whole vault.
_MAP_ENTRY_FINDINGS = 3
_MAP_FACT_KEY = secrets.token_bytes(32)


def _sign_map_fact(workspace: str, path: str, digest: str) -> str:
    payload = json.dumps([workspace, path, digest]).encode()
    return digest + "." + hmac.digest(_MAP_FACT_KEY, payload, "sha256").hex()


def _map_fact_ids(
    document: EntryDocument, findings: tuple[EntryVerdict, ...], info: os.stat_result | None,
) -> dict[str, str]:
    """Only attest to a complete, unambiguous assertion the card shows."""
    if info is None or not findings:
        return {}
    from ciao.note_entries import DIAG_STAMP_DUPLICATE, strip_markdown_noise

    visible = {v.identity: v for v in findings[:_MAP_ENTRY_FINDINGS]}
    ids = {}
    for entry in document.entries:
        verdict = visible.get(entry.identity)
        if not verdict or DIAG_STAMP_DUPLICATE in entry.diagnostics:
            continue
        # Compare the complete card prose (including link labels) before
        # the audit's excerpt cap. The signed revision still covers the URLs.
        if len(entry.text.rstrip("\r\n").splitlines()) != 1:
            continue
        assertion = " ".join(strip_markdown_noise(entry.text).split())
        if not assertion or assertion != verdict.excerpt:
            continue
        digest = _map_fact_digest(verdict, info)
        ids[entry.identity] = _sign_map_fact(entry.workspace, verdict.path, digest)
    return ids


def _map_fact_digest(verdict: EntryVerdict, info: os.stat_result) -> str:
    # Identity distinguishes duplicate bullets but deliberately survives a
    # re-stamp. Bind the whole file too, including the inherited age clock.
    key = f"{verdict.identity}:{verdict.revision}:{info.st_dev}:{info.st_ino}:{info.st_mtime_ns}:{info.st_ctime_ns}"
    return hashlib.sha256(key.encode()).hexdigest()


def _read_map_note(root: Path, relative: Path) -> tuple[str, os.stat_result]:
    from ciao.os_support.folder_io import open_chain, read_regular

    parent, _ = open_chain(str(root), relative.parts)
    try:
        size = os.stat(relative.name, dir_fd=parent, follow_symlinks=False).st_size
        raw, info = read_regular(parent, relative.name, size + 1)
        if info.st_nlink != 1 or len(raw) != info.st_size or len(raw) != size:
            raise ValueError("Unsafe or changed note")
        return raw.decode("utf-8"), info
    finally:
        os.close(parent)


def _confirm_memory_fact(config: Any, workspace: str, path: str, fact_id: str) -> None:
    from ciao import file_kernel, memory_audit, note_entries

    digest = fact_id.partition(".")[0]
    if not fact_id.isascii() or not hmac.compare_digest(fact_id, _sign_map_fact(workspace, path, digest)):
        raise ValueError("Invalid confirmation")
    [(root, prefix)] = [(root, prefix) for root, name, prefix in config.vault_scan_targets()
                        if name == workspace]
    relative = Path(path).relative_to(prefix)
    if (relative.suffix != ".md" or ".." in relative.parts or Path(path).as_posix() != path
            or memory_audit.never_aged(path) or not config.ciao_owned_vault_index(workspace)):
        raise ValueError("Not a writable graph note")
    target = root / relative
    with file_kernel.queue_lock(target):
        text, info = _read_map_note(root, relative)
        # Use the graph's own ignore rules, type inference and detector on
        # this one locked snapshot, without rescanning the whole workspace.
        notes = scan_vault(root, workspace=workspace, path_prefix=prefix,
                           captured={relative: text.replace("\r\n", "\n")})
        if len(notes) != 1 or notes[0].path_key != path:
            raise ValueError("Not a graph note")
        note = notes[0]
        today = datetime.now(UTC).date()
        _, findings, document = memory_audit.note_entry_coverage(
            text, note_type=note.type, updated=note.updated, mtime=info.st_mtime,
            note_path=relative.as_posix(), rendered=path, title=note.title,
            workspace=workspace, today=today,
        )
        ids = _map_fact_ids(document, findings, info)
        entry = next((e for e in document.entries if ids.get(e.identity) == fact_id), None)
        if entry is None:
            raise ValueError("Fact changed")
        updated = note_entries.verify_entry(document, entry, today)

        @contextlib.contextmanager
        def unchanged() -> Iterator[None]:
            current, stat = _read_map_note(root, relative)
            if current != text or not os.path.samestat(info, stat) or info.st_ctime_ns != stat.st_ctime_ns:
                raise ValueError("Note changed during confirmation")
            yield

        file_kernel.write_queue_atomically(
            target, updated, publish_guard=unchanged,
            mtime_ns=None if memory_audit.parse_verified_date(note.updated) else info.st_mtime_ns,
        )


async def confirm_memory_fact(request: Request) -> JSONResponse:
    config = request.app.state.config
    workspace = request.query_params.get("workspace", "").strip()
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse({"error": "Invalid JSON"}, status_code=400)
    if (not workspace or config.workspace(workspace) is None or not isinstance(body, dict)
            or not all(isinstance(body.get(k), str) and body[k] for k in ("path", "fact_id"))):
        return JSONResponse({"error": "Expected workspace, path and fact_id"}, status_code=400)
    try:
        await asyncio.to_thread(_confirm_memory_fact, config, workspace, body["path"], body["fact_id"])
    except QueueLockError:
        return JSONResponse({"error": "The note is busy"}, status_code=503)
    except (OSError, ValueError):
        return JSONResponse({"error": "The note changed or cannot be safely confirmed"}, status_code=409)
    return JSONResponse({"ok": True})


def _vault_graph_payload(config: Any, workspace: str | None) -> dict[str, Any]:
    """Everything vault_graph returns, built off the event loop."""
    # Every vault in the install: one per agent root. Scanning `config.vault_root`
    # would return zero notes.
    from ciao.fts_search import ConnectedRegistration, lookup_connected_entries

    registration = ConnectedRegistration.capture(Path(config.state_path).parent)
    targets = config.vault_scan_targets()
    # Each target IS one workspace, so a `?workspace=`
    # request can drop the other roots before the scan instead of reading and
    # parsing every note in the install only to filter them out below — the
    # scan is the whole cost of this route.
    in_scope = [t for t in targets if workspace and t[1] == workspace]
    scan_list = in_scope or targets
    # Reads and parses every markdown file. The caller threads the whole
    # payload, so this scan runs off the event loop with the rest of it (a
    # large vault otherwise stalls the 5s chat-socket keepalives too).
    registration.verify()
    connected = {}
    for root, name, _prefix in scan_list:
        if name and not config.ciao_owned_vault_index(name):
            try:
                connected[name] = lookup_connected_entries(
                    root, name, Path(config.state_path).parent, Path(config.workspace_root),
                    source_roots=config.index_source_roots(), registration=registration, vault_base=config.vault_root,
                )
            except OSError as exc:
                logger.warning("Cannot build the local index for %s: %s", name, exc)
                connected[name] = []
    entries, absolute = scan_targets(scan_list, connected=connected)
    writable = {name: (root, prefix) for root, name, prefix in scan_list if name and name not in connected}
    if in_scope:
        # The picker lists every workspace, and this scan only saw one. Taken
        # from the targets whose vault exists, which is the same set the full
        # scan would have produced entries for.
        workspaces = sorted(ws for root, ws, _ in targets if ws and (connected.get(ws) or Path(root).is_dir()))
    else:
        workspaces = sorted({e.workspace for e in entries if e.workspace})
    scoped = filter_entries(entries, workspace=workspace) if workspace else entries
    graph = _build_graph(scoped)
    by_path = {e.path_key for e in scoped}

    # `mtime` lets the Memory Map seed its local view from the note you touched
    # most recently, which is a far more useful entry point than "whatever the
    # biggest hub is". Entry carries no timestamp, so stat the files here; it is
    # one stat per note against files scan_vault has just read anyway.
    mtimes: dict[str, float] = {}

    def _mtime(rel: str) -> float:
        # Resolved through the scan's own map. Rendered paths are no longer a
        # fixed offset from one vault root, so stripping a `memory-vault/`
        # prefix and joining resolved to nothing on a migrated install and every
        # note reported mtime 0 — which silently broke the map's "most recently
        # touched note" entry point rather than failing loudly.
        if rel in mtimes:
            return mtimes[rel]
        target = absolute.get(rel)
        if target is None:
            mtimes[rel] = 0.0
            return 0.0
        try:
            mtimes[rel] = target.stat().st_mtime
        except OSError:
            # A note indexed but unreadable (race with a delete, broken
            # symlink) must not fail the whole graph request.
            mtimes[rel] = 0.0
        return mtimes[rel]

    # Aging uses the one predicate the audit and ``note_related`` also use. Notes
    # that are bookkeeping (Workspace/ files, templates, completed projects) and
    # exempt types (logs, journals) keep their age but are never flagged.
    from ciao.entity_types import load_entity_types
    from ciao.memory_audit import never_aged, note_review_due, note_verification, recent_care_checks

    current_date = datetime.now().date()
    checks = {name: recent_care_checks(root, current_date) for root, name, _ in scan_list}
    registries = {name: load_entity_types(root) for root, name, _ in scan_list}
    prefixes = {name: prefix for _, name, prefix in scan_list}

    def _entry_coverage_for(e, relative: str) -> dict[str, Any] | None:
        """One node's per-entry freshness, from the audit's own detector.

        ``None`` for a node whose body could not be read, which is the honest
        answer: this node cannot say what is inside the note, and a coverage
        figure of zero would read as "nothing to check".

        Like ``os-audit``, report overdue bullets independently of whole-note
        eligibility. A Care review does not verify every bullet.

        The findings list is capped: the map is a picture of the whole vault, and
        a note with fifty overdue bullets must not become a fifty-row card. The
        counts beside it are the uncapped truth.
        """
        from ciao.memory_audit import note_entry_coverage

        # Bookkeeping notes are never flagged, so their entries are not worth parsing.
        if never_aged(relative):
            return None
        target = absolute.get(e.path_key)
        if target is None:
            return None
        info = None
        try:
            if e.workspace in writable:
                root, prefix = writable[e.workspace]
                tail = e.path.relative_to(prefix)
                relative = tail.as_posix()
                text, info = _read_map_note(root, tail)
            else:
                text = target.read_bytes().decode("utf-8")
                relative = target.relative_to(config.workspace_vault_root(e.workspace)).as_posix()
        except (OSError, ValueError):
            return None
        coverage, selected, document = note_entry_coverage(
            text,
            note_type=e.type or "",
            updated=e.updated or "",
            mtime=_mtime(e.path_key),
            note_path=relative,
            rendered=e.path_key,
            title=e.title,
            workspace=str(e.workspace or ""),
            today=current_date,
            registry=registries[e.workspace],
        )
        fact_ids = _map_fact_ids(document, selected, info)
        return {
            "entries": coverage.entries,
            "checked": coverage.checked,
            "exempt": coverage.exempt,
            "unverified": coverage.unverified,
            "uncovered": coverage.uncovered,
            "stale": coverage.stale,
            # Whether this note's TYPE never ages out — a `log`, a `journal`, a
            # `Workspace/` queue. Carried so a client can say so, because
            # `uncovered` on a journal is a different statement from `uncovered`
            # on a person note: the first is a record of what happened and is not
            # meant to be verified at all, the second is a fact nobody has read.
            # Without it the only way to tell them apart is to keep a copy of
            # the exempt set in the browser.
            "note_exempt": coverage.note_exempt,
            "coverage_ratio": round(coverage.coverage_ratio, 4),
            "fully_verified": coverage.fully_verified,
            "stale_entries": [
                {
                    "identity": verdict.identity,
                    **({"fact_id": fact_ids[verdict.identity]} if verdict.identity in fact_ids else {}),
                    "excerpt": verdict.excerpt,
                    "reason": verdict.reason_code,
                    "detail": verdict.reason,
                    "age_days": verdict.age_days,
                    "last_verified": (
                        verdict.last_verified.isoformat()
                        if verdict.last_verified
                        else ""
                    ),
                    "own_date": verdict.own_date,
                }
                for verdict in selected[:_MAP_ENTRY_FINDINGS]
            ],
            "more_stale_entries": max(0, len(selected) - _MAP_ENTRY_FINDINGS),
        }

    def _staleness_fields(e) -> dict[str, Any]:
        """Care defers a reviewed path without changing note age or fact coverage."""
        relative = e.path.relative_to(prefixes[e.workspace]).as_posix()
        recent = checks[e.workspace]
        checked = recent.get(relative)
        verification = note_verification(
            e.type or "", e.updated or "", _mtime(e.path_key), today=current_date,
            registry=registries[e.workspace],
        )
        return {
            "stale": note_review_due(relative, verification, recent),
            "age_days": verification.age_days if verification else None,
            "threshold_days": verification.threshold_days if verification else None,
            "check": {"checked_on": checked} if checked else None,
            "entry_coverage": _entry_coverage_for(e, relative),
        }

    nodes = [
        {
            "id": e.path_key,
            "title": e.title,
            "type": e.type,
            "tags": e.tags,
            "aliases": e.aliases,
            "description": e.description,
            "workspace": e.workspace,
            "degree": len(graph.get(e.path_key, ())),
            "mtime": _mtime(e.path_key),
            "updated": e.updated,
            **_staleness_fields(e),
        }
        for e in scoped
    ]
    seen: set[tuple[str, str]] = set()
    edges = []
    for src, targets in graph.items():
        if src not in by_path:
            continue
        for tgt in targets:
            if tgt not in by_path:
                continue
            first, second = sorted((src, tgt))
            key = (first, second)
            if key in seen:
                continue
            seen.add(key)
            edges.append({"source": key[0], "target": key[1]})
    return {
        "workspace": workspace or "all",
        "workspaces": workspaces,
        "nodes": nodes,
        "edges": edges,
    }


async def vault_graph(request: Request) -> JSONResponse:
    """Return the vault as a note graph for the Memory Map page.

    Nodes are notes with frontmatter (or an inferred type); edges come from
    both frontmatter ``related:``/``relatedTo:`` and body markdown links,
    already merged and resolved to real paths by ``vault_index.scan_vault``.
    Optional ``?workspace=`` scopes to one logical workspace; cross-workspace
    edges are dropped rather than left dangling.

    Each node also carries ``entry_coverage``: what
    :func:`ciao.memory_audit.note_entry_coverage` found inside it, one level in
    from the node's own age. A note is not the unit a person keeps current, and
    a map that could only say "this note is current" would show a re-stamped
    person note as clean while it held an address from 2019.
    """
    config = request.app.state.config
    workspace = request.query_params.get("workspace", "").strip() or None
    # Scanning, parsing every note body for entry coverage and reading the
    # check state are all synchronous file and CPU work; on the loop they
    # stalled every other request for over a second on a real vault.
    from ciao.fts_search import ConnectedIndexBusy, ConnectedWorkspaceChanged

    try:
        return JSONResponse(await asyncio.to_thread(_vault_graph_payload, config, workspace))
    except ConnectedWorkspaceChanged as exc:
        return JSONResponse({"error": str(exc)}, status_code=409)
    except ConnectedIndexBusy as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)


async def vault_shared_brain_graph(request: Request) -> JSONResponse:
    """Read the shared note graph for exactly one registered workspace."""
    from ciao.fts_search import ConnectedRegistration, ConnectedWorkspaceChanged
    from ciao.shared_brain_graph import Graph, build_graph

    config = request.app.state.config
    workspace_name = request.query_params.get("workspace", "").strip()
    headers = {"Cache-Control": "no-store"}
    if not workspace_name:
        return JSONResponse({"error": "workspace is required"}, status_code=400, headers=headers)
    workspace = config.workspace(workspace_name)
    if workspace is None:
        return JSONResponse({"error": "unknown workspace"}, status_code=404, headers=headers)
    runtime = Path(config.state_path).parent

    def collect() -> tuple[Graph, ConnectedRegistration]:
        registration = ConnectedRegistration.capture(runtime)
        return build_graph(config, workspace, registration), registration

    try:
        graph, registration = await run_read(
            f"shared-brain-graph:{runtime}:{id(workspace)}", collect,
        )
        registration.verify()
    except ConnectedWorkspaceChanged:
        return JSONResponse({"error": "workspace registration changed"}, status_code=409, headers=headers)
    except (OSError, ValueError):
        return JSONResponse({"error": "workspace registration unavailable"}, status_code=503, headers=headers)
    return JSONResponse(graph, headers=headers)


def _care_display_path(config: CiaoConfig, path: Path) -> str:
    """The path the file viewer opens: workspace-relative when it can be."""
    try:
        return path.relative_to(Path(config.workspace_root).resolve()).as_posix()
    except (ValueError, OSError):
        return str(path)


def _parse_iso(value: str) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _care_keys(report: dict[str, Any], scope: str) -> dict[str, dict[str, Any]]:
    """Match the finding across reads, even if another item was removed or reordered."""
    rows: dict[str, dict[str, Any]] = {}
    for group, fields in (("needs_you", ("title", "detail", "path", "section")), ("steps", ("id",))):
        for item in report[group]:
            identity = json.dumps([group, *(item[field] for field in fields)])
            key = scope + ":" + hashlib.sha256(identity.encode()).hexdigest()
            rows[key] = item
    return rows


async def care_report(request: Request) -> JSONResponse:
    """GET one workspace's Workspace care report, parsed (read-only).

    The source is `<vault>/Workspace/Care-Report.md`, the checklist the daily
    care run writes; :mod:`ciao.care_report` reads it with a size cap and never
    raises, so a missing file is the "never run" state, not an error.

    Whether a run is in progress comes from the care schedule itself: the
    scheduler stamps `last_status = "running"` at dispatch and overwrites it with
    the outcome. The step it is on is the report's first open `- [ ]` line, and
    only when the report was written after that dispatch: before the new run has
    rewritten the checklist, the file on disk is the previous run's.
    """
    config = request.app.state.config
    workspace = request.query_params.get("workspace", "").strip()
    if not workspace or config.workspace(workspace) is None:
        return JSONResponse({"error": "workspace is required"}, status_code=400)
    try:
        vault = Path(config.workspace_vault_root(workspace)).resolve()
    except (AttributeError, ValueError, OSError) as exc:
        # The detail can name an absolute path: it goes to the log, not the client.
        logger.warning("care report: vault for %s unavailable: %s", workspace, exc)
        return JSONResponse({"error": "vault unavailable"}, status_code=409)
    body: dict[str, Any] = await asyncio.to_thread(read_care_report, vault, config=config, workspace_name=workspace)
    pcm = getattr(request.app.state, "project_chat_manager", None)
    discussions = pcm.care_discussions(workspace) if pcm else {}
    scope = discussion_scope(config.workspace(workspace), vault)
    for key, row in _care_keys(body, scope).items():
        row["care_key"] = key
        if key in discussions:
            row["chat_id"] = discussions[key]
    references = durable_memory_guide_path().parent / "references"
    for step in body["steps"]:
        name = CARE_STEP_FILES.get(step["id"]) or LEGACY_CARE_STEP_FILES.get(step["id"], "")
        step["step_file"] = str(references / name) if name else ""
    # The item's own path is vault-relative (and confined by the parser); the
    # file viewer wants the workspace-relative one. The guide is found by the
    # app itself, so it has none here.
    for item in body["needs_you"]:
        path = item["path"]
        item["open_path"] = _care_display_path(config, vault / path) if path and path != CARE_GUIDE_PATH else ""

    schedule: dict[str, Any] | None = None
    running: dict[str, Any] | None = None
    sm = getattr(request.app.state, "schedule_manager", None)
    if sm is not None:
        schedule_id = system_schedule_id(CARE_SCHEDULE_BASE_ID, workspace)
        try:
            current = sm.get_with_revision(schedule_id)
        except ScheduleStoreCorrupt:
            current = None
        entry = current[0] if current is not None else None
        if entry is not None:
            run_id = ""
            if pcm and entry.last_run_chat_id:
                run = pcm.get_chat(entry.last_run_chat_id)
                if run and (project := pcm.get_project(run.project_id)) and project.workspace == workspace:
                    run_id = run.chat_id
            schedule = {
                "id": entry.schedule_id,
                "enabled": bool(entry.enabled),
                "last_status": entry.last_status or "",
                "last_run_at": entry.last_dispatched_at or "",
                "last_run_chat_id": run_id,
            }
            recheck = getattr(sm, "care_rechecking_since", {}).get(schedule_id)
            if recheck:
                running = {"since": recheck, "step": "", "index": 0, "total": 0}
            elif entry.last_status == "running":
                since = _parse_iso(entry.last_dispatched_at or "")
                written = _parse_iso(body["modified_at"])
                fresh = since is not None and written is not None and written >= since
                open_steps = [s for s in body["steps"] if s["state"] == "open"] if fresh else []
                counts = body["counts"]
                running = {
                    "since": entry.last_dispatched_at or "",
                    "step": open_steps[0]["id"] if open_steps else "",
                    "index": counts["done"] + counts["blocked"] + 1 if open_steps else 0,
                    "total": counts["total"] if open_steps else 0,
                }
    body.update({
        "workspace": workspace,
        "report_path": _care_display_path(config, vault / CARE_REPORT_PATH),
        "unsure_path": _care_display_path(config, vault / CARE_UNSURE_PATH),
        "schedule": schedule,
        "running": running,
    })
    return JSONResponse(body)


# The largest body the Unsure page sends: an action and a line id, or for a
# `restore` the removed line itself (at most 4,000 characters, JSON-escaped).
_UNSURE_BODY_MAX_BYTES = 32 * 1024


def _unsure_error(message: str, status: int, code: str) -> JSONResponse:
    return JSONResponse({"error": message, "code": code}, status_code=status)


async def _bounded_body(request: Request, limit: int) -> bytes | None:
    """The request body, or None once it passes `limit` bytes (never buffered past it)."""
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > limit:
        return None
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > limit:
            return None
    return bytes(body)


def _care_running(request: Request, workspace: str) -> bool:
    """Whether the workspace's care run is in progress (the scheduler's own stamp)."""
    sm = getattr(request.app.state, "schedule_manager", None)
    if sm is None:
        return False
    try:
        current = sm.get_with_revision(system_schedule_id(CARE_SCHEDULE_BASE_ID, workspace))
    except ScheduleStoreCorrupt:
        return False
    entry = current[0] if current is not None else None
    return entry is not None and entry.last_status == "running"


def _change_unsure_decision(
    store: CaptureStore | None, vault: Path, op: str, target: str, transfers: dict[str, str] | None,
) -> dict[str, Any]:
    try:
        question = store.question_for_item(target) if store is not None and op in ("tick", "remove") else None
    except OSError:
        raise UnsureError("the linked question could not be checked", 503, "question_unavailable") from None
    if question is None:
        return change_line(vault, op, target, transfers=transfers)

    def check_question() -> None:
        if question.answer is None:
            raise UnsureError("answer the linked question first", 409, "question_pending")
        raise UnsureError("review the decision from the linked question", 409, "question_answered")

    return change_line(vault, op, target, before_change=check_question, transfers=transfers)


async def unsure_list(request: Request) -> JSONResponse:
    """GET or change one workspace's Unsure list, `<vault>/Workspace/Unsure.md`.

    GET `?workspace=<name>` answers the list parsed (see
    :func:`ciao.unsure_list.read_list`) plus the file's display path. POST
    `{"workspace", "op": "tick" | "untick" | "remove", "id"}` changes the one
    item line with that id under the list's file lock and answers the list as
    written; `{"workspace", "op": "restore", "line", "before"?, "after"?, "section"?}`
    adds one unticked line back where the page removed it from (its Undo,
    :func:`ciao.unsure_list.restore_line`). Every refusal carries a `code`: `line_changed` (409, the page
    reads again), `question_pending` or `question_answered` (409, use the
    linked card), `question_unavailable` (503), `care_running` (423: the care run edits the file with its own
    tools, which do not take the lock), `not_plain_file` (422), `too_large`
    (413), `busy` (503, lock held past 2 s), `vault_unavailable` (503),
    `bad_request` (400). The client names a workspace, never a path, and line
    text is never logged.
    """
    config = request.app.state.config
    if request.method == "POST":
        raw = await _bounded_body(request, _UNSURE_BODY_MAX_BYTES)
        if raw is None:
            return _unsure_error("body too large", 413, "too_large")
        try:
            body = json.loads(raw or b"{}")
        except ValueError:
            return _unsure_error("bad json", 400, "bad_request")
        if not isinstance(body, dict):
            return _unsure_error("bad json", 400, "bad_request")
        workspace = str(body.get("workspace", "")).strip()
        op = str(body.get("op", ""))
        target = str(body.get("id", ""))
        line = body.get("line")
        before = body.get("before", "")
        after = body.get("after", "")
        section = body.get("section", "")
        if op == "restore":
            if not all(isinstance(value, str) for value in (line, before, after, section)):
                return _unsure_error("line is required", 400, "bad_request")
        elif op not in ("tick", "untick", "remove") or not is_unsure_line_id(target):
            return _unsure_error("op and id are required", 400, "bad_request")
    else:
        workspace = request.query_params.get("workspace", "").strip()
    registration = config.workspace(workspace)
    if registration is None:
        return _unsure_error("workspace is required", 400, "bad_request")
    try:
        vault = Path(config.workspace_vault_root(workspace)).resolve()
    except (AttributeError, ValueError, OSError) as exc:
        logger.warning("unsure list: vault for %s unavailable: %s", workspace, type(exc).__name__)
        return _unsure_error("the workspace's vault is not available", 503, "vault_unavailable")
    if request.method == "POST" and _care_running(request, workspace):
        return _unsure_error("Workspace care is running and may be editing the list; try again when it finishes", 423, "care_running")
    pcm = getattr(request.app.state, "project_chat_manager", None)
    scope = discussion_scope(registration, vault)
    try:
        if request.method == "POST":
            with registered_queue_or_none(config, registration) as store:
                if config.workspace_vault_root(workspace).resolve() != vault:
                    raise WorkspaceRegistryConflict("Unsure workspace vault changed.")
                transfers: dict[str, str] | None = {} if pcm and pcm.unsure_discussions(workspace, scope) else None
                try:
                    if op == "restore":
                        payload = await run_while_claimed(restore_line, vault, str(line), str(before), str(after), str(section), transfers=transfers)
                    else:
                        payload = await run_while_claimed(_change_unsure_decision, store, vault, op, target, transfers)
                finally:
                    # The worker is finished even on cancellation. Transfer its
                    # proven links on the event loop before releasing ownership.
                    if pcm and transfers:
                        pcm.transfer_unsure_discussions(workspace, scope, transfers)
        else:
            payload = await asyncio.to_thread(read_list, vault)
    except UnsureError as exc:
        return _unsure_error(str(exc), exc.status, exc.code)
    except WorkspaceRegistryConflict:
        return _unsure_error("the workspace registration is busy or changed; reload it", 409, "workspace_changed")
    except QueueLockError:
        return _unsure_error("the list is being written; try again", 503, "busy")
    except OSError as exc:
        logger.warning("unsure list: %s for %s failed: %s", request.method, workspace, type(exc).__name__)
        return _unsure_error("the list could not be read or written", 500, "io_error")
    revision = payload.pop("revision", "")
    payload["discussion_token"] = discussion_token(scope, revision)
    if pcm is not None:
        discussions = pcm.unsure_discussions(workspace, scope)
        linked = {
            item_id: chat_ids[0]
            for key, item_id in discussion_findings(payload["items"], revision).items()
            if len(chat_ids := discussions.get(key, [])) == 1
        }
        for item in payload["items"]:
            if item["id"] in linked:
                item["discussion_chat_id"] = linked[item["id"]]
    payload["workspace"] = workspace
    payload["path"] = _care_display_path(config, vault / CARE_UNSURE_PATH)
    return JSONResponse(payload)


async def memory_proposals(request: Request) -> JSONResponse:
    """GET all supported open proposal files in the selected workspace.

    `?workspace=<name>` answers :func:`ciao.skill_proposals.read_proposals` plus
    each item's `open_path` (the file as the file viewer opens it); `path=` or
    `legacy_key=` reads one proposal instead. The client names a workspace,
    never a vault root.
    """
    return await _proposal_list(request)


_PROPOSAL_UNDO: OrderedDict[str, tuple[tuple[str, str, str, str, str, str], str]] = OrderedDict()
_PROPOSAL_UNDO_LIMIT = 128


async def proposal_decision(request: Request) -> JSONResponse:
    """Conditionally reject or undo one proposal in the named workspace."""
    try:
        body = await request.json()
    except (ValueError, TypeError):
        return JSONResponse({"error": "Invalid request"}, status_code=400)
    if not isinstance(body, dict) or not all(isinstance(body.get(key), str) for key in ("workspace", "path", "kind", "revision", "op")):
        return JSONResponse({"error": "Invalid request"}, status_code=400)
    workspace = body["workspace"]
    config = request.app.state.config
    if not workspace or config.workspace(workspace) is None:
        return JSONResponse({"error": "workspace is required"}, status_code=400)
    manager = getattr(request.app.state, "schedule_manager", None)
    if manager is None:
        return JSONResponse({"error": "Workspace care status is unavailable"}, status_code=503)
    try:
        observed = manager.get_with_revision(system_schedule_id(CARE_SCHEDULE_BASE_ID, workspace))
    except (ScheduleStoreCorrupt, OSError):
        return JSONResponse({"error": "Workspace care status is unavailable"}, status_code=503)
    if observed is not None and observed[0].last_status == "running":
        return JSONResponse({"error": "Workspace care is running"}, status_code=423)
    previous = body.get("previous_status", "")
    identity = body.get("identity", "")
    if not isinstance(previous, str) or not isinstance(identity, str):
        return JSONResponse({"error": "Invalid request"}, status_code=400)
    restore_text = ""
    if body["op"] == "undo":
        receipt = body.get("receipt")
        record = _PROPOSAL_UNDO.get(receipt) if isinstance(receipt, str) else None
        expected = (workspace, body["path"], body["kind"], body["revision"], identity, previous)
        if record is None or record[0] != expected:
            return JSONResponse({"error": "The undo receipt is invalid or expired"}, status_code=409)
        restore_text = record[1]
        if not restore_text:
            return JSONResponse({"error": "The undo receipt is invalid or expired"}, status_code=409)
    try:
        vault = Path(config.workspace_vault_root(workspace)).resolve()
        result = await asyncio.to_thread(decide_proposal, vault, body["path"], body["kind"], body["revision"], body["op"], previous, identity, restore_text)
    except (ProposalConflict, OSError, UnicodeError, ValueError, RecursionError):
        return JSONResponse({"error": "The proposal changed or cannot be safely written"}, status_code=409)
    except QueueLockError:
        return JSONResponse({"error": "The proposal is busy"}, status_code=503)
    original = result.pop("_original")
    if body["op"] == "reject":
        result["receipt"] = secrets.token_urlsafe(32)
        key = (workspace, body["path"], body["kind"], result["revision"], result["identity"], result["previous_status"])
        _PROPOSAL_UNDO[result["receipt"]] = (key, original)
        while len(_PROPOSAL_UNDO) > _PROPOSAL_UNDO_LIMIT:
            _PROPOSAL_UNDO.popitem(last=False)
    elif body["op"] == "undo":
        _PROPOSAL_UNDO.pop(body["receipt"], None)
    return JSONResponse(result)


async def _proposal_list(request: Request) -> JSONResponse:
    config = request.app.state.config
    workspace = request.query_params.get("workspace", "").strip()
    if not workspace or config.workspace(workspace) is None:
        return JSONResponse({"error": "workspace is required"}, status_code=400)
    try:
        vault = Path(config.workspace_vault_root(workspace)).resolve()
    except (AttributeError, ValueError, OSError) as exc:
        logger.warning("skill proposals: vault for %s unavailable: %s", workspace, type(exc).__name__)
        return JSONResponse({"error": "the workspace's vault is not available"}, status_code=503)
    if "legacy_key" in request.query_params:
        item = await asyncio.to_thread(read_legacy_review, vault, workspace, request.query_params["legacy_key"])
        return JSONResponse({"workspace": workspace, "item": item})
    if "path" in request.query_params:
        item = await asyncio.to_thread(read_exact_proposal, vault, request.query_params["path"])
        if item is not None:
            item["open_path"] = _care_display_path(config, vault / item["path"])
        return JSONResponse({"workspace": workspace, "item": item})
    payload: dict[str, Any] = await asyncio.to_thread(read_proposals, vault)
    for item in payload["items"]:
        item["open_path"] = _care_display_path(config, vault / item["path"])
    payload["workspace"] = workspace
    return JSONResponse(payload)


def _finished_memory_passes(request: Request, workspace: str) -> list[dict[str, str]]:
    """The workspace's memory passes that finished, for the Changes feed.

    A pass is a chat in the workspace's Memory project whose helper says
    `memory_pass` and `done`; it finished at its last activity.
    """
    pcm = getattr(request.app.state, "project_chat_manager", None)
    if pcm is None:
        return []
    passes: list[dict[str, str]] = []
    for chat in pcm.list_chats():
        helper = chat.helper if isinstance(chat.helper, dict) else {}
        if helper.get("kind") != "memory_pass" or helper.get("state") != "done":
            continue
        project = pcm.get_project(chat.project_id)
        if project is None or project.workspace != workspace:
            continue
        passes.append({
            "chat_id": chat.chat_id,
            "source_chat_id": str(helper.get("source_chat_id") or ""),
            "source_title": str(helper.get("source_title") or ""),
            "finished_at": chat.last_activity_at or chat.created_at,
        })
    return passes


async def memory_changes(request: Request) -> JSONResponse:
    """GET what Ciaobot changed on its own in one workspace (read-only).

    `?workspace=<name>`. The feed is :func:`ciao.changes_feed.read_changes`:
    the undo log, the last care report's finished steps, skill-edit proposals
    and the memory passes that finished. Each entry with a vault path gets the
    file viewer's `open_path`. Undo is not a write here: the page opens a chat
    with the earlier text, and the person decides there.
    """
    config = request.app.state.config
    workspace = request.query_params.get("workspace", "").strip()
    owner = config.workspace(workspace)
    if owner is None:
        return JSONResponse({"error": "workspace is required"}, status_code=400)
    try:
        vault = Path(config.workspace_vault_root(workspace)).resolve()
    except (AttributeError, ValueError, OSError) as exc:
        logger.warning("memory changes: vault for %s unavailable: %s", workspace, type(exc).__name__)
        return JSONResponse({"error": "vault unavailable"}, status_code=409)
    passes = _finished_memory_passes(request, workspace)

    def read() -> dict[str, Any]:
        from ciao.learning_opportunities import learning_summary

        receipts = managed_note_receipts(config, owner)
        body = read_changes(vault, passes, managed=receipts)
        body["managed_notes_available"] = receipts is not None
        try:
            body["learning"] = learning_summary(config, workspace)
        except OSError as exc:
            logger.warning("memory changes: learning summary unavailable: %s", type(exc).__name__)
        return body

    body = await asyncio.to_thread(read)
    for group in body["groups"]:
        for entry in group["entries"]:
            path = entry.get("path") or ""
            entry["open_path"] = _care_display_path(config, vault / path) if path else ""
    body["workspace"] = workspace
    body["undo_log_path"] = _care_display_path(config, vault / UNDO_LOG_RELATIVE)
    return JSONResponse(body)


async def vault_delete_note(request: Request) -> JSONResponse:
    """Permanently delete one vault note from the Memory Map.

    ``path`` is the same id the graph, backlinks, and file viewer already use
    (the ``Entry.path`` string form, e.g. "memory-vault/work/People/Mo.md").
    Deliberately scoped to ``config.vault_root`` — unlike the workspace-file
    endpoints, this is a permanent, unrecoverable delete, so it does not
    inherit their "any file on disk" reach. Every other note that links to it
    (frontmatter ``related:``/``relatedTo:`` or a body markdown link) is
    rewritten first, so deleting a note never leaves a dangling link in the
    graph or in another note's text.
    """
    config = request.app.state.config
    raw = request.query_params.get("path", "").strip()
    if not raw:
        return JSONResponse({"error": "missing path"}, status_code=400)
    extension = Path(raw).suffix.lower()
    if extension not in {".md", ".markdown"}:
        return _unsupported_file_type("delete as a vault note", extension)

    # The id is a path rendered by the scan, which is `memory-vault/...` on a
    # shared vault and `<root>/memory-vault/...` per agent root. Matching a fixed
    # `memory-vault/` prefix rejected every id on a migrated install, so the
    # Memory Map could not delete anything, and a matching prefix joined to
    # `config.vault_root` would have resolved outside any real vault. Resolving
    # against the scan's own targets keeps the containment check meaningful:
    # exactly one vault can own the note, and it must be under that one.
    vault_root = None
    resolved = None
    vault_prefix = None
    for target, _name, prefix in config.vault_scan_targets():
        marker = f"{prefix.as_posix()}/"
        if not raw.startswith(marker):
            continue
        try:
            candidate_root = Path(target).expanduser().resolve()
            candidate = (candidate_root / Path(raw[len(marker):])).resolve()
            candidate.relative_to(candidate_root)
        except (OSError, ValueError):
            continue
        vault_root, resolved, vault_prefix = candidate_root, candidate, prefix
        break
    if resolved is None or vault_root is None:
        return JSONResponse({"error": "not a vault note"}, status_code=400)
    if not resolved.is_file():
        return JSONResponse({"error": "not found"}, status_code=404)

    # Probe the target directory before any backlink is rewritten: an
    # unwritable folder used to fail only at the final unlink, by which time
    # strip_references had already stripped live references out of other
    # notes. With the probe plus the staged cleanup, the residual window on
    # the unlink below is negligible; if it ever fires, the vault keeps both
    # the target and its valid references.
    try:
        with tempfile.NamedTemporaryFile(
            dir=resolved.parent, prefix=".ciao-delete-", suffix=".probe"
        ):
            pass
    except OSError as exc:
        return JSONResponse({"error": f"cannot delete: {exc}"}, status_code=500)

    # The prefix the id was rendered with, not the helper's default: without it
    # the cleanup scan compares `memory-vault/...` against a `<root>/...` id,
    # matches nothing, and leaves every backlink dangling.
    try:
        edited = await asyncio.to_thread(
            functools.partial(strip_references, vault_root, raw, path_prefix=vault_prefix)
        )
    except OSError as exc:
        # strip_references is all-or-nothing: a raise here means every staged
        # rewrite was rolled back and the vault is exactly as before.
        return JSONResponse({"error": f"backlink cleanup failed: {exc}"}, status_code=500)
    try:
        await asyncio.to_thread(resolved.unlink)
    except OSError as exc:
        return JSONResponse({"error": f"delete failed: {exc}"}, status_code=500)
    return JSONResponse({"ok": True, "edited_backlinks": edited})


def _scan_entity_types(
    vault: Path, workspace: str, registry: entity_types.EntityTypeRegistry
) -> tuple[list[Entry], dict[str, int]]:
    """One scan of *vault*: its entries, and its notes per ``type:`` value.

    A note counts under both the value it carries and the owner that value
    resolves to, because the two questions the callers ask are different. The
    owning side is what the index and the linter mean by a count, so
    ``type: doc`` counts for ``document``. The literal side is what a category's
    own notes say, and it is not redundant: a category the user has just added
    is in none of the static tables when its notes are typed with that
    category's own alias, so a count resolved through those tables alone would
    report every such new category as empty, and the delete guard below would
    drop a category whose notes still carried its ``type:``. The index, the
    linter and the staleness check all read the registry now (#626), but this
    scan runs its own literal-plus-canonical fold, so the literal side is what
    keeps a just-added category's notes counted here regardless.

    *registry* is the caller's already-loaded registry, not a second load, and
    it is the only thing that knows a custom category's own aliases: a note typed
    with one of those is the category's note, not drift under a spelling no row
    claims. The static table is consulted first, so a stock alias keeps
    resolving the way the index and the linter resolve it. The registry's alias
    view is enabled-only, which is right here too: a disabled category claims no
    ``type:``, so its aliases stay drift.

    A ``type:`` that is neither a category nor an alias of one is drift. It is
    counted under its own spelling, which no row claims, so it stays visible as
    an unlisted type instead of inflating a category that does not own it.
    """
    entries = scan_vault(vault, workspace=workspace)
    aliases = registry.aliases()
    counts: dict[str, int] = defaultdict(int)
    for entry in entries:
        raw = entry.type.strip()
        if raw:
            counts[raw] += 1
        owner = canonical_type(raw) or aliases.get(raw, "")
        if owner and owner != raw:
            counts[owner] += 1
    return entries, dict(counts)


def _write_entity_types_under_lock(
    vault: Path, entries: list[entity_types.EntityType]
) -> None:
    """Write the whole category list under the lock the accept also takes.

    ``write_vault_file`` is atomic but not locked, and the ``[category]`` accept
    reads the registry, appends to it and writes it as one transaction under
    this same lock — so a PATCH that wrote outside it could land between that
    read and that write, and the accepted category would be dropped with no
    error on either side. A PATCH is a full replacement rather than a diff, so
    serialization is all it needs: whichever of the two arrives second wins,
    which is the contract it already had.

    Raises :class:`QueueLockError` rather than writing unlocked, like every
    other managed writer of a file behind this lock.
    """
    from ciao.file_kernel import queue_lock

    with queue_lock(vault / entity_types.VAULT_FILENAME):
        entity_types.write_vault_file(vault, entries)


def _regenerate_vocabulary(
    vault: Path, workspace: str
) -> tuple[dict[str, int], entity_types.EntityTypeRegistry]:
    """Rewrite ``VOCABULARY.md`` with the Categories section; return the counts
    and the registry they were counted against.

    One worker thread for the scan and the write, and one load of the registry
    the save left on disk, shared by all three consumers of it — the counts, the
    Categories section and the body the caller answers — because a Categories
    section that disagreed with the type census beside it, or with the rows the
    response lists, would be worse than no section. The counts ride back out
    because the caller needs them for the response and the scan that produced
    them is already paid for.
    """
    registry = entity_types.load_entity_types(vault)
    entries, counts = _scan_entity_types(vault, workspace, registry)
    write_vocabulary_file(entries, vault / "VOCABULARY.md", registry=registry)
    return counts, registry


async def memory_entity_types(request: Request) -> JSONResponse:
    """GET the effective category list; PATCH the user's edits to it.

    One handler for both, as in ``settings_routines``, and both answer the same
    body: a PATCH returns the list it produced, so a client never has to re-GET
    a vault scan it can already have.

    The registry is per vault FILE, and ``<vault>`` is the agent vault root —
    the one that owns ``VOCABULARY.md`` and ``entity-types.yaml``, not a
    workspace's notes root. It is the same root that owns ``INDEX.md`` and ``VOCABULARY.md``, and the
    registry follows its file.

    A PATCH is the desired list of entries, not a diff: idempotent, and a
    client that sends the GET's own rows back unchanged writes nothing. Two
    rules in ``ciao.entity_types`` make the resubmission safe, both stated
    precisely because they hold for a stock id and not for a custom one: a row
    whose id is a stock id is a partial override of the shipped default (so a
    client that changes one field of a stock row resets nothing), and a stock
    row identical to the shipped default is not persisted at all (so an
    upgrade's change to a default still reaches the install). A custom id has
    no shipped default to fall back on, so a field it leaves out takes the
    built-in default instead — the contract is to send the whole list, which is
    exactly what the GET hands a client.
    """
    config = request.app.state.config
    workspace = request.query_params.get("workspace", "").strip()
    if not workspace or config.workspace(workspace) is None:
        return JSONResponse({"error": "workspace is required"}, status_code=400)
    try:
        vault = Path(config.agent_vault_root(workspace))
    except (AttributeError, ValueError, OSError) as exc:
        return JSONResponse({"error": f"vault unavailable: {exc}"}, status_code=409)

    if request.method == "GET":
        # One registry for the scan and the body: the counts have to resolve a
        # custom category's own aliases, and that registry is the same one the
        # rows are rendered from, so the two cannot describe different lists.
        registry = entity_types.load_entity_types(vault)
        _entries, counts = await asyncio.to_thread(
            functools.partial(_scan_entity_types, vault, workspace, registry)
        )
        return JSONResponse(_entity_types_body(vault, workspace, counts, registry))

    try:
        body = await request.json()
    except (ValueError, TypeError):
        return JSONResponse({"error": "invalid JSON"}, status_code=400)
    if not isinstance(body, dict) or not isinstance(body.get("types"), list):
        return JSONResponse({"error": "expected an object with a types list"}, status_code=400)
    try:
        entries = entity_types.parse_payload(body["types"])
        entity_types.validate_entries(entries)
    except entity_types.EntityTypeFileError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)

    # A custom category the list omits is deleted from the file, and the notes
    # that carry its `type:` would be left pointing at nothing. So the delete is
    # refused while those notes exist, with the count that blocks it: the fix
    # is to retype them, not to lose the category. A stock id is never deleted
    # — omitting one leaves it at its default, and `enabled: false` is how a
    # user turns one off.
    registry = entity_types.load_entity_types(vault)
    submitted = {entry.id for entry in entries}
    orphaned = [
        entry
        for entry in registry.entries()
        if not entry.builtin and entry.id not in submitted
    ]
    if orphaned:
        _entries, counts = await asyncio.to_thread(
            functools.partial(_scan_entity_types, vault, workspace, registry)
        )
        blocking = [
            f"{entry.id} ({counts[entry.id]} note{'' if counts[entry.id] == 1 else 's'})"
            for entry in orphaned
            if counts.get(entry.id, 0)
        ]
        if blocking:
            return JSONResponse(
                {
                    "error": "refusing to delete a category its notes still use: "
                    + ", ".join(blocking)
                    + " — retype those notes first, or keep the category"
                },
                status_code=400,
            )

    try:
        await asyncio.to_thread(
            functools.partial(_write_entity_types_under_lock, vault, entries)
        )
    except QueueLockError as exc:
        return JSONResponse(
            {"error": f"the categories file is busy; nothing was written: {exc}"},
            status_code=503,
        )
    except OSError as exc:
        return JSONResponse(
            {"error": f"could not write the categories file: {exc}"}, status_code=500
        )
    try:
        counts, fresh = await asyncio.to_thread(
            functools.partial(_regenerate_vocabulary, vault, workspace)
        )
    except OSError as exc:
        return JSONResponse(
            {
                "error": "categories saved, but VOCABULARY.md could not be "
                f"regenerated: {exc}"
            },
            status_code=500,
        )
    # The write cleared the registry cache, so this body is read back off the
    # file that was just written: the list a client gets is the one the next GET
    # will serve, not the submission echoed at it.
    return JSONResponse(_entity_types_body(vault, workspace, counts, fresh))


def _entity_types_body(
    vault: Path,
    workspace: str,
    counts: dict[str, int],
    registry: entity_types.EntityTypeRegistry,
) -> dict[str, Any]:
    """The response both methods answer: the vault, and its effective list.

    The registry is the caller's, loaded once by the method that already had to
    read it, so the counts in the body and the rows beside them are the same
    configuration rather than two reads that could straddle a write.
    """
    return {
        "workspace": workspace,
        "vault": str(vault),
        "types": entity_types.effective_payload(registry, counts),
    }


# Binary downloads (PDFs, ZIPs, office docs) live under their own endpoint so
# the text and image viewers stay strictly typed. Same (unrestricted) path
# contract as ``workspace_file``/``workspace_image``: any allowlisted-extension
# file on disk is served, relative paths anchoring to the workspace. The browser
# decides whether to render inline or save based on the inferred MIME type.
# Saved-page archives are forced to download so their
# packaged HTML cannot execute under the PWA origin. Other documents outside
# the inline allowlist are served as downloads as well.
_WORKSPACE_VIDEO_EXTS = frozenset({".mp4"})
_WORKSPACE_PINNABLE_EXTS = _WORKSPACE_FILE_EXTS | _WORKSPACE_IMAGE_EXTS | _WORKSPACE_VIDEO_EXTS
_WORKSPACE_INLINE_BINARY_EXTS = (
    frozenset({".pdf", ".zip", ".docx", ".xlsx", ".pptx"}) | _WORKSPACE_VIDEO_EXTS
)
_WORKSPACE_BINARY_EXTS = (
    _WORKSPACE_INLINE_BINARY_EXTS | {".mht", ".mhtml"} | (chat_service.PROJECT_DOCUMENT_EXTENSIONS - {".csv"})
)
_WORKSPACE_BINARY_MAX_BYTES = 50 * 1024 * 1024  # 50 MB


def _find_soffice() -> str | None:
    import shutil
    for cmd in ("soffice", "libreoffice", "/Applications/LibreOffice.app/Contents/MacOS/soffice"):
        if shutil.which(cmd) or Path(cmd).exists():
            return cmd
    return None


async def libreoffice_status_endpoint(request: Request) -> JSONResponse:
    """Whether LibreOffice (soffice) is available to render .pptx previews."""
    return JSONResponse({"available": _find_soffice() is not None})


async def workspace_binary(request: Request) -> Response:
    """Preview an allowlisted binary, or download an allowlisted original."""
    config = request.app.state.config
    raw = request.query_params.get("path", "").strip()
    roots = _allowed_roots(config)
    download = request.query_params.get("download") == "1"
    result = _resolve_workspace_path(roots, raw, allow_fuzzy=not download)
    if isinstance(result, Response):
        return result
    resolved = result

    source_ext = resolved.suffix.lower()
    extensions = _WORKSPACE_BINARY_EXTS
    if download:
        extensions = extensions | _WORKSPACE_FILE_EXTS | _WORKSPACE_IMAGE_EXTS
    if source_ext not in extensions:
        return _unsupported_file_type("download this file" if download else "preview as a binary file", source_ext)
    html_download = download and source_ext in _HTML_FILE_EXTS
    if not html_download and resolved.stat().st_size > _WORKSPACE_BINARY_MAX_BYTES:
        return JSONResponse({"error": "file too large"}, status_code=413)

    if download:
        return FileResponse(
            resolved,
            media_type="application/octet-stream",
            filename=resolved.name,
            headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
        )

    is_raw = request.query_params.get("raw") == "1"
    filename = resolved.name
    media_type: str | None = None

    if resolved.suffix.lower() == ".pptx" and not is_raw:
        soffice = _find_soffice()
        if not soffice:
            return JSONResponse(
                {
                    "error": (
                        "LibreOffice is required to preview PowerPoint files in the PWA. "
                        "Please install it (e.g. `brew install --cask libreoffice` on macOS "
                        "or `apt install libreoffice` on Linux) and try again."
                    )
                },
                status_code=500,
            )

        import hashlib
        import shutil
        import tempfile

        cache_dir = Path(config.state_path).parent / "pptx_cache"
        cache_dir.mkdir(parents=True, exist_ok=True)

        path_hash = hashlib.sha256(str(resolved.resolve()).encode("utf-8")).hexdigest()
        pdf_path = cache_dir / f"{path_hash}.pdf"

        if not pdf_path.exists() or resolved.stat().st_mtime > pdf_path.stat().st_mtime:
            with tempfile.TemporaryDirectory() as tmp_dir:
                conversion = await asyncio.to_thread(
                    subprocess.run,
                    [
                        soffice,
                        "--headless",
                        "--convert-to",
                        "pdf",
                        "--outdir",
                        tmp_dir,
                        str(resolved),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=60,
                    env=child_env(),
                )
                if conversion.returncode != 0:
                    return JSONResponse(
                        {"error": f"LibreOffice conversion failed: {conversion.stderr or conversion.stdout}"},
                        status_code=500,
                    )
                generated = Path(tmp_dir) / (resolved.stem + ".pdf")
                if not generated.exists():
                    return JSONResponse(
                        {"error": "LibreOffice did not produce a PDF output."},
                        status_code=500,
                    )
                shutil.move(str(generated), str(pdf_path))

        orig_stem = resolved.stem
        resolved = pdf_path
        media_type = "application/pdf"
        filename = f"{orig_stem}.pdf"
    else:
        media_type = guess_media_type(resolved.name)
        if media_type is None:
            _FALLBACK_MIMES = {
                ".pdf": "application/pdf",
                ".mp4": "video/mp4",
                ".zip": "application/zip",
                ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            }
            media_type = _FALLBACK_MIMES.get(resolved.suffix.lower(), "application/octet-stream")

    # Custom frame headers let supported previews embed inside the PWA.
    disposition = "inline" if source_ext in _WORKSPACE_INLINE_BINARY_EXTS else "attachment"
    headers = {
        "X-Frame-Options": "SAMEORIGIN",
        "Content-Security-Policy": _EMBEDDED_PREVIEW_CSP,
    }
    return FileResponse(
        resolved,
        media_type=media_type,
        filename=filename,
        content_disposition_type=disposition,
        headers=headers,
    )


async def workspace_image(request: Request) -> Response:
    """Serve a read-only image from disk.

    Same (unrestricted) path contract as ``workspace_file``: any file on disk
    is served, relative paths anchoring to ``config.workspace_root``. Extension
    must be in ``_WORKSPACE_IMAGE_EXTS``; the correct media type is inferred
    from the extension so browsers render it in ``<img>`` tags.

    Used by the markdown viewer to resolve relative image references (e.g.
    ``![alt](images/foo.png)`` inside a vault doc) against the doc's folder.

    With ``chat_id`` a relative path anchors to that chat's agent and vault
    roots (``_resolve_in_chat``) instead of ``workspace_root``, exactly, with
    no fuzzy walk: a chat message's embedded image
    (``![shot](memory-vault/x.png)``) is served this way, and a message full of
    made-up image paths must not trigger directory walks. This anchors; it
    does not confine: absolute and ``..`` paths follow the same no-sandbox
    policy as without ``chat_id``.
    """
    chat_id = request.query_params.get("chat_id", "").strip()
    result: Path | Response
    if chat_id:
        result = await _resolve_in_chat(request, chat_id, fuzzy=False)
    else:
        roots = _allowed_roots(request.app.state.config)
        raw = request.query_params.get("path", "").strip()
        result = _resolve_workspace_path(roots, raw, allow_fuzzy=True)
    if isinstance(result, Response):
        return result
    resolved = result

    extension = resolved.suffix.lower()
    if extension not in _WORKSPACE_IMAGE_EXTS:
        return _unsupported_file_type("display as an image", extension)
    if resolved.stat().st_size > _WORKSPACE_IMAGE_MAX_BYTES:
        return JSONResponse({"error": "file too large"}, status_code=413)

    media_type = guess_media_type(resolved.name)
    if media_type is None:
        # Fallback: SVGs and a few uncommon types occasionally miss the
        # mimetypes DB depending on platform. Map from the extension.
        _FALLBACK_MIMES = {
            ".svg": "image/svg+xml",
            ".avif": "image/avif",
            ".webp": "image/webp",
        }
        media_type = _FALLBACK_MIMES.get(resolved.suffix.lower(), "application/octet-stream")
    return FileResponse(resolved, media_type=media_type)


def _open_path_with_default_app(path: Path) -> None:
    """Open *path* with the OS default application on the machine running Ciao."""
    if sys.platform == "darwin":
        subprocess.run(["open", str(path)], check=True, timeout=30)
        return
    opener = shutil.which("xdg-open")
    if not opener:
        raise OSError("xdg-open is not available on this platform")
    subprocess.run([opener, str(path)], check=True, timeout=30)


async def workspace_open(request: Request) -> Response:
    """Open a path with the OS default application on the machine running Ciao.

    Body: ``{"path": str}``. Uses the same path resolver as the workspace
    viewers (relative paths anchor to workspace_root; fuzzy basename lookup
    is allowed for files). Directories are opened too — that is the file
    manager — because an agent that points at a folder is pointing at a
    thing the user wants to see. The open happens on the engine's machine,
    so a remote caller (a phone, another Mac over Tailscale) would pop the
    file up on a screen nobody is looking at: refused, and the PWA hides
    the action there.
    """
    if not is_loopback_client(request):
        return JSONResponse(
            {"error": "Opening files is only available on the computer running Ciaobot."},
            status_code=403,
        )
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse({"error": "bad json"}, status_code=400)
    raw = str(body.get("path", "")).strip()
    if not raw:
        return JSONResponse({"error": "missing path"}, status_code=400)

    config = request.app.state.config
    roots = _allowed_roots(config)
    result = _resolve_workspace_path(roots, raw, allow_fuzzy=True, allow_dir=True)
    if isinstance(result, Response):
        return result
    resolved = result

    try:
        await asyncio.to_thread(_open_path_with_default_app, resolved)
    except FileNotFoundError:
        return JSONResponse({"error": "not found"}, status_code=404)
    except subprocess.CalledProcessError as exc:
        return JSONResponse(
            {"error": f"failed to open file (exit {exc.returncode})"},
            status_code=500,
        )
    except OSError as exc:
        return JSONResponse({"error": str(exc)}, status_code=500)

    return JSONResponse({"ok": True, "path": str(resolved)})


async def workspace_file_write(request: Request) -> Response:
    """Write user-edited content back to a workspace file from the in-PWA
    editor (FileViewerModal edit mode).

    Body: ``{"path": str, "content": str, "expected_content": str}``.
    ``expected_content`` (optional) makes the save conditional: the file must
    exist and hold exactly that text, else 409 ``file_changed`` and nothing is
    written. A proposal's Reject and its Undo send the text they read, so an
    edit made in between is never overwritten.
    """
    config = request.app.state.config
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse({"error": "bad json"}, status_code=400)
    raw_path = str(body.get("path", "")).strip()
    content = body.get("content", "")
    expected = body.get("expected_content")
    if not raw_path or not isinstance(content, str):
        return JSONResponse({"error": "missing path or content"}, status_code=400)
    if expected is not None and not isinstance(expected, str):
        return JSONResponse({"error": "expected_content must be text"}, status_code=400)
    if len(content.encode("utf-8")) > _WORKSPACE_FILE_MAX_BYTES:
        return JSONResponse({"error": "content too large"}, status_code=413)

    roots = _allowed_roots(config)
    result = _resolve_workspace_path(roots, raw_path, allow_fuzzy=False)
    if isinstance(result, Response):
        # Resolver returns 404 for missing files. For an edit-and-save flow
        # we allow creating new files anywhere; relative paths still anchor
        # to the primary workspace root.
        try:
            candidate = Path(raw_path).expanduser()
            resolved = candidate.resolve() if candidate.is_absolute() else (roots[0] / candidate).resolve()
        except (OSError, ValueError):
            return JSONResponse({"error": "bad path"}, status_code=400)
    else:
        resolved = result
    extension = resolved.suffix.lower()
    if extension not in _WORKSPACE_FILE_EXTS:
        return _unsupported_file_type("save as text", extension)

    if expected is not None:
        try:
            current = resolved.read_bytes().decode("utf-8")
        except (OSError, UnicodeDecodeError):
            current = None
        if current != expected:
            return JSONResponse(
                {"error": "the file changed since it was read; nothing was written", "code": "file_changed"},
                status_code=409,
            )

    try:
        resolved.parent.mkdir(parents=True, exist_ok=True)
        resolved.write_text(content, encoding="utf-8", newline="")
    except OSError as exc:
        return JSONResponse({"error": f"write failed: {exc}"}, status_code=500)
    return JSONResponse({"ok": True})


# ── Schedules ───────────────────────────────────────────────────────────

def _loop_error_superseded(entry: ScheduleEntry, chat: ChatInfo) -> bool:
    """A later successful turn retires the warning, never the failed dispatch."""
    if (entry.frequency != "interval" or entry.last_status != "error" or chat.archived
            or entry.owner_chat_id != chat.chat_id or entry.last_run_chat_id != chat.chat_id):
        return False
    dispatched = _parse_iso(entry.last_dispatched_at or "")
    if dispatched is None:
        return False
    success = chat.successful_turn()
    sent = _parse_iso(success.get("sent_at") or "")
    loop_dispatch = success.get("loop_dispatch_id")
    return bool(sent and sent > dispatched and (
        not loop_dispatch or (entry.last_dispatch_id and loop_dispatch != entry.last_dispatch_id)
    ))


def _enrich_schedule(
    entry: ScheduleEntry, pcm=None, *, now: datetime | None = None
) -> dict:
    """Serialize a ScheduleEntry and attach computed fields (context_label, next_run)."""
    entry_dict = asdict(entry)
    # Engine-internal streak: no PWA surface reads it, so it stays off the payload.
    entry_dict.pop("fail_streak", None)
    if pcm is not None and hasattr(pcm, "schedule_effective_routing"):
        provider, model, workspace = pcm.schedule_effective_routing(entry)
        entry_dict["effective_provider"] = provider
        entry_dict["effective_model"] = model
        entry_dict["workspace"] = workspace
    else:
        entry_dict["effective_provider"] = entry.provider
        entry_dict["effective_model"] = entry.model
    web_project_id = entry_dict.get("web_project_id")
    web_chat_id = entry_dict.get("web_chat_id")
    # Whether the target still resolves. Stated explicitly because the PWA
    # cannot infer it from context_label: that field is always set, so a
    # truthy label suppressed the "unavailable" indicator and a stale target
    # rendered as an ordinary one (previously as a bare `proj-...` id).
    entry_dict["context_available"] = True
    if entry.artifact_id and pcm:
        try:
            artifact, _ = pcm.resolve_schedule_artifact(entry.workspace, entry.artifact_id)
        except ValueError:
            entry_dict["context_available"] = False
            entry_dict["context_label"] = "Artifact unavailable"
        else:
            entry_dict["context_label"] = artifact["title"]
    elif web_project_id and pcm:
        project = pcm.get_project(web_project_id)
        if project:
            entry_dict["context_label"] = f"{project.name} (new chat per run)"
        else:
            # A stale id is not a label. Show the remembered name, which is
            # also what the dispatcher re-homes by.
            remembered = (entry_dict.get("web_project_name") or "").strip()
            entry_dict["context_label"] = (
                f"{remembered} (new chat per run)" if remembered else "Project not found"
            )
            entry_dict["context_available"] = bool(
                remembered and pcm.find_project(remembered, entry_dict.get("workspace") or "")
            )
    elif web_chat_id and pcm:
        chat = pcm.get_chat(web_chat_id)
        entry_dict["context_label"] = chat.title if chat else web_chat_id
        # A chat-bound entry whose chat was archived or deleted is still
        # dispatchable on any cadence while its project resolves — the run
        # continues in a replacement chat (fork or fresh, prepare_schedule_chat
        # re-homes every cadence now) — so do not mark it unavailable and send
        # the user to re-pick a target they do not need to change.
        if getattr(entry, "owner_chat_id", ""):
            # A chat-owned loop is never re-homed: it is available only while its
            # own chat is live.
            entry_dict["context_available"] = chat is not None and not chat.archived
            if chat is not None and _loop_error_superseded(entry, chat):
                entry_dict["loop_error_superseded"] = True
        else:
            entry_dict["context_available"] = chat is not None or (
                pcm.resolve_automation_project(entry) is not None
            )
    else:
        entry_dict["context_label"] = ""
    next_run = compute_next_run(entry)
    entry_dict["next_run"] = next_run.isoformat() if next_run is not None else None
    # "Missed" detection: a schedule whose last expected fire has passed but
    # which never recorded a trigger for that day, or whose run for that day
    # ended in failure instead of finishing. The 5-minute grace avoids
    # flagging a schedule during the brief window between its fire time and the
    # next poll tick (or the startup catch-up pass).
    last_expected = compute_last_expected_run(entry, now=now)
    entry_dict["last_expected_run"] = (
        last_expected.isoformat() if last_expected is not None else None
    )
    # Interval entries never report a missed run: compute_last_expected_run
    # returns None for them, so this stays False by construction.
    missed = False
    missed_reason = None
    if last_expected is not None:
        expected_day = last_expected.date().isoformat()
        # A schedule is "missed" only if the cron path skipped this slot. A
        # manual "Run now" stamps ``last_dispatched_at`` but not
        # ``last_triggered_on``, so we also check the dispatch stamp: any
        # dispatch at or after the expected fire means the schedule was
        # attended to (even a late manual run the next morning), regardless of
        # whether the auto tick stamped the daily-idempotency key.
        dispatched_since_expected = was_dispatched_since(entry, last_expected)
        # ...unless the run that dispatch started never finished. Both stamps
        # are written at dispatch, before the outcome is known, so a turn that
        # died mid-flight (server restart, provider subprocess killed) marked
        # the slot as served and the work vanished with only a `last_status`
        # on the detail page to show for it (issue #486). A failed run leaves
        # its slot unsatisfied, so it belongs in the Missed list where "Run
        # all" can recover it. A run that completed — or one still waiting on
        # the user or the provider ("skipped") — never lands here.
        failed_since_expected = run_failed_since(entry, last_expected)
        not_triggered = failed_since_expected or (
            (not entry.last_triggered_on or expected_day > entry.last_triggered_on)
            and not dispatched_since_expected
        )
        overdue = ((now or datetime.now(UTC)) - last_expected) > timedelta(minutes=5)
        missed = not_triggered and overdue
        if missed:
            # Say which: a slot whose run started and failed is not one that
            # never ran, and the row, the Missed banner and Home must not tell
            # the operator it "did not run" when its chat shows it did.
            missed_reason = "failed" if failed_since_expected else "not_run"
    entry_dict["missed"] = missed
    entry_dict["missed_reason"] = missed_reason
    entry_dict["last_dispatched_at"] = entry.last_dispatched_at or None
    return entry_dict


_SCHEDULE_CONFLICT = {
    "error": "schedule changed since you read it; reload and retry",
    "code": "schedule_conflict",
}
#: A schedule stores no permission mode. Refused rather than ignored, so a
#: caller never believes it chose one.
_SCHEDULE_MODE_REMOVED = {
    "error": "mode is no longer supported; a schedule's runs use the workspace's new-chat default mode",
}


async def list_schedules(request: Request) -> JSONResponse:
    sm = request.app.state.schedule_manager
    pcm = request.app.state.project_chat_manager
    return JSONResponse(
        [{**_enrich_schedule(s, pcm), "revision": revision} for s, revision in sm.snapshot()]
    )


def _schedule_target_refusal(
    pcm, project_id: str | None, chat_id: str | None
) -> str:
    """Why a schedule cannot run in this target, or '' when it can.

    The Memory project is app-owned: it holds the engine's own memory passes,
    and a routine run there would put an ordinary chat in a project where
    every chat is silenced. A memory pass is not a target either — its turn is
    the app's own, and a run posted into it never reaches the owner.
    """
    if project_id:
        if is_memory_pass_project(pcm.get_project(project_id)):
            return "the Memory project holds the engine's own memory passes"
    if chat_id:
        chat = pcm.get_chat(chat_id)
        if chat is not None and is_memory_pass_chat(
            chat, pcm.get_project(chat.project_id)
        ):
            return "a memory pass is not a target for a schedule"
    return ""


def _schedule_create_values(body, pcm):
    """Validate the ordinary browser create body and prepare store arguments."""
    if "mode" in body:
        return JSONResponse(_SCHEDULE_MODE_REMOVED, status_code=400)
    web_chat_id = body.get("web_chat_id")
    web_project_id = body.get("web_project_id")
    artifact_id = body.get("artifact_id", "")
    if not isinstance(artifact_id, str):
        return JSONResponse({"error": "artifact_id must be a string"}, status_code=400)
    if artifact_id and (web_chat_id or web_project_id or body.get("chat_id") or body.get("thread_id")):
        return JSONResponse({"error": "choose one schedule target"}, status_code=400)

    refusal = _schedule_target_refusal(pcm, web_project_id, web_chat_id)
    if refusal:
        return JSONResponse({"error": refusal}, status_code=400)

    # Persist only explicit overrides. Empty model/provider values mean
    # "inherit the selected workspace" and are resolved afresh at dispatch
    # time, so changing a workspace default also changes future runs.
    model = (body.get("model") or "").strip()

    frequency = body.get("frequency", "weekly")
    if frequency not in FREQUENCIES:
        return JSONResponse(
            {"error": f"unknown frequency '{frequency}'"}, status_code=400
        )
    # Interval cadence is measured from the last dispatch, so it needs no time
    # of day — but it does need a cadence and a target, since an entry with
    # neither would tick forever against nothing.
    interval_minutes = 0
    if frequency == INTERVAL_FREQUENCY:
        try:
            interval_minutes = normalize_interval_minutes(
                body.get("interval_minutes", DEFAULT_INTERVAL_MINUTES)
            )
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
        if not web_chat_id and not web_project_id and not artifact_id:
            return JSONResponse(
                {"error": "interval schedules require web_chat_id or web_project_id or artifact_id"},
                status_code=400,
            )
        if web_chat_id and pcm.get_chat(web_chat_id) is None:
            return JSONResponse(
                {"error": "web_chat_id must point to an existing chat"},
                status_code=400,
            )
    run_at_date = body.get("run_at_date")
    # Reject one-off schedules pointed at a past datetime — they would
    # never auto-fire, and silently keeping them around is worse than 400.
    if frequency == "once":
        error = _one_off_timing_error(run_at_date, body.get("time"), body.get("timezone", DEFAULT_TIMEZONE))
        if error:
            return JSONResponse({"error": error}, status_code=400)

    # Manual and interval schedules don't need a time of day. For every other
    # cadence the entry is unusable without one: compute_next_run returns None,
    # tick() never matches, and the row sits there reading as enabled while
    # silently never firing. PATCH has always rejected this — and, because it
    # re-validates the whole entry, an entry created this way could not even be
    # paused afterwards. Same gate, same message, on the create door.
    time_error = wall_clock_time_value_error(frequency, str(body.get("time") or ""))
    if time_error:
        return JSONResponse({"error": time_error}, status_code=400)
    provider = (body.get("provider") or "").strip()
    if provider and provider not in supported_providers():
        return JSONResponse({"error": f"unknown provider '{provider}'"}, status_code=400)
    try:
        archive_policy = normalize_archive_policy(body.get("archive_policy"))
        command = normalize_schedule_command(body.get("command"))
        days_of_week = normalize_days_of_week(body.get("days_of_week"))
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    # Stamp the workspace from the target project so the schedule still routes
    # correctly after a fresh init regenerates project IDs (web_project_id goes
    # stale; workspace survives). Explicit body override wins.
    known_workspaces = _known_workspace_names(pcm)
    workspace = registered_workspace_name(body.get("workspace"), known_workspaces)
    if artifact_id:
        try:
            pcm.resolve_schedule_artifact(workspace, artifact_id)
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
    target_project = pcm.get_project(web_project_id) if web_project_id else None
    if workspace not in known_workspaces and web_project_id:
        workspace = target_project.workspace if target_project else ""
    if workspace not in known_workspaces and web_chat_id:
        # A chat-bound entry has no project id to stamp from, but it still
        # needs a workspace: `resolve_automation_project` is what lets an
        # interval run continue in a replacement chat once the target chat is
        # archived or deleted, and with neither field set it returns None and
        # the entry is disabled instead of re-homed. Derive it from the chat's
        # own project, which the retired loop routes always did.
        target_chat = pcm.get_chat(web_chat_id)
        chat_project = (
            pcm.get_project(target_chat.project_id)
            if target_chat is not None and target_chat.project_id
            else None
        )
        workspace = getattr(chat_project, "workspace", "") or ""
    return dict(
            daily_time_utc=body.get("time") or "",
            prompt=body["prompt"],
            model=model,
            provider=provider,
            chat_id=body.get("chat_id", 0),
            timezone_name=body.get("timezone", DEFAULT_TIMEZONE),
            days_of_week=days_of_week,
            thread_id=body.get("thread_id"),
            frequency=frequency,
            interval_minutes=interval_minutes,
            day_of_month=body.get("day_of_month"),
            run_at_date=run_at_date,
            web_chat_id=web_chat_id,
            web_project_id=web_project_id,
            artifact_id=artifact_id,
            web_project_name=target_project.name if target_project else "",
            archive_policy=archive_policy,
            workspace=workspace if workspace in known_workspaces else "",
            title=str(body.get("title", "")).strip(),
            description=str(body.get("description", "")).strip(),
            command=command,
        )


# The web form's untitled schedule gets a model title, or keeps its prompt's first line.
_SCHEDULE_TITLE_TIMEOUT_S = 15.0
_SCHEDULE_TITLE_TASKS: set[asyncio.Task[None]] = set()


async def _title_schedule(app: Any, schedule_id: str, prompt: str, fallback: str, revision: str) -> None:
    """Replace a web-form schedule's first-line title with the chat titler's, if still unchanged.

    The fallback is saved first, so a slow or failed model call leaves a usable name. A late
    answer is written only while the row still has the revision it was created with: any edit
    made meanwhile (title, prompt or anything else editable) keeps the person's version. The
    write itself bumps the revision.
    """
    sm = app.state.schedule_manager
    pcm = app.state.project_chat_manager
    config = app.state.config
    try:
        current = sm.get_with_revision(schedule_id)
        if current is None or current[1] != revision:
            return
        provider, model, workspace = pcm.schedule_effective_routing(current[0])
        title = await pcm.llm_title(
            prompt,
            provider=provider,
            workspace=workspace or None,
            source_model=model,
            cwd=config.agent_root(workspace or config.primary_workspace()),
            timeout_s=_SCHEDULE_TITLE_TIMEOUT_S,
            label=f"schedule {schedule_id}",
        )
        current = sm.get_with_revision(schedule_id)
        if not title or title == fallback or current is None or current[1] != revision:
            return
        entry = current[0]
        sm.replace(dataclasses.replace(entry, title=title), base=entry, expected_revision=revision)
    except (ScheduleConflict, ScheduleNotFound, ScheduleStoreCorrupt):
        return
    except Exception:  # noqa: BLE001 - the saved fallback title stands
        logger.info("Schedule auto-title failed for %s", schedule_id, exc_info=True)
        return
    publish_automations_changed(pcm)


async def _cancel_schedule_titles() -> None:
    """Engine shutdown: drop pending auto-title calls; the saved fallback titles stand."""
    tasks = list(_SCHEDULE_TITLE_TASKS)
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


async def create_schedule(request: Request) -> JSONResponse:
    sm = request.app.state.schedule_manager
    pcm = request.app.state.project_chat_manager
    body = await request.json()
    values = _schedule_create_values(body, pcm)
    if isinstance(values, JSONResponse):
        return values
    # Only the web form asks (`auto_title`); an agent or script names its own schedule.
    auto_title = body.get("auto_title") is True and not values["title"]
    if auto_title:
        values["title"] = chat_service._fallback_title(values["prompt"]) or ""
    try:
        entry = sm.create(**values)
    except ScheduleStoreCorrupt:
        return JSONResponse(
            {"error": "schedule store is unreadable; nothing was changed"}, status_code=503
        )
    # Records where a chat-bound entry re-homes once its chat is deleted; must
    # be captured while that chat still exists. See stamp_fallback_project.
    if stamp_fallback_project(entry, pcm):
        sm.replace(entry)
    publish_automations_changed(pcm)
    current = sm.get_with_revision(entry.schedule_id)
    created, revision = current if current is not None else (entry, None)
    if auto_title and values["title"] and revision:
        task = asyncio.create_task(
            _title_schedule(request.app, entry.schedule_id, values["prompt"], values["title"], revision)
        )
        _SCHEDULE_TITLE_TASKS.add(task)
        task.add_done_callback(_SCHEDULE_TITLE_TASKS.discard)
        # The engine's shutdown hooks (`app.state.shutdown_callbacks`) cancel what is still pending.
        callbacks = getattr(request.app.state, "shutdown_callbacks", None)
        if isinstance(callbacks, list) and _cancel_schedule_titles not in callbacks:
            callbacks.append(_cancel_schedule_titles)
    return JSONResponse(
        {**_enrich_schedule(created, pcm), "revision": revision}, status_code=201
    )


def _draft_source_live(record, pcm) -> bool:
    source_project_id = record.get("source_project_id")
    if not isinstance(source_project_id, str) or not source_project_id:
        return False
    chat = pcm.get_chat(record.get("source_chat_id", ""))
    if chat is None or getattr(chat, "archived", False) or getattr(chat, "project_id", None) != source_project_id:
        return False
    project = pcm.get_project(source_project_id)
    return (
        project is not None
        and not getattr(project, "archived", False)
        and getattr(project, "workspace", None) == record.get("workspace")
        and record.get("workspace") in _known_workspace_names(pcm)
    )


def _draft_response(data: object, status_code: int = 200) -> JSONResponse:
    return JSONResponse(data, status_code=status_code, headers={"Cache-Control": "no-store"})


async def get_schedule_draft(request: Request) -> JSONResponse:
    schedules = request.app.state.schedule_manager
    store = schedules._store
    pcm = request.app.state.project_chat_manager
    try:
        record = store.get_draft(request.path_params["draft_id"])
        if record["state"] == "draft":
            if not _draft_source_live(record, pcm):
                raise ScheduleDraftUnavailable()
            if "edit_target" in record:
                target = record["edit_target"]
                current = schedules.get_with_revision(target["schedule_id"])
                if current is None:
                    raise ScheduleDraftUnavailable()
                entry, revision = current
                if entry.scope != "user" or entry.owner_chat_id or entry.workspace != record["workspace"]:
                    raise ScheduleDraftUnavailable()
                if target["revision"] != revision:
                    return _draft_response({"error": "The saved schedule changed. Ask for a new proposal."}, 409)
                return _draft_response({
                    "state": "prompt_edit", "draft_id": record["draft_id"], "workspace": record["workspace"],
                    "schedule_id": entry.schedule_id, "title": entry.title, "revision": revision,
                    "current_prompt": entry.prompt, "prompt": record["fields"]["prompt"],
                })
            return _draft_response({key: record[key] for key in ("state", "draft_id", "workspace", "fields")})
        return _draft_response({"state": "created", "draft_id": record["draft_id"],
                                "href": f"/schedules/{record['schedule_id']}"})
    except ScheduleDraftUnavailable:
        return _draft_response({"error": "not found"}, 404)
    except ScheduleStoreCorrupt:
        return _draft_response({"error": "schedule store is unreadable"}, 503)


class _DraftCreateRefused(Exception):
    def __init__(self, response: JSONResponse) -> None:
        self.response = response


async def create_schedule_draft(request: Request) -> JSONResponse:
    sm = request.app.state.schedule_manager
    pcm = request.app.state.project_chat_manager
    body = await request.json()

    def prepare(record):
        if not _draft_source_live(record, pcm):
            raise ScheduleDraftUnavailable()
        if not isinstance(body, dict):
            raise _DraftCreateRefused(_draft_response({"error": "invalid schedule"}, 400))
        frequency = body.get("frequency")
        if frequency not in FREQUENCIES or not isinstance(body.get("prompt"), str) or not body["prompt"].strip():
            raise _DraftCreateRefused(_draft_response({"error": "frequency and prompt are required"}, 400))
        if (frequency == "weekly" and not body.get("days_of_week")
                or frequency == "monthly" and not body.get("day_of_month")
                or frequency == INTERVAL_FREQUENCY and "interval_minutes" not in body):
            raise _DraftCreateRefused(_draft_response({"error": "schedule timing is incomplete"}, 400))
        if frequency == "monthly" and (
            type(body["day_of_month"]) is not int or not 1 <= body["day_of_month"] <= 31
        ):
            raise _DraftCreateRefused(_draft_response({"error": "invalid day of month"}, 400))
        workspace = body.get("workspace")
        if not isinstance(workspace, str) or workspace not in _known_workspace_names(pcm):
            raise _DraftCreateRefused(_draft_response({"error": "invalid workspace"}, 400))
        project_id, chat_id = body.get("web_project_id"), body.get("web_chat_id")
        if bool(project_id) == bool(chat_id):
            raise _DraftCreateRefused(_draft_response({"error": "choose one target"}, 400))
        proposed_command = record["fields"].get("command")
        # A proposal bound to its source chat is approved exactly as written. Any
        # other command is an ordinary field the person may edit or clear, but one
        # an agent proposed never runs without their explicit approval.
        chat_command = bool(proposed_command and record["fields"].get("chat_id"))
        if chat_command and (
            body.get("approve_command") is not True or body.get("command") != proposed_command
            or workspace != record["workspace"] or chat_id != record["source_chat_id"]
        ):
            raise _DraftCreateRefused(_draft_response({"error": "Approve the proposed command and its original target."}, 400))
        if proposed_command and body.get("command") and body.get("approve_command") is not True:
            raise _DraftCreateRefused(_draft_response({"error": "Approve the proposed command."}, 400))
        target_chat = pcm.get_chat(chat_id) if chat_id else None
        target_project = pcm.get_project(project_id) if project_id else (
            pcm.get_project(target_chat.project_id) if target_chat else None
        )
        if (target_project is None or getattr(target_project, "workspace", None) != workspace
                or getattr(target_project, "archived", False)
                or (chat_id and (target_chat is None or getattr(target_chat, "archived", False)))):
            raise _DraftCreateRefused(_draft_response({"error": "target unavailable"}, 400))
        timezone = body.get("timezone")
        schedule_body = body
        if timezone is None and frequency in {"manual", INTERVAL_FREQUENCY}:
            schedule_body = {**body, "timezone": DEFAULT_TIMEZONE}
            timezone = DEFAULT_TIMEZONE
        try:
            ZoneInfo(timezone)
        except (KeyError, ValueError, TypeError):
            raise _DraftCreateRefused(_draft_response({"error": "invalid timezone"}, 400))
        values = _schedule_create_values(schedule_body, pcm)
        if isinstance(values, JSONResponse):
            raise _DraftCreateRefused(values)
        entry = sm._store.prepare_create(**values)
        if chat_command:
            registration = pcm._config.workspace(workspace)
            if registration is None or not registration._lifetime_persisted:
                raise _DraftCreateRefused(_draft_response({"error": "The original workspace is unavailable."}, 409))
            entry.command_approval = entry.command_scope_key(record["source_project_id"], registration.lifetime_id)
        else:
            stamp_fallback_project(entry, pcm)
        return entry

    try:
        entry, created = sm._store.commit_draft(request.path_params["draft_id"], prepare=prepare)
    except ScheduleDraftUnavailable:
        return _draft_response({"error": "not found"}, 404)
    except _DraftCreateRefused as exc:
        exc.response.headers["Cache-Control"] = "no-store"
        return exc.response
    except (ValueError, TypeError, KeyError):
        return _draft_response({"error": "invalid schedule"}, 400)
    except (ScheduleStoreCorrupt, OSError):
        return _draft_response({"error": "schedule store is unreadable; nothing was changed"}, 503)
    if created:
        publish_automations_changed(pcm)
    current = sm.get_with_revision(entry.schedule_id)
    saved, revision = current if current is not None else (entry, None)
    return _draft_response({"schedule": {**_enrich_schedule(saved, pcm), "revision": revision},
                            "href": f"/schedules/{entry.schedule_id}"}, 201 if created else 200)


async def run_schedule_now(request: Request) -> JSONResponse:
    """Trigger a schedule immediately."""
    schedule_id = request.path_params["schedule_id"]
    sm = request.app.state.schedule_manager
    # A routine whose target the app will not run in is refused here, with the
    # reason, rather than silently doing nothing: the run would otherwise be
    # skipped by the dispatch and the click would look like it worked.
    try:
        expected = None
        if "failed_dispatch" in request.query_params:
            expected = (request.query_params["failed_dispatch"], request.query_params.get("revision", ""))
            current = sm._store.get_with_revision(schedule_id, expected_failure=expected)
            if current is None:
                return JSONResponse({"error": "not found"}, status_code=404)
            entry = current[0]
        else:
            entry = sm._store.get(schedule_id)
        if entry is not None:
            refusal = request.app.state.project_chat_manager.schedule_target_refusal(entry)
            if refusal:
                return JSONResponse({"error": refusal}, status_code=400)
            # Workspace care rebuilds and ticks one report file; a second run on top
            # of a live one would rewrite the checklist under it.
            if is_care_schedule_id(entry.schedule_id) and entry.last_status == "running":
                return JSONResponse({"error": "already running"}, status_code=409)
        if expected is not None:
            result = await sm.dispatch_now(schedule_id, expected_failure=expected)
        else:
            result = await sm.dispatch_now(schedule_id)
    except ScheduleConflict:
        return JSONResponse({"error": "The routine or failed run changed. Review its latest status."}, status_code=409)
    except MemoryProjectRefused as exc:
        # The target resolved to the app's own memory machinery, which the
        # app will not run a routine in. The schedule exists: say why.
        return JSONResponse({"error": str(exc)}, status_code=400)
    except ValueError:
        return JSONResponse({"error": "not found"}, status_code=404)
    except RuntimeError as exc:
        if "paused" in str(exc).lower():
            return JSONResponse({"error": str(exc)}, status_code=409)
        raise
    if result.get("status") == "refused":
        # The scheduler asked the engine and the engine refused the target.
        return JSONResponse(
            {"error": result.get("error") or "the app will not run this routine here"},
            status_code=400,
        )
    # Interval entries refuse rather than queue: a manual run into a chat that
    # is already streaming would stack a second prompt behind the live turn.
    if result.get("status") == "busy":
        return JSONResponse(
            {"error": "chat has a turn in flight; retry when it finishes", **result},
            status_code=409,
        )
    if result.get("status") == "missing-chat":
        return JSONResponse(
            {"error": "target chat no longer exists", **result}, status_code=409
        )
    publish_automations_changed(request.app.state.project_chat_manager)
    return JSONResponse(result, status_code=201)


def _one_off_timing_error(run_at_date: object, time: object, timezone: object) -> str:
    if not run_at_date or not time:
        return "once schedules require run_at_date and time"
    try:
        if not isinstance(run_at_date, str) or not isinstance(time, str) or not isinstance(timezone, str):
            raise ValueError
        target_date = datetime.fromisoformat(run_at_date).date()
        hh, mm = time.split(":")
        tz = ZoneInfo(timezone)
        target_dt = datetime(target_date.year, target_date.month, target_date.day, int(hh), int(mm), tzinfo=tz)
    except (ValueError, KeyError):
        return "invalid run_at_date or time"
    return "run_at_date must be in the future" if target_dt <= datetime.now(tz) else ""


def _restamp_command_approval(entry: ScheduleEntry, base: ScheduleEntry, pcm: Any) -> str:
    """Re-stamp an approved command schedule a person edited; '' or why it cannot be.

    The approval records which command, prompt, timing and chat an operator
    agreed to run, so an agent cannot change any of them on its own (the MCP
    update path refuses those edits). This route is the operator's own signed
    edit in Automations: the person making it is the approver, so the edited
    row is approved as it now stands. The approval can only cover a live chat
    in the row's workspace, though; a target it cannot cover is refused.
    """
    if (
        entry.command_scope_key("", "") == base.command_scope_key("", "")
        and entry.web_project_id == base.web_project_id
    ):
        return ""
    error = (
        "An approved command routine runs in one chat of its workspace; "
        "choose a chat there, or create a new routine for this target."
    )
    chat = pcm.get_chat(entry.web_chat_id) if entry.web_chat_id else None
    project = pcm.get_project(chat.project_id) if chat is not None else None
    registration = pcm._config.workspace(entry.workspace)
    if (
        entry.web_project_id or chat is None or getattr(chat, "archived", False)
        or project is None or project.workspace != entry.workspace
        or registration is None or not registration._lifetime_persisted
    ):
        return error
    entry.command_approval = entry.command_scope_key(project.project_id, registration.lifetime_id)
    return ""


async def schedule_detail(request: Request) -> JSONResponse:
    """Handle PATCH (update) and DELETE for a single schedule."""
    schedule_id = request.path_params["schedule_id"]
    if request.method == "DELETE":
        sm = request.app.state.schedule_manager
        try:
            ok = sm.delete(
                schedule_id,
                expected_revision=request.query_params.get("revision"),
            )
        except ScheduleConflict:
            return JSONResponse(_SCHEDULE_CONFLICT, status_code=409)
        except ScheduleStoreCorrupt:
            return JSONResponse(
                {"error": "schedule store is unreadable; nothing was changed"}, status_code=503
            )
        publish_automations_changed(request.app.state.project_chat_manager)
        return JSONResponse({"ok": ok})
    # PATCH
    store = request.app.state.schedule_manager._store
    entry = store.get(schedule_id)
    if entry is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    # The row as read, before the edits below: the store applies only the
    # fields that differ from it onto the current row, so a concurrent edit to
    # another field is kept and a row deleted meanwhile is not resurrected.
    base = dataclasses.replace(entry)
    try:
        body = await request.json()
    except json.JSONDecodeError:
        return JSONResponse({"error": "request body must be valid JSON"}, status_code=400)
    if not isinstance(body, dict):
        return JSONResponse({"error": "request body must be an object"}, status_code=400)
    if "mode" in body:
        return JSONResponse(_SCHEDULE_MODE_REMOVED, status_code=400)
    # Optional precondition: the `revision` the caller read. Taken out of the
    # body first so the field loop and the system-row normalizer never see it.
    expected_revision = body.pop("revision", None)
    if expected_revision is not None and not isinstance(expected_revision, str):
        return JSONResponse({"error": "revision must be a string"}, status_code=400)
    # The target this update asks for, checked before anything is written: the
    # app will not run a routine in the Memory project or inside a pass, and a
    # half-applied update would leave the entry pointing somewhere else. An
    # update that does not touch the target is always allowed, so an existing
    # invalid routine can still be paused, renamed or disabled.
    if "artifact_id" in body:
        if not isinstance(body["artifact_id"], str):
            return JSONResponse({"error": "artifact_id must be a string"}, status_code=400)
        if body["artifact_id"] and (body.get("web_project_id") or body.get("web_chat_id")
                                    or body.get("chat_id") or body.get("thread_id")):
            return JSONResponse({"error": "choose one schedule target"}, status_code=400)
        if entry.owner_chat_id or entry.command_approval:
            return JSONResponse({"error": "this schedule has a fixed chat"}, status_code=400)
    retargeting = "web_project_id" in body or "web_chat_id" in body or "artifact_id" in body
    if retargeting:
        refusal = _schedule_target_refusal(
            request.app.state.project_chat_manager,
            body.get("web_project_id") if "web_project_id" in body else entry.web_project_id,
            body.get("web_chat_id") if "web_chat_id" in body else entry.web_chat_id,
        )
        if refusal:
            return JSONResponse({"error": refusal}, status_code=400)
    timing_fields: set[str] = set()
    if entry.scope == "system":
        try:
            normalized, fields = normalize_system_schedule_update(body, entry)
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
        timing_fields = set(fields)
        body = {
            ("time" if key == "daily_time_utc" else "timezone" if key == "timezone_name" else key): value
            for key, value in normalized.items()
        }
    if "title" in body:
        entry.title = str(body["title"]).strip()
    if "description" in body:
        entry.description = str(body["description"]).strip()
    if "time" in body:
        entry.daily_time_utc = body["time"]
    if "prompt" in body:
        entry.prompt = body["prompt"]
    if "timezone" in body:
        entry.timezone_name = body["timezone"]
    if "days_of_week" in body:
        try:
            entry.days_of_week = normalize_days_of_week(body["days_of_week"])
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
    if "thread_id" in body:
        entry.thread_id = body["thread_id"] or None
    if "chat_id" in body:
        entry.chat_id = body["chat_id"]
    if "frequency" in body:
        if body["frequency"] not in FREQUENCIES:
            return JSONResponse(
                {"error": f"unknown frequency '{body['frequency']}'"}, status_code=400
            )
        entry.frequency = body["frequency"]
        # Switching to interval without naming a cadence would leave 0 stored,
        # which interval_delta floors to one minute — far faster than anything
        # the caller asked for. Seed the default instead.
        if is_interval(entry) and not entry.interval_minutes:
            entry.interval_minutes = DEFAULT_INTERVAL_MINUTES
    if "interval_minutes" in body:
        try:
            entry.interval_minutes = normalize_interval_minutes(body["interval_minutes"])
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
    if "day_of_month" in body:
        entry.day_of_month = body["day_of_month"]
    if "run_at_date" in body:
        entry.run_at_date = body["run_at_date"] or None
    if "web_chat_id" in body:
        entry.web_chat_id = body["web_chat_id"] or None
    if "web_project_id" in body:
        entry.web_project_id = body["web_project_id"] or None
        # Re-stamp the workspace and the target's name. Project ids regenerate
        # per instance, so the name is what lets a later run find the same
        # project again instead of silently falling back to General.
        pcm = request.app.state.project_chat_manager
        project = pcm.get_project(entry.web_project_id) if entry.web_project_id else None
        entry.workspace = project.workspace if project else ""
        entry.web_project_name = project.name if project else ""
    if "workspace" in body:
        pcm = request.app.state.project_chat_manager
        entry.workspace = registered_workspace_name(body["workspace"], _known_workspace_names(pcm))
    if "artifact_id" in body:
        entry.artifact_id = body["artifact_id"]
        if entry.artifact_id:
            entry.web_chat_id = entry.web_project_id = entry.thread_id = None
            entry.chat_id = 0
            entry.web_project_name = ""
            if "workspace" not in body:
                entry.workspace = base.workspace
        elif base.artifact_id and not (entry.web_project_id or entry.web_chat_id):
            return JSONResponse({"error": "choose a replacement target"}, status_code=400)
    elif body.get("web_chat_id") or body.get("web_project_id"):
        entry.artifact_id = ""
    target_changed = (entry.workspace, entry.artifact_id) != (base.workspace, base.artifact_id)
    if target_changed or "enabled" in body:
        entry.artifact_paused = False
    if entry.artifact_id and (target_changed or body.get("enabled") or entry.chat_id or entry.thread_id):
        if entry.chat_id or entry.thread_id:
            return JSONResponse({"error": "choose one schedule target"}, status_code=400)
        try:
            request.app.state.project_chat_manager.resolve_schedule_artifact(entry.workspace, entry.artifact_id)
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
    if "model" in body:
        # Empty means "inherit workspace default" and must stay empty so the
        # next dispatch observes any workspace configuration change.
        entry.model = (body["model"] or "").strip()
    if "provider" in body:
        new_provider = (body["provider"] or "").strip()
        if new_provider and new_provider not in supported_providers():
            return JSONResponse(
                {"error": f"unknown provider '{new_provider}'"}, status_code=400
            )
        entry.provider = new_provider
    try:
        if "archive_policy" in body:
            entry.archive_policy = normalize_archive_policy(body.get("archive_policy"))
        if "command" in body:
            entry.command = normalize_schedule_command(body.get("command"))
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    if "enabled" in body:
        entry.enabled = bool(body["enabled"])
    if entry.agent_hops and (
        (entry.enabled and not base.enabled)
        or any(getattr(entry, name) != getattr(base, name) for name in ("prompt", "command", "provider", "artifact_id"))
    ):
        # The person resumed it or changed what it runs: it is theirs now, at
        # depth 0, with no agent run cap.
        entry.agent_hops = 0
        entry.run_count = 0
    # Never store an automation that cannot run. Shared with the MCP write path
    # (CiaoControlPlane.schedule_update) so the two cannot drift.
    time_error = wall_clock_time_error(entry)
    if time_error:
        return JSONResponse({"error": time_error}, status_code=400)
    if entry.frequency == "once" and (
        entry.frequency != base.frequency
        or entry.run_at_date != base.run_at_date
        or entry.daily_time_utc != base.daily_time_utc
        or entry.timezone_name != base.timezone_name
    ):
        error = _one_off_timing_error(entry.run_at_date, entry.daily_time_utc, entry.timezone_name)
        if error:
            return JSONResponse({"error": error}, status_code=400)
    # Retargeting the chat moves where this entry re-homes, so the fallback has
    # to move with it — otherwise it keeps pointing at the previous chat's
    # project. Also clears it when the entry becomes project-bound.
    if retargeting:
        stamp_fallback_project(entry, request.app.state.project_chat_manager)
    if base.command_approval:
        approval_error = _restamp_command_approval(entry, base, request.app.state.project_chat_manager)
        if approval_error:
            return JSONResponse({"error": approval_error}, status_code=400)
    try:
        request.app.state.schedule_manager.replace(
            entry,
            timing_fields=frozenset(timing_fields) if entry.scope == "system" else frozenset(),
            base=base,
            expected_revision=expected_revision,
        )
    except ScheduleConflict:
        return JSONResponse(_SCHEDULE_CONFLICT, status_code=409)
    except ScheduleNotFound:
        return JSONResponse({"error": "not found"}, status_code=404)
    except ScheduleStoreCorrupt:
        return JSONResponse(
            {"error": "schedule store is unreadable; nothing was changed"}, status_code=503
        )
    except ValueError as exc:
        # A fanned-out system routine's workspace is part of its id, so the
        # store refuses to "move" it. That is a bad request, not a server
        # fault: the PWA hides the control for those rows, but a direct API
        # caller would otherwise get a 500 for asking something answerable.
        return JSONResponse({"error": str(exc)}, status_code=400)
    pcm = request.app.state.project_chat_manager
    publish_automations_changed(pcm)
    current = store.get_with_revision(schedule_id)
    if current is None:
        return JSONResponse({"error": "schedule disappeared after update"}, status_code=500)
    reread, revision = current
    return JSONResponse({**_enrich_schedule(reread, pcm), "revision": revision})


# ── Models ───────────────────────────────────────────────────────────────

def _invalidate_all_acp_catalogs() -> None:
    """Drop provider catalogs whose workspace roots may have just disappeared."""
    for descriptor in provider_registry.descriptors():
        if not descriptor.acp_spec_path:
            continue
        try:
            descriptor.factory().invalidate_model_catalog()
        except Exception as exc:  # noqa: BLE001 — archiving must not fail on a cache drop
            logger.warning(
                "Could not invalidate the %s model catalog (%s).", descriptor.id, type(exc).__name__
            )


async def _acp_catalog(
    descriptor: provider_registry.ProviderDescriptor, workspace_root: Path, refresh: bool
) -> list[dict[str, Any]]:
    return await descriptor.factory().model_catalog(workspace_root, force=refresh)


async def list_models(request: Request) -> JSONResponse:
    config = request.app.state.config

    workspace_name = request.query_params.get("workspace")
    if workspace_name:
        workspace_config = config.workspace(workspace_name)
        if workspace_config is None:
            return JSONResponse({"error": "unknown workspace"}, status_code=400)
        workspace_root = config.agent_root(workspace_name)
    else:
        workspace_root = Path(config.workspace_root)
    # `?refresh=1` bypasses the ACP catalog cache. The catalog is served on
    # demand so a provider connected in another window shows up immediately.
    refresh = str(request.query_params.get("refresh", "")).strip().lower() in {
        "1", "true", "yes", "on",
    }
    # Every descriptor that runs over ACP reports its own catalog, opencode included. A probe
    # that raises leaves that provider with an empty catalog; the exception is logged by type only.
    catalog_descriptors = [
        item for item in provider_registry.descriptors()
        if item.acp_spec_path and provider_registry.is_enabled(config, item.id)
    ]

    # Another provider probe can keep this aggregation open after a cached
    # result was read. Recheck the epoch immediately before the response and
    # re-read only providers whose auth/catalog changed during that wait.
    deadline = asyncio.get_running_loop().time() + 60.0
    results_by_provider: dict[str, Any] = {}
    epochs_by_provider: dict[str, int] = {}
    pending_descriptors = catalog_descriptors
    while pending_descriptors:
        before = {item.id: item.factory().model_catalog_epoch() for item in pending_descriptors}
        results = await asyncio.gather(
            *(_acp_catalog(item, workspace_root, refresh) for item in pending_descriptors),
            return_exceptions=True,
        )
        for item, result in zip(pending_descriptors, results, strict=True):
            results_by_provider[item.id] = result
            epochs_by_provider[item.id] = before[item.id]
        stale = [
            item for item in catalog_descriptors
            if item.id in epochs_by_provider
            and provider_registry.is_enabled(config, item.id)
            and epochs_by_provider[item.id] != item.factory().model_catalog_epoch()
        ]
        if not stale:
            break
        if asyncio.get_running_loop().time() >= deadline:
            for item in stale:
                results_by_provider[item.id] = []
                epochs_by_provider[item.id] = item.factory().model_catalog_epoch()
            break
        pending_descriptors = stale
    acp_results = [results_by_provider.get(item.id, []) for item in catalog_descriptors]
    acp_models: dict[str, list[str]] = {}
    acp_defaults: dict[str, str] = {}
    acp_evidence: dict[str, dict[str, Any]] = {}
    acp_levels: dict[str, list[str]] = {}
    for item, result in zip(catalog_descriptors, acp_results, strict=True):
        if not provider_registry.is_enabled(config, item.id):
            continue
        if isinstance(result, BaseException):
            logger.warning("%s model catalog failed (%s).", item.id, type(result).__name__)
        rows = result if isinstance(result, list) else []
        models = [str(row["model"]) for row in rows if row.get("model")]
        operator_default = config.default_model_for_provider(item.id)
        acp_models[item.id] = models
        acp_defaults[item.id] = (
            operator_default if operator_default in models else (models[0] if models else "")
        )
        acp_evidence[item.id] = {
            "status": "observed" if models else "unknown",
            "source": "acp_config_options" if models else None,
            "models": [
                {
                    "id": str(row["model"]),
                    "label": str(row.get("label") or row["model"]),
                    **({"description": str(row["description"])} if row.get("description") else {}),
                }
                for row in rows if row.get("model")
            ],
            "reason": None if models else "no_models_reported",
        }
        # Reasoning levels are keyed by bare model id, as the PWA reads them.
        for row in rows:
            if row.get("model"):
                acp_levels.setdefault(str(row["model"]), list(row.get("variants") or []))

    # The Claude catalog is the ACP one above. The top-level "models" and "default" are the
    # tier list and the default the PWA reads when that catalog is empty.
    claude_default = (
        acp_defaults.get("claude")
        or config.default_model_for_provider("claude")
        or config.claude_default_model
    )
    claude_enabled = provider_registry.is_enabled(config, "claude")
    opencode_models = acp_models.get("opencode", [])
    return JSONResponse({
        "models": list(CLAUDE_MODELS) if claude_enabled else [],
        "default": claude_default if claude_enabled else "",
        "provider_models": acp_models,
        "provider_defaults": acp_defaults,
        "backends": {
            "anthropic": claude_enabled,
            "opencode": bool(opencode_models),
        },
        "opencode_models": opencode_models,
        # Registry-driven descriptors so the PWA can build its provider list
        # (labels, buckets, capabilities) without a hard-coded union.
        "providers": [
            {
                "id": item.id,
                "label": item.label,
                "short_label": item.short_label,
                "capabilities": asdict(capabilities_for(item.id)),
            }
            for item in provider_registry.descriptors()
            if provider_registry.is_enabled(config, item.id)
        ],
        "model_reasoning_levels": acp_levels,
        "thinking_levels": {k: list(v) for k, v in THINKING_LEVELS.items() if provider_registry.is_enabled(config, k)},
        "provider_catalog_evidence": acp_evidence,
    })


# ── Routine settings (Settings → Providers tab) ────────────────────────────

_ROUTINES_SETTINGS_KEYS = frozenset({
    "provider_default_models",
    "provider_default_modes",
    "provider_default_thinking",
    "provider_insights_models",
    "app_repo",
})


def _routines_payload(config, app_settings) -> dict:
    """Shared GET/PATCH response: overrides, effective values, options."""
    s = app_settings.settings

    return {
        # Per-provider default model for new chats, as stored (missing =
        # provider's own catalog default).
        "provider_default_models": s.provider_default_models or {},
        # Per-provider default execution (permission) mode for new chats, as
        # stored ("manual" / "auto" / "bypass"; missing = app default auto).
        "provider_default_modes": {
            provider: ("manual" if mode == "normal" else mode)
            for provider, mode in (s.provider_default_modes or {}).items()
        },
        # Per-provider default thinking level for new chats, as stored.
        "provider_default_thinking": s.provider_default_thinking or {},
        # Per-provider Session insights models, as stored (missing = that
        # source chat's model).
        "provider_insights_models": s.provider_insights_models or {},
        # Server settings that used to be workspace `.env` variables, as
        # stored in app settings; changes apply immediately.
        "app_repo": s.app_repo,
        # Grouped options for the routine model selectors.
        "model_options": {
            "anthropic": list(CLAUDE_MODELS) if provider_registry.is_enabled(config, "claude") else [],
        },
        "backends": {
            "anthropic": provider_registry.is_enabled(config, "claude"),
        },
        "workspace_context": {
            "workspace_root": str(config.workspace_root),
            # `vault_root` is the configured path, which is
            # the install's own vault folder name — true but useless on its own, so the vaults
            # that actually hold notes are reported beside it.
            "vault_root": str(config.vault_root),
            "vault_roots": [
                {"workspace": name, "path": str(root)}
                for root, name, _prefix in (
                    config.vault_scan_targets()
                    if hasattr(config, "vault_scan_targets")
                    else []
                )
            ],
        },
    }


async def settings_routines(request: Request) -> JSONResponse:
    """GET returns routine settings; PATCH updates the runtime overrides.

    Persisted in ``.runtime/app_settings.json`` and applied to the live
    config immediately — no restart needed. Empty string clears an
    override back to the env-backed default.
    """
    config = request.app.state.config
    app_settings = request.app.state.app_settings
    if app_settings is None:
        return JSONResponse({"error": "settings store unavailable"}, status_code=503)
    if request.method == "PATCH":
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse({"error": "invalid JSON"}, status_code=400)
        if not isinstance(body, dict):
            return JSONResponse({"error": "expected an object"}, status_code=400)
        unknown = sorted(set(body) - _ROUTINES_SETTINGS_KEYS - {"insights_enabled", "verify_vault_answers"})
        if unknown:
            return JSONResponse(
                {"error": f"Unknown routines settings: {', '.join(unknown)}"},
                status_code=400,
            )
        try:
            app_settings.update(body)
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
        app_settings.apply_to_config(config)
    return JSONResponse(_routines_payload(config, app_settings))


async def settings_keyboard(request: Request) -> JSONResponse:
    """Read or update keyboard and composer preferences shared by this engine's clients."""
    app_settings = request.app.state.app_settings
    if app_settings is None:
        return JSONResponse({"error": "settings store unavailable"}, status_code=503)
    def payload() -> dict[str, Any]:
        keyboard_shortcuts = app_settings.settings.keyboard_shortcuts or {}
        keyboard_send_mode = app_settings.settings.keyboard_send_mode or "modifier"
        revision_source = json.dumps(
            [keyboard_shortcuts, keyboard_send_mode],
            sort_keys=True, separators=(",", ":"),
        ).encode("utf-8")
        return {
            "keyboard_shortcuts": keyboard_shortcuts,
            "keyboard_send_mode": keyboard_send_mode,
            "revision": hashlib.sha256(revision_source).hexdigest(),
        }
    if request.method == "PATCH":
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse({"error": "invalid JSON"}, status_code=400)
        if not isinstance(body, dict):
            return JSONResponse({"error": "expected an object"}, status_code=400)
        expected_revision = body.pop("revision", None)
        unknown = sorted(set(body) - {
            "keyboard_shortcuts", "keyboard_send_mode",
        })
        if unknown:
            return JSONResponse(
                {"error": f"Unknown keyboard settings: {', '.join(unknown)}"},
                status_code=400,
            )
        current = payload()
        if not isinstance(expected_revision, str):
            return JSONResponse({"error": "revision is required"}, status_code=400)
        if expected_revision != current["revision"]:
            return JSONResponse({"error": "Keyboard settings changed on another device. Reload and try again."}, status_code=409)
        try:
            app_settings.update(body)
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
        pcm = getattr(request.app.state, "project_chat_manager", None)
        if pcm is not None:
            pcm.events.publish({
                "type": "keyboard_settings_changed",
                **payload(),
            })
    return JSONResponse(payload())


_APPEARANCE_KEYS = frozenset(
    {
        "theme",
        "color_theme",
        "custom_themes",
        "font_scale",
    }
)


async def settings_appearance(request: Request) -> JSONResponse:
    """Read or update appearance preferences shared by every device of this engine."""
    app_settings = request.app.state.app_settings
    if app_settings is None:
        return JSONResponse({"error": "settings store unavailable"}, status_code=503)
    if request.method == "PATCH":
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse({"error": "invalid JSON"}, status_code=400)
        if not isinstance(body, dict):
            return JSONResponse({"error": "expected an object"}, status_code=400)
        expected_revision = body.pop("revision", None)
        unknown = sorted(set(body) - _APPEARANCE_KEYS)
        if unknown:
            return JSONResponse(
                {"error": f"Unknown appearance settings: {', '.join(unknown)}"},
                status_code=400,
            )
        if not isinstance(expected_revision, str):
            return JSONResponse({"error": "revision is required"}, status_code=400)
        if expected_revision != app_settings.appearance_payload()["revision"]:
            return JSONResponse(
                {"error": "Appearance settings changed on another device. Reload and try again."},
                status_code=409,
            )
        try:
            app_settings.update(body)
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
        pcm = getattr(request.app.state, "project_chat_manager", None)
        if pcm is not None:
            pcm.events.publish({
                "type": "appearance_settings_changed",
                **app_settings.appearance_payload(),
            })
    return JSONResponse(app_settings.appearance_payload())


# ── Status ───────────────────────────────────────────────────────────────

async def status_endpoint(request: Request) -> JSONResponse:
    """GET returns status, PATCH updates model/mode."""
    state = request.app.state.state_store
    ctx = ChatContext(chat_id=0)
    ctx_state = state.get_context(ctx)
    if request.method == "PATCH":
        body = await request.json()
        if "model" in body:
            state.set_active_model(body["model"], ctx)
        if "mode" in body:
            state.set_mode(body["mode"], ctx)
        ctx_state = state.get_context(ctx)

    return JSONResponse({
        "active_model": ctx_state.active_model,
        "mode": ctx_state.mode,
        "cost": state.bot_state.cost,
    })


async def startup_status_endpoint(request: Request) -> JSONResponse:
    """Return startup phase progress and the host's own version state."""
    from ciao import __version__

    tracker = getattr(request.app.state, "startup_tracker", None)
    payload = tracker.to_dict() if tracker is not None else {"phases": [], "overall_ready": True}
    if tracker is not None:
        startup_id = getattr(tracker, "startup_id", None)
        engine_pid = getattr(tracker, "engine_pid", None)
        if isinstance(startup_id, str) and startup_id:
            payload["startup_id"] = startup_id
        if isinstance(engine_pid, int) and not isinstance(engine_pid, bool):
            payload["pid"] = engine_pid
    # The port the engine binds is taken (#1654): the engine could not start,
    # and a client has to be able to tell that from "still starting" without
    # reading the phase's prose.
    payload["port_in_use"] = _port_in_use(payload.get("phases"))
    latest_version, update_available = await _cached_update_hint(request)
    payload.update({
        "version": __version__,
        "desktop_api_version": 1,
        "latest_version": latest_version,
        "update_available": update_available,
    })
    return JSONResponse(payload)


def _port_in_use(phases: object) -> bool:
    """Whether a failed bind phase is among the reported phases."""
    if not isinstance(phases, list):
        return False
    for phase in phases:
        if not isinstance(phase, dict):
            continue
        if phase.get("name") == BIND_PHASE and phase.get("status") == "failed":
            return True
    return False


async def _refresh_update_hint(app: Any, fetcher: Callable[[], dict[str, object]]) -> None:
    """Populate the cached update hint off the request path."""

    try:
        status = await asyncio.to_thread(fetcher)
    except Exception:
        # Deliberately broad: this runs detached, and a failed release lookup
        # must never surface as an unhandled task exception.
        return
    app.state.update_hint = (
        str(status.get("latest_version") or ""),
        bool(status.get("update_available")),
    )


async def _cached_update_hint(request: Request) -> tuple[str, bool]:
    """Return ``(latest_version, update_available)`` without ever blocking.

    The menu bar polls this endpoint on a short client timeout to decide whether
    the engine is alive, so the release lookup must stay off the request path
    entirely. ``asyncio.to_thread`` cannot be cancelled, so even a ``wait_for``
    around it would block until the thread finished — instead the lookup runs
    detached and this only reads the last value it stored. The first poll after
    a cold start reports no hint; the next one picks it up.
    """

    app = request.app
    fetcher = getattr(app.state, "package_status_fetcher", None)
    if not callable(fetcher):
        return "", False
    task = getattr(app.state, "update_hint_task", None)
    if task is None or task.done():
        app.state.update_hint_task = asyncio.create_task(_refresh_update_hint(app, fetcher))
    return getattr(app.state, "update_hint", ("", False))


def _menubar_chat_needs_input(pending_question: str, pending_permission: str = "") -> bool:
    """True when AskUserQuestion JSON or an Approve/Deny prompt is waiting."""
    if (pending_permission or "").strip():
        return True
    raw = (pending_question or "").strip()
    if not raw:
        return False
    try:
        parsed = json.loads(raw)
    except ValueError:
        return False
    if not isinstance(parsed, dict):
        return False
    questions = parsed.get("questions")
    return isinstance(questions, list) and len(questions) > 0


async def menubar_chats_endpoint(request: Request) -> JSONResponse:
    """Open-chat summaries for the macOS menu bar.

    Usable without a session, but only from a loopback peer (the tray holds no
    session cookie) — see ``_LOOPBACK_ONLY_API`` in ``ciao.web.auth``. It
    returns titles and workspace names, so it must not be reachable from the network.
    """
    limit_raw = request.query_params.get("limit", "10")
    try:
        limit = max(1, min(50, int(limit_raw)))
    except ValueError:
        limit = 10

    pcm = getattr(request.app.state, "project_chat_manager", None)
    if pcm is None:
        return JSONResponse({"chats": [], "attention_count": 0})
    chats = pcm.list_chats()
    widget_details = request.query_params.get("widget") == "1"
    workspace_groups: dict[str, list[dict[str, object]]] = {}
    project_names: dict[str, str] = {}
    rows: list[dict[str, object]] = []
    attention_count = 0
    for chat in chats:
        if chat.archived:
            continue
        project = pcm.get_project(chat.project_id)
        if project is None:
            continue
        if is_memory_pass_chat(chat, project) or is_care_schedule_id(getattr(chat, "schedule_id", "")):
            # The tray and widgets count only chats they can show. Care
            # approvals remain reachable in the app's notification inbox.
            continue
        activity = chat.last_activity_at or ""
        read = chat.last_read_at or ""
        # Progress can advance last_activity_at before the final reply.
        # Keep it out of both the tray badge and widget attention count.
        working = pcm.result_pending(chat.chat_id)
        unread = not working and bool(activity) and activity > read
        needs_input = _menubar_chat_needs_input(
            chat.pending_question, getattr(chat, "pending_permission", "")
        )
        if unread or needs_input:
            attention_count += 1
        if widget_details:
            project_names[chat.chat_id] = project.name
        rows.append(
            {
                "chat_id": chat.chat_id,
                "title": chat.title or "Untitled chat",
                "workspace": project.workspace,
                "last_activity_at": activity,
                "unread": unread,
                "needs_input": needs_input,
                **({"working": True} if working else {}),
            }
        )
    rows.sort(key=lambda row: str(row.get("last_activity_at") or ""), reverse=True)
    # attention_count is counted over every non-archived chat but the list is
    # truncated to `limit`, so a chat needing attention that is not among the
    # most recent would be counted in the menu bar badge with no row to explain
    # it. Float those chats to the front (stable, so recency order survives
    # within each group) — the badge then always has something to point at.
    rows.sort(key=lambda row: not (row["unread"] or row["needs_input"]))
    payload: dict[str, object] = {"chats": rows[:limit], "attention_count": attention_count}
    if widget_details:
        workspace_configs = getattr(getattr(request.app.state, "config", None), "workspaces", {})
        for workspace in workspace_configs:
            workspace_groups[workspace] = []
        for row in rows:
            group = workspace_groups.get(str(row["workspace"]))
            if group is not None and len(group) < limit:
                group.append({**row, "project_name": project_names[str(row["chat_id"])]})
        payload["widget_workspaces"] = [
            {"name": name, "color": workspace_configs[name].color, "chats": group}
            for name, group in workspace_groups.items()
        ]
    return JSONResponse(payload)


async def setup_status_endpoint(request: Request) -> JSONResponse:
    """Return first-run setup readiness for the onboarding wizard."""
    payload = await asyncio.to_thread(setup_status, request.app.state.config)
    return JSONResponse(payload)



def _interactive_foreground_run() -> bool:
    """True when setup can hand the bootstrap server to launchd.

    A process started without a terminal attached still owns the one-time
    onboarding process and must hand the configured server to the LaunchAgent
    when setup completes.
    """
    try:
        return sys.stderr.isatty() or os.environ.get("CIAO_BOOTSTRAP_LAUNCHD_HANDOFF") == "1"
    except (AttributeError, ValueError):
        return os.environ.get("CIAO_BOOTSTRAP_LAUNCHD_HANDOFF") == "1"


def _schedule_launchd_server_handoff() -> bool:
    """Spawn a detached helper that starts the launchd server agent.

    The helper runs after this process exits (a foreground `ciao run` still
    holds the port), so the wizard's finish can hand the server to launchd
    and the user can close the terminal. The agent's RunAtLoad + KeepAlive
    cover the race: if the port is still held on first launch, launchd
    retries. Returns False when the plist is missing or the spawn fails, in
    which case the caller falls back to the in-place re-exec restart.
    """
    if not service_backend.current_backend().schedule_server_handoff():
        return False
    print(
        "\nSetup complete — Ciaobot is moving to the background service.\n"
        "You can close this terminal; the server now starts automatically at login.\n",
        file=sys.stderr,
        flush=True,
    )
    return True


def _publish_setup_environment(workspace: Path, port: int, password: str) -> None:
    # Hand the chosen workspace to the relaunched process. A foreground
    # `ciao run` restarts by re-execing itself with the current environment,
    # and nothing else tells the fresh process where setup landed — without
    # this it boots straight back into the bootstrap wizard.
    os.environ["CIAO_WORKSPACE"] = str(workspace)
    os.environ["PWA_PORT"] = str(port)
    # Same reason for the credentials: `load_dotenv` does not override values
    # already in the environment, so a stale PWA_AUTH_TOKEN inherited from the
    # bootstrap process would outrank the password just written to .env.
    os.environ["PWA_AUTH_TOKEN"] = password


async def setup_finish_endpoint(request: Request) -> JSONResponse:
    """Write real setup config from bootstrap mode and request supervisor restart."""
    config = request.app.state.config
    refusal = _setup_finish_refusal(request)
    if refusal is not None:
        return refusal
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse({"error": "invalid json"}, status_code=400)
    if not isinstance(body, dict):
        return JSONResponse({"error": "json object is required"}, status_code=400)

    restart = bool(body.get("restart", True))
    # The wizard supplies the operational root and asks only for the vault.
    # Existing callers can still request the combined layout.
    workspace = str(body.get("workspace", "")).strip()
    if not workspace:
        return JSONResponse({"error": "workspace is required"}, status_code=400)
    # The engine keeps the port it serves on, and the guided onboarding that
    # opens after setup owns the runtime and model, so the wizard sends neither.
    port = config.pwa_port

    from ciao.cli import detect_vault_mode, select_setup_vault, setup_workspace, validate_external_setup_vault

    # The wizard no longer asks scratch-vs-existing: when the request does
    # not pin a mode, inspect the folder — empty starts from scratch, one
    # with visible content is an existing notes folder the onboarding agent
    # adapts in place.
    vault_mode = str(body.get("vault_mode", "")).strip().lower() or detect_vault_mode(workspace)
    workspace_name = str(body.get("workspace_name", "")).strip() or "personal"
    if not _WORKSPACE_NAME_RE.fullmatch(workspace_name):
        return JSONResponse(
            {
                "error": (
                    "workspace name must use letters, numbers, dashes, "
                    "or underscores"
                )
            },
            status_code=400,
        )

    # Password protection is not optional: the wizard collects the password, and
    # the bootstrap token it would otherwise inherit is a machine-generated
    # value nobody could type on a second device.
    from ciao.web.auth import MIN_PWA_PASSWORD_LENGTH

    password = str(body.get("password") or body.get("auth_token") or "").strip()
    if len(password) < MIN_PWA_PASSWORD_LENGTH:
        return JSONResponse(
            {
                "error": (
                    "password is required and must be at least "
                    f"{MIN_PWA_PASSWORD_LENGTH} characters"
                )
            },
            status_code=400,
        )

    resolved_workspace = Path(workspace).expanduser().resolve()
    vault_root_arg = str(body.get("vault_root", "")).strip() or None
    notes_folder = str(body.get("notes_folder", "")).strip()
    notes_identity = None
    if notes_folder:
        try:
            notes = validate_external_setup_vault(resolved_workspace, notes_folder)
            if str(notes) != str(body.get("notes_resolved", "")):
                raise ValueError("notes folder changed since inspection; inspect it again")
            vault_root_arg = str(notes)
            notes_stat = notes.stat()
            notes_identity = (notes_stat.st_dev, notes_stat.st_ino)
            if str(body.get("notes_identity", "")) != f"{notes_stat.st_dev}:{notes_stat.st_ino}":
                raise ValueError("notes folder changed since inspection; inspect it again")
            vault_mode = "existing"
        except (OSError, ValueError) as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)

    # Read-only preflight: the same selection inspection reported. An ambiguous
    # or unusable location is refused here, before any claim, write or exit.
    # Nothing between this call and the claim below awaits, so the claim stays
    # single-flight.
    try:
        selection = select_setup_vault(
            resolved_workspace, vault_mode=vault_mode, vault_root=vault_root_arg
        )
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    if notes_folder and "PWA_AUTH_TOKEN" in selection.existing_env and selection.existing_env["PWA_AUTH_TOKEN"] != password:
        return JSONResponse({"error": "Use the password chosen when setup began."}, status_code=400)

    # setup_workspace only writes workspace files and the bundled-engine
    # LaunchAgent. The release installer owns app downloads, so setup remains
    # responsive and never reaches out to GitHub.
    setup_kwargs: dict[str, Any] = {
        "auth_token": password,
        "vault_root": vault_root_arg,
        "vault_mode": vault_mode,
        "workspace_name": workspace_name,
        "port": port,
        "_vault_selection": selection,
        "_adopt_exact_vault": bool(notes_folder),
        "_external_identity": notes_identity,
        "_complete_external_setup": not bool(notes_folder),
    }
    setup_kwargs["launch_agents_dir"] = str(body.get("launch_agents_dir", "")).strip() or None
    setup_kwargs["app_dir"] = str(body.get("app_dir", "")).strip() or None
    transaction = None
    try:
        if notes_folder:
            from ciao.setup_transaction import SetupTransaction

            # Like CLI setup, create the operational root only after preflight.
            # The transaction records its identity before it creates .runtime.
            if workspace == "~/Ciaobot" and not resolved_workspace.exists():
                resolved_workspace.mkdir(mode=0o700)
            transaction = SetupTransaction(resolved_workspace, notes)
            transaction.begin(password, notes_identity)
            setup_kwargs["_transaction"] = transaction
            setup_kwargs["_vault_selection"] = select_setup_vault(
                resolved_workspace, vault_mode=vault_mode, vault_root=vault_root_arg
            )
        written = await asyncio.to_thread(
            functools.partial(setup_workspace, str(resolved_workspace), **setup_kwargs)
        )
        _publish_setup_environment(resolved_workspace, port, password)
        if transaction is not None:
            transaction.complete()
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=409)
    except (OSError, ValueError) as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    finally:
        if transaction is not None:
            transaction.close()
    # A folder that already held Ciaobot data is exempt from the full journey;
    # adopting it through this form still asks for the AI and approvals. Best
    # effort: setup is already written, and an exempt receipt is a safe outcome.
    from ciao.onboarding import OnboardingStateError, open_adopted_journey

    try:
        open_adopted_journey(resolved_workspace / ".runtime")
    except (OSError, OnboardingStateError):
        logger.warning("could not open the adopted-folder onboarding journey", exc_info=True)
    # Only the real per-user LaunchAgents dir may be registered with launchd —
    # scripted/test setups pass a custom dir and must not touch it. App mode is
    # the third exclusion: the Mac app owns the bundled engine, so setup must
    # not hand it to launchd on restart. Nothing
    # menu-bar related happens here any more: Ciaobot.app is the menu bar, and
    # setup_workspace above has just retired the old `com.ciao.menubar` agent.
    from ciao.package_version import running_from_app_bundle

    real_launch_agents = (
        sys.platform == "darwin"
        and not str(body.get("launch_agents_dir", "")).strip()
        and not running_from_app_bundle()
    )

    # An interactive foreground `ciao run` (the documented install flow) hands
    # the server over to launchd instead of re-execing: a detached helper
    # loads the server agent once this process has exited and released the
    # port, and the wizard requests a clean exit (code 0, no relaunch). The
    # user can then close the terminal. Under launchd stderr is a log file,
    # not a TTY, so a supervised server keeps the plain re-exec restart.
    handoff = (
        restart
        and real_launch_agents
        and _interactive_foreground_run()
        and _schedule_launchd_server_handoff()
    )
    if restart:
        restart_fn = getattr(request.app.state, "request_restart", None)
        if callable(restart_fn):
            restart_fn(0 if handoff else RESTART_EXIT_CODE)

    return JSONResponse({
        "ok": True,
        "restart_requested": restart,
        "workspace": str(resolved_workspace),
        "written": [str(path) for path in written],
    })


def _setup_fs_guard(request: Request) -> JSONResponse | None:
    """Bootstrap-mode + localhost guard shared by the setup folder-picker routes."""
    config = request.app.state.config
    if not getattr(config, "bootstrap_mode", False):
        return JSONResponse({"error": "not found"}, status_code=404)
    if not _localhost_request(request) or not _setup_finish_origin_allowed(request):
        return JSONResponse(
            {
                "error": "setup filesystem access is localhost-only — open the "
                f"wizard at http://localhost:{config.pwa_port}"
            },
            status_code=403,
        )
    return None


def _setup_dir_listing(target: Path) -> dict:
    """Return the folder-picker listing payload for a resolved directory."""
    home = Path.home().resolve()
    dirs: list[dict[str, str]] = []
    for entry in target.iterdir():
        if entry.name.startswith("."):
            continue
        try:
            if not entry.is_dir():
                continue
        except OSError:
            continue
        dirs.append({"name": entry.name, "path": str(entry)})
    dirs.sort(key=lambda row: row["name"].lower())
    display = str(target)
    if target == home:
        display = "~"
    elif str(target).startswith(str(home) + os.sep):
        display = "~" + str(target)[len(str(home)):]
    parent = target.parent
    return {
        "path": str(target),
        "display_path": display,
        "parent": str(parent) if parent != target else None,
        "dirs": dirs,
        "home": str(home),
    }


def _resolve_setup_dir(raw: str) -> Path | None:
    """Expand and resolve a picker path; None when it is not an existing directory."""
    try:
        target = Path(raw).expanduser().resolve()
    except (OSError, RuntimeError, ValueError):
        return None
    if not target.is_dir():
        return None
    return target


async def setup_list_dirs_endpoint(request: Request) -> JSONResponse:
    """List local subdirectories for the first-run setup folder picker."""
    guard = _setup_fs_guard(request)
    if guard is not None:
        return guard
    return _dir_listing_response(request)


def _dir_listing_response(request: Request, *, exact: bool = False) -> JSONResponse:
    """The folder-picker listing for ``?path=``, shared by every picker route."""
    raw = str(request.query_params.get("path") or "~")
    if not exact:
        raw = raw.strip() or "~"
    elif not os.path.isabs(os.path.expanduser(raw)):
        return JSONResponse({"error": "Enter an absolute folder path"}, status_code=400)
    target = _resolve_setup_dir(raw)
    if target is None:
        return JSONResponse({"error": f"not a directory: {raw}"}, status_code=400)
    try:
        listing = _setup_dir_listing(target)
        # iCloud Drive lives four levels down in ~/Library under a name nobody
        # recognises, so the home listing offers it by the name Finder uses.
        icloud = target / "Library" / "Mobile Documents" / "com~apple~CloudDocs"
        if exact and target == Path.home().resolve() and icloud.is_dir():
            listing["dirs"].insert(0, {"name": "iCloud Drive", "path": str(icloud)})
        return JSONResponse(listing)
    except PermissionError:
        return JSONResponse({"error": f"permission denied: {target}"}, status_code=400)
    except OSError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)


async def setup_inspect_folder_endpoint(request: Request) -> JSONResponse:
    """Probe a candidate workspace folder for the first-run setup wizard.

    Returns the inferred vault mode ("scratch" vs "existing"), the resolved
    vault root, and any nested workspace directories the folder already
    contains (e.g. legacy ``memory-vault/personal/`` and
    ``memory-vault/work/``). The wizard uses this to show existing workspace
    chips when they are present; otherwise it asks for the logical workspace
    name that will be assigned to the selected folder.
    """
    from ciao import cli
    from ciao.cli import detect_vault_mode, select_setup_vault, validate_external_setup_vault
    from ciao.setup_status import (
        cloud_sync_warning,
        detect_nested_workspaces,
        macos_access_note,
    )

    guard = _setup_fs_guard(request)
    if guard is not None:
        return guard
    raw = str(request.query_params.get("path") or "").strip()
    if not raw:
        return JSONResponse({"error": "path is required"}, status_code=400)
    notes_raw = str(request.query_params.get("notes_folder") or "").strip()
    target = _resolve_setup_dir(raw)
    # A fresh install has no operational directory until Finish. Only the
    # default may be absent; inspection must never create either directory.
    if target is None and notes_raw and raw == "~/Ciaobot":
        default = Path.home() / "Ciaobot"
        if not default.exists() and not default.is_symlink():
            target = default
    if target is None:
        return JSONResponse({"error": f"not a directory: {raw}"}, status_code=400)
    if notes_raw:
        try:
            notes = validate_external_setup_vault(target, notes_raw)
            notes_stat = notes.stat()
        except (OSError, ValueError) as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
        return JSONResponse({"path": str(target), "notes_resolved": str(notes),
                             "notes_identity": f"{notes_stat.st_dev}:{notes_stat.st_ino}",
                             "cloud_sync_warning": cloud_sync_warning(target),
                             "macos_access_note": (
                                 macos_access_note(notes) if cli._verified_host_if_installed() is not None else ""
                             )})
    # The same read-only selection finish and direct setup use, so the wizard
    # reports the location the finish will write. An ambiguous or unusable
    # location is refused here, with the same message finish returns.
    mode = detect_vault_mode(target)
    try:
        selection = select_setup_vault(target, vault_mode=mode)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    vault_root = selection.vault_path
    if selection.registered_vaults is not None:
        nested = [name for name, _ in selection.registered_vaults]
    else:
        nested = detect_nested_workspaces(vault_root) if mode == "existing" else []
    return JSONResponse({
        "path": str(target),
        "mode": mode,
        "vault_root": str(vault_root),
        "existing_workspaces": nested,
        "cloud_sync_warning": cloud_sync_warning(target),
        "macos_access_note": (
            macos_access_note(target) if cli._verified_host_if_installed() is not None else ""
        ),
    })


async def setup_mkdir_endpoint(request: Request) -> JSONResponse:
    """Create a folder from the first-run setup folder picker and return the refreshed listing."""
    guard = _setup_fs_guard(request)
    if guard is not None:
        return guard
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse({"error": "invalid json"}, status_code=400)
    if not isinstance(body, dict):
        return JSONResponse({"error": "json object is required"}, status_code=400)
    name = str(body.get("name", "")).strip()
    if not name:
        return JSONResponse({"error": "name is required"}, status_code=400)
    if "/" in name or "\\" in name or os.sep in name or name.startswith("."):
        return JSONResponse({"error": "folder name must not contain path separators or start with a dot"}, status_code=400)
    parent = _resolve_setup_dir(str(body.get("path", "")).strip())
    if parent is None:
        return JSONResponse({"error": "path must be an existing directory"}, status_code=400)
    try:
        (parent / name).mkdir()
    except FileExistsError:
        return JSONResponse({"error": f"already exists: {name}"}, status_code=400)
    except OSError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    try:
        return JSONResponse(_setup_dir_listing(parent))
    except OSError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)


# ── Moving the install workspace ─────────────────────────────────────────
#
# Settings → Advanced → Ciaobot folder. Every route but the status read is for the
# computer running Ciaobot only: browsing folders and moving the install are
# filesystem operations a phone or a remote browser has no business making.
# "Local" is the setup routes' rule (`_localhost_request`: a loopback TCP peer
# whose Host names a local address, including the accepted 0.0.0.0 spelling)
# plus an exact same-origin Origin, so a DNS-rebound page on this machine
# cannot ride the session cookie.


def host_browser_request(request: Request) -> bool:
    """A browser on the computer running Ciaobot: loopback TCP peer, local Host, exact same-origin Origin/Referer.

    The browser's own origin must match this request's origin in scheme, host
    and effective port — a page on `http://localhost:3000` is a different
    origin from `http://localhost:8443`, and it is not this engine's own page.
    `Origin` is the browser's declaration and wins; `Referer` is only read
    when there is no `Origin`. An empty header carries no origin information,
    so it reads as absent. A request with neither is not a browser request
    and keeps the peer/Host gating alone.

    Narrows a session route; grants nothing by itself (AuthMiddleware still requires the session).
    """
    if not _localhost_request(request):
        return False
    source = request.headers.get("origin") or request.headers.get("referer")
    if not source:
        return True
    try:
        scheme = urlsplit(source).scheme.lower()
    except ValueError:
        return False
    if scheme not in {"http", "https"} or scheme != request.url.scheme.lower():
        return False
    # `_same_origin` compares the host and the effective port; a proxy-declared
    # host cannot stand in for the browser's own origin here, because a request
    # carrying proxy headers never reaches this point (`is_loopback_client`).
    return _same_origin(request, source)


def _workspace_move_local(request: Request) -> bool:
    return host_browser_request(request)


async def runtime_issues_endpoint(request: Request) -> JSONResponse:
    """The host operator's Home notice and explicitly requested chat draft."""
    if not host_browser_request(request):
        return JSONResponse({"error": "Open Home on the computer running Ciaobot."}, status_code=403)

    from ciao.debug_report import home_error_records, runtime_issue_draft

    config = request.app.state.config
    workspace = config.primary_workspace()
    records = await asyncio.to_thread(home_error_records, config.workspace_root) if workspace else []
    payload = {"workspace": workspace, "count": len(records)}
    if request.query_params.get("report") == "1" and records:
        payload["draft"] = runtime_issue_draft(records)
    return JSONResponse(payload, headers={"Cache-Control": "no-store"})


async def runtime_issues_dismiss_endpoint(request: Request) -> JSONResponse:
    """Home's Dismiss: stop counting the engine errors logged so far; the log is kept."""
    if not host_browser_request(request):
        return JSONResponse({"error": "Open Home on the computer running Ciaobot."}, status_code=403)

    from ciao.debug_report import dismiss_runtime_issues, home_error_records

    config = request.app.state.config
    workspace = config.primary_workspace()
    await asyncio.to_thread(dismiss_runtime_issues, config.workspace_root)
    records = await asyncio.to_thread(home_error_records, config.workspace_root) if workspace else []
    return JSONResponse({"workspace": workspace, "count": len(records)}, headers={"Cache-Control": "no-store"})


def _workspace_move_guard(request: Request) -> JSONResponse | None:
    if _workspace_move_local(request):
        return None
    return JSONResponse(
        {"error": "Moving the workspace is only available on the computer running Ciaobot."},
        status_code=403,
    )


async def workspace_move_status_endpoint(request: Request) -> JSONResponse:
    """Where the workspace is, whether this browser may move it, and the last move."""
    from ciao import workspace_move
    from ciao.package_version import running_from_app_bundle
    from ciao.setup_status import cloud_sync_warning

    op = await asyncio.to_thread(workspace_move.read_operation)
    root = Path(request.app.state.config.workspace_root).resolve()
    return JSONResponse(
        {
            "workspace_root": str(root),
            "cloud_sync_warning": cloud_sync_warning(root),
            "local": _workspace_move_local(request),
            # On Linux the service account cannot stop its own root-owned
            # unit; the administrator moves it with `sudo ciao workspace-move`.
            "admin_only": sys.platform.startswith("linux"),
            # In Ciaobot for Mac the engine moves the workspace itself: it
            # drains, restarts in place and repoints the app-owned pointer.
            "app": running_from_app_bundle(),
            "operation": asdict(op) if op is not None else None,
        }
    )


async def workspace_move_dirs_endpoint(request: Request) -> JSONResponse:
    """The folder picker's listing, for choosing where the workspace goes."""
    guard = _workspace_move_guard(request)
    if guard is not None:
        return guard
    return _dir_listing_response(request)


async def _workspace_move_target(request: Request) -> str | JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse({"error": "invalid json"}, status_code=400)
    if not isinstance(body, dict):
        return JSONResponse({"error": "json object is required"}, status_code=400)
    return str(body.get("target", "")).strip()


async def workspace_move_plan_endpoint(request: Request) -> JSONResponse:
    """Dry run: whether the move is possible and what to know first."""
    from ciao import workspace_move

    guard = _workspace_move_guard(request)
    if guard is not None:
        return guard
    target = await _workspace_move_target(request)
    if isinstance(target, JSONResponse):
        return target
    source = Path(request.app.state.config.workspace_root)
    move_plan = await asyncio.to_thread(workspace_move.plan_for, source, target)
    return JSONResponse(move_plan.as_dict())


async def workspace_move_start_endpoint(request: Request) -> JSONResponse:
    """Start the move. The engine stops, moves and restarts; the page reloads.

    In Ciaobot for Mac the move is recorded (409 when another move holds
    ``move.lock``) and drained as a task. There is no cancel while it drains:
    up to 600 s, with new-chat admission closed. Chats paused on a question
    form are not counted by ``active_chat_ids`` (same as the Settings restart
    drain), so the restart can interrupt them.
    """
    from ciao import workspace_move

    guard = _workspace_move_guard(request)
    if guard is not None:
        return guard
    if sys.platform.startswith("linux"):
        # On Linux the move runs in the caller's process, not as a sibling
        # job: started from here it would stop the engine running it, even
        # when the engine runs as root and the plan lets it through.
        return JSONResponse(
            {"error": "On Linux the administrator moves the workspace with `sudo ciao workspace-move`."},
            status_code=403,
        )
    target = await _workspace_move_target(request)
    if isinstance(target, JSONResponse):
        return target
    source = Path(request.app.state.config.workspace_root)
    move_plan = await asyncio.to_thread(workspace_move.plan_for, source, target)
    if not move_plan.ok:
        return JSONResponse({**move_plan.as_dict(), "error": " ".join(move_plan.refusals)}, status_code=409)
    from ciao.package_version import running_from_app_bundle

    if running_from_app_bundle():
        # In Ciaobot for Mac no launchd job is ever started: the engine
        # performs the move itself in the gap of its own restart. Record the
        # move (holding move.lock) off the event loop, then drain chats and
        # scheduled work as a task; the drain records `stopping` and requests
        # the engine's own restart, whose pre-boot pass moves the folder and
        # whose verify marks the record `done` once this engine is ready.
        from ciao import workspace_move_app

        try:
            op, handle = await asyncio.to_thread(
                workspace_move_app.record,
                move_plan,
                port=request.app.state.config.pwa_port,
            )
        except workspace_move.MoveError as exc:
            # Another move holds move.lock, or the pointer vanished: a conflict.
            return JSONResponse({"error": str(exc)}, status_code=409)
        request.app.state.workspace_move_task = asyncio.create_task(
            workspace_move_app.drain_then_restart(
                op,
                handle,
                pcm=request.app.state.project_chat_manager,
                schedules=getattr(request.app.state, "schedule_manager", None),
                request_restart=request.app.state.request_restart,
            )
        )
        return JSONResponse({"operation": asdict(op)}, status_code=202)
    try:
        op = await asyncio.to_thread(
            workspace_move.start, move_plan, port=request.app.state.config.pwa_port,
            runtime_root=request.app.state.config.state_path.parent,
        )
    except workspace_move.MoveError as exc:
        return JSONResponse({"error": str(exc)}, status_code=500)
    return JSONResponse({"operation": asdict(op)}, status_code=202)


# ── Admin ────────────────────────────────────────────────────────────────


async def _snapshot_git(
    args: list[str], *, cwd: Path, timeout: int
) -> subprocess.CompletedProcess[str]:
    """Run one snapshot git step and never outlive it by being cancelled.

    ``asyncio.to_thread`` cannot be recalled once its worker thread is running:
    the ``await`` raises ``CancelledError``, the thread keeps going, and the git
    child goes on writing the index. The route would unwind at once,
    ``repository_mutation`` would release, and the backup or a manual sync
    could start its own git in the same checkout while the
    abandoned step was still in flight — the exact overlap the lock exists to
    prevent, reachable by a client that simply disconnects mid-snapshot.

    So the call runs as its own task, shielded from the request's cancellation,
    and a cancelled route waits for that task to finish before re-raising. The
    wait absorbs further cancellation: a second ``cancel()`` arriving while
    cleanup is in progress must not detach the thread again and reopen the
    race. Cancellation still propagates, and because the route is inside the
    lock the whole time, the step that was in flight is the last one to run —
    no status, commit or push follows it.
    """
    step: asyncio.Task[subprocess.CompletedProcess[str]] = asyncio.create_task(
        asyncio.to_thread(
            subprocess.run,
            args,
            cwd=str(cwd),
            capture_output=True,
            text=True,
            timeout=timeout,
            env=child_env(),
        )
    )
    try:
        return await asyncio.shield(step)
    except asyncio.CancelledError:
        while not step.done():
            try:
                await asyncio.shield(step)
            except asyncio.CancelledError:
                # A repeated cancel: keep waiting, the thread is still git's.
                continue
            except Exception:
                # The step itself failed while we were being cancelled; the
                # route reports the cancellation, and the lock comes free in
                # the same unwind.
                break
        raise


async def admin_snapshot(request: Request) -> JSONResponse:
    """Trigger a git snapshot (add, commit, push).

    The whole add/status/commit/push transaction runs inside
    ``git_mutation.repository_mutation`` for ``config.workspace_root``. This
    route is a third writer in one checkout — manual sync and the background
    backup are the other two — and a snapshot that
    interleaves its git commands with one of theirs races the same index, so
    the lock is taken before the preflight gate (what was checked is what gets
    committed) and held through the response.

    A failed step is a failure. ``git status`` exiting nonzero used to read as
    "nothing to commit", because git writes an error to stderr and leaves
    stdout empty, and the ``git commit`` return code was never looked at, so a
    snapshot that captured nothing answered 200 and went on to push. Both now
    return 500, and a failed commit never reaches the push.

    A cancelled request is not a shorter transaction. :func:`_snapshot_git`
    keeps an in-flight git step alive through the cancellation and waits for it
    here, inside the lock, so a disconnect cannot hand the checkout to another
    writer while git is still writing to it.
    """
    mgr = getattr(request.app.state, "local_session_manager", None)
    confirm_warnings = False
    try:
        body = await request.json()
        confirm_warnings = bool(body.get("confirm_warnings", False))
    except ValueError:
        pass

    config = request.app.state.config
    ws = config.workspace_root

    async with repository_mutation(ws):
        if mgr is not None:
            preflight = await mgr.preflight()
            if preflight["blockers"]:
                return JSONResponse(
                    {"ok": False, "error": "Blocked by secrets check", "blockers": preflight["blockers"]},
                    status_code=400
                )
            if preflight["warnings"] and not confirm_warnings:
                return JSONResponse(
                    {"ok": False, "error": "Warnings exist, require confirmation", "warnings": preflight["warnings"]},
                    status_code=400
                )

        # A git operation Ciaobot did not start belongs to whoever started it.
        # A stale-looking index.lock may be a real commit on another machine
        # path, so the refusal is reported, never worked around by removing it.
        try:
            await asyncio.to_thread(ensure_mutable, ws)
        except RepositoryBusyError as exc:
            return JSONResponse({"error": exc.detail}, status_code=500)

        try:
            result = await _snapshot_git(["git", *EXACT_BYTES, "add", "-A"], cwd=ws, timeout=30)
            if result.returncode != 0:
                return JSONResponse({"error": f"git add failed: {result.stderr}"}, status_code=500)

            status = await _snapshot_git(
                ["git", *EXACT_BYTES, "status", "--porcelain"], cwd=ws, timeout=10
            )
            # Checked before the emptiness test: a failing status is empty
            # stdout, and reading that as a clean tree is how a snapshot
            # reported "nothing to commit" while git had refused outright.
            if status.returncode != 0:
                return JSONResponse({"error": f"git status failed: {status.stderr}"}, status_code=500)
            if not status.stdout.strip():
                return JSONResponse({"ok": True, "message": "Nothing to commit"})

            from datetime import UTC, datetime
            ts = datetime.now(UTC).strftime("%Y-%m-%d %H:%M:%SZ")
            commit = await _snapshot_git(
                ["git", *EXACT_BYTES, "commit", "-m", f"pwa snapshot {ts}"], cwd=ws, timeout=30
            )
            # No push after a failed commit: a rejected commit (no identity, a
            # full disk, a pre-commit hook) leaves nothing recorded, and
            # pushing then reported a snapshot that does not exist.
            if commit.returncode != 0:
                return JSONResponse({"error": f"git commit failed: {commit.stderr}"}, status_code=500)

            push = await _snapshot_git(["git", *EXACT_BYTES, "push"], cwd=ws, timeout=60)

            return JSONResponse({
                "ok": True,
                "message": f"Snapshot committed and {'pushed' if push.returncode == 0 else 'push failed'}",
            })
        except Exception as exc:
            return JSONResponse({"error": str(exc)}, status_code=500)





# Enough of a failing step's tail to carry a traceback or a pip resolver
# error. The old 500 was not enough for either.
_DEPLOY_STEP_OUTPUT_CHARS = 4000


def _record_step(step: str, result: subprocess.CompletedProcess) -> dict:
    """Capture a step's output, keeping the part that says what went wrong.

    Two things this must not do, both of which hid real failures:

    * Truncate from the *head*. Build tools put progress chatter first and
      the diagnosis last, so `[:500]` on a failed `pip install` showed
      "Preparing editable metadata..." and cut off before the error.
    * Take ``stdout or stderr``. pip writes progress to stdout and errors
      to stderr, so stdout is never empty and stderr was always discarded.

    The full output is logged regardless: the response is the only other
    copy, and a truncated card was previously the sole record of a failure.
    """
    parts = [p for p in (result.stdout.strip(), result.stderr.strip()) if p]
    combined = "\n".join(parts)
    out = combined[-_DEPLOY_STEP_OUTPUT_CHARS:]
    if len(combined) > _DEPLOY_STEP_OUTPUT_CHARS:
        out = f"[earlier output trimmed]\n{out}"
    ok = result.returncode == 0
    if not ok:
        logger.error(
            "deploy step %r failed (exit %s):\n%s", step, result.returncode, combined
        )
    return {"step": step, "ok": ok, "output": out}


def _pip_install_hint(output: str) -> str:
    """Turn a development deploy's "cannot uninstall" wall into guidance.

    A packaged app cannot be replaced by the developer-only deploy action. The
    raw installer output otherwise sends users to debug the wrong thing.
    """
    lowered = output.lower()
    if "cannot uninstall" in lowered or "no record file" in lowered:
        return (
            "The running engine belongs to a packaged Ciaobot.app and cannot be "
            "replaced by the development deploy action. Ciaobot for Mac updates its "
            "bundled engine together with the app."
        )
    return ""


def _resolve_codebase_root(config) -> Path:
    """Where the deploy steps run git, pip, and npm.

    The source checkout setting (Settings → Advanced → Source checkout) wins over the
    module path for source-checkout deploys. A
    packaged app does not resolve a checkout for production updates.
    """
    configured = getattr(config, "app_repo", None)
    if configured:
        return Path(configured)
    return Path(__file__).resolve().parents[2]


def _checkout_problem(codebase_root: Path) -> str:
    """Why ``codebase_root`` cannot be deployed from, or an empty string.

    Checked up front because the underlying failures are misleading: git says
    "not a git repository" and npm says ENOENT, neither of which points at an
    engine that was installed rather than checked out.
    """
    if not (codebase_root / ".git").exists():
        return f"{codebase_root} is not a git checkout"
    if not (codebase_root / "web" / "package.json").exists():
        return f"{codebase_root} has no web/package.json"
    return ""


def _run_root_npm_install(codebase_root: Path) -> subprocess.CompletedProcess:
    args = ["npm", "install", "--no-audit", "--no-fund"]
    if not (codebase_root / "package.json").exists():
        return subprocess.CompletedProcess(
            args=args,
            returncode=0,
            stdout="skipped: no root package.json",
            stderr="",
        )
    return run_step(args, cwd=str(codebase_root), timeout=180)


def _restart_only(config) -> bool:
    """Whether Settings' Restart must only restart, never redeploy from source.

    Redeploy (``admin_deploy``) pulls, pip-installs, and rebuilds a source
    checkout, so it only makes sense for a developer running from one. A
    packaged Ciaobot.app never qualifies: its embedded runtime is not a
    checkout, and ``pip install -e`` cannot replace it even when the source
    checkout setting names one. Linux hosts are administrator-managed (the
    service account owns neither the checkout nor the virtualenv, docs/LINUX.md)
    and restart only. Everywhere else, anything that is not a deployable
    checkout (a plain package install) restarts only too, since deploy would
    stop at "locate checkout".
    """
    from ciao.package_version import detect_install_mode

    if detect_install_mode() in ("bundled_app", "installer"):
        return True
    if sys.platform.startswith("linux"):
        return True
    if config is None:
        return False
    return bool(_checkout_problem(_resolve_codebase_root(config)))


_BUNDLED_DEPLOY_REFUSAL = (
    "This engine runs from the installed Ciaobot.app, not a source checkout, "
    "so there is nothing to pull or rebuild. Use Restart to restart it; updates "
    "come from the Ciaobot app (Sparkle)."
)

_INSTALLER_DEPLOY_REFUSAL = (
    "This engine was installed by the Ciaobot engine installer, not run from a "
    "source checkout, so it cannot be redeployed from source. Re-run the "
    "installer to update it."
)


async def admin_restart(request: Request) -> JSONResponse:
    """Restart the installed engine after draining work, without updating code.

    ``request_restart`` drains chats, shuts uvicorn down, and returns the
    restart exit code from ``ciao.main``; ``ciao.cli._run_server`` then
    re-execs a fresh interpreter in the same process. That works under every
    supervisor: the bundled app's ``com.ciao.server`` LaunchAgent keeps
    tracking the same pid (and its ``KeepAlive`` relaunches the job if the
    exec ever fails), and a foreground ``ciao run`` comes back on its own.
    """
    from starlette.background import BackgroundTask

    restart = getattr(request.app.state, "request_restart", None)
    if getattr(request.app.state, "server_recovery_busy", False):
        return JSONResponse({"ok": False, "error": "Backup or restore in progress"}, status_code=409)
    if not callable(restart):
        return JSONResponse({"ok": False, "error": "restart unavailable"}, status_code=503)

    async def after_response() -> None:
        restart(RESTART_EXIT_CODE)

    return JSONResponse(
        {"ok": True, "steps": [{"step": "restart", "ok": True, "output": "Waiting for active chat work to drain"}]},
        background=BackgroundTask(after_response),
    )


# The updater addresses the engine as `localhost`, and it is the only caller
# allowed to. A page that rebinds DNS to a name resolving to 127.0.0.1 is a
# loopback *peer* whose Origin matches its own Host, so the origin check alone
# does not exclude it — and these routes need no session. The Host check
# closes that: the name in the request is the only part of a rebound request
# the attacker controls, so it has to be one this engine serves.


def _forbidden_host(request: Request) -> JSONResponse | None:
    """The 403 a request for a host this engine does not serve gets, or None."""
    host = (request.url.hostname or "").lower()
    if host in LOOPBACK_HOST_NAMES:
        return None
    return JSONResponse({"error": "forbidden host"}, status_code=403)


async def _drain_owner(request: Request) -> str | None:
    """The ``owner`` a drain request carries, or None when it names none.

    A drain belongs to exactly one operation, so both drain routes refuse a
    request that names no owner (an older, ownerless client must upgrade).
    A missing, empty or malformed document is "no owner".
    """
    try:
        body = await request.json()
    except (ValueError, TypeError):
        return None
    if not isinstance(body, dict):
        return None
    owner = body.get("owner")
    return owner if isinstance(owner, str) and owner else None


async def admin_drain(request: Request) -> JSONResponse:
    """Close admission for new turns (update drain); loopback-only, no session.

    The updater's foreground half calls this before it hands the rest of the
    transaction to the detached updater job, so a turn started after the drain
    began cannot extend the downtime it is waiting out. The active chat IDs
    come back in the same response the engine already publishes, so the caller
    does not have to make a second request to find out what it is waiting for.

    A ``{"owner": "<operation id>"}`` body is required: it names the operation
    the drain belongs to, which is what lets only that owner poll or cancel it.
    A request without one is a 400, and one naming another owner while a drain
    is held is a 409. The answer carries ``schedule_work_count``, the scheduled
    work still running; a caller treats a missing count as "not idle".

    Refused while a Settings restart is already draining: that restart owns the
    same flag, and taking it over would let the update's cancel reopen
    admission underneath a restart that is still waiting for its chats. The
    update's own repeated calls (it polls by asking again) are idempotent.
    """
    refusal = _forbidden_host(request)
    if refusal is not None:
        return refusal
    pcm = getattr(request.app.state, "project_chat_manager", None)
    if pcm is None:
        return JSONResponse({"error": "drain unavailable"}, status_code=503)
    owner = await _drain_owner(request)
    if owner is None:
        return JSONResponse({"error": "drain owner required"}, status_code=400)
    if getattr(request.app.state, "server_recovery_busy", False):
        return JSONResponse({"error": "Backup or restore in progress"}, status_code=409)
    if pcm.restart_draining and not getattr(request.app.state, "update_drain_active", False):
        return JSONResponse({"error": "a restart is already draining"}, status_code=409)
    claimed_owner = str(getattr(pcm, "drain_owner", "") or "")
    if (await request.json()).get("require_existing") is True:
        # The service parent must never acquire a fresh drain from a stale
        # request, even if an intervening restart cleared the previous owner.
        if (not pcm.restart_draining or claimed_owner != owner
                or not getattr(request.app.state, "update_drain_active", False)
                or pcm.restart_blockers()):
            return JSONResponse({"error": "update drain no longer idle or owned"}, status_code=409)
    if pcm.restart_draining and claimed_owner and claimed_owner != owner:
        return JSONResponse({"error": "drain owned by another operation"}, status_code=409)
    request.app.state.update_drain_active = True
    pcm.begin_restart_drain(owner)
    answer: dict[str, Any] = {"draining": True, "active_chat_ids": pcm.active_chat_ids()}
    schedules = getattr(request.app.state, "schedule_manager", None)
    if schedules is not None:
        # Omitted without a manager: clients read a missing count as "not idle".
        answer["schedule_work_count"] = schedules.work_count()
    return JSONResponse(answer)


async def admin_drain_cancel(request: Request) -> JSONResponse:
    """Reopen admission after an update's drain timed out; no session.

    Without this a drain that never completes would leave the running engine
    refusing turns forever, which is a far worse outcome than the update it was
    meant to enable. Only an update's own drain is cancelled: one that is not
    the engine's to cancel is left exactly as it is and reported as such, so a
    caller cannot reopen admission under a pending Settings restart.

    A body naming a different ``owner`` is refused with 409 and changes
    nothing: the drain belongs to that operation, and reopening it here would
    let a stale or unrelated caller drop a claim newer work is counting on.
    """
    refusal = _forbidden_host(request)
    if refusal is not None:
        return refusal
    pcm = getattr(request.app.state, "project_chat_manager", None)
    if pcm is None:
        return JSONResponse({"error": "drain unavailable"}, status_code=503)
    owner = await _drain_owner(request)
    if owner is None:
        return JSONResponse({"error": "drain owner required"}, status_code=400)
    if not getattr(request.app.state, "update_drain_active", False):
        return JSONResponse({"draining": pcm.restart_draining})
    # Only the owner reopens its drain: a cancel naming another owner is the
    # steal the owner token exists to refuse.
    claimed_owner = str(getattr(pcm, "drain_owner", "") or "")
    if claimed_owner and owner != claimed_owner:
        return JSONResponse(
            {"error": "drain owned by another operation"}, status_code=409
        )
    if not pcm.cancel_restart_drain(owner):
        return JSONResponse(
            {"error": "drain owned by another operation"}, status_code=409
        )
    request.app.state.update_drain_active = False
    return JSONResponse({"draining": False})


async def admin_restart_blockers(request: Request) -> JSONResponse:
    """Chats a restart/stop would interrupt, reason-tagged. Loopback without session (ciao service gate) or with session (Settings)."""
    pcm = getattr(request.app.state, "project_chat_manager", None)
    if pcm is None:
        return JSONResponse({"restart_blockers": []})
    return JSONResponse({"restart_blockers": pcm.restart_blockers()})


async def admin_deploy(request: Request) -> JSONResponse:
    """Snapshot local work, pull latest, rebuild frontend, restart service."""
    from ciao.package_version import detect_install_mode

    if getattr(request.app.state, "server_recovery_busy", False):
        return JSONResponse({"ok": False, "steps": [], "error": "Backup or restore in progress"}, status_code=409)

    # Refuse before the secrets preflight and the snapshot: a packaged app can
    # never be redeployed from source, so none of the steps below may run.
    mode = detect_install_mode()
    if mode in ("bundled_app", "installer"):
        return JSONResponse(
            {"steps": [], "ok": False, "error": _BUNDLED_DEPLOY_REFUSAL if mode == "bundled_app" else _INSTALLER_DEPLOY_REFUSAL},
            status_code=400,
        )

    mgr = getattr(request.app.state, "local_session_manager", None)
    confirm_warnings = False
    try:
        body = await request.json()
        confirm_warnings = bool(body.get("confirm_warnings", False))
    except ValueError:
        pass

    if mgr is not None:
        preflight = await mgr.preflight()
        if preflight["blockers"]:
            return JSONResponse(
                {"steps": [], "ok": False, "error": "Blocked by secrets check", "blockers": preflight["blockers"]},
                status_code=400
            )
        if preflight["warnings"] and not confirm_warnings:
            return JSONResponse(
                {"steps": [], "ok": False, "error": "Warnings exist, require confirmation", "warnings": preflight["warnings"]},
                status_code=400
            )

    config = request.app.state.config
    ws = config.workspace_root
    codebase_root = _resolve_codebase_root(config)
    steps = []

    problem = _checkout_problem(codebase_root)
    if problem:
        hint = (
            f"{problem}. Set the source checkout in Settings → Advanced → Source checkout "
            "to the ciaobot checkout so Restart can "
            "pull, reinstall, and rebuild from source."
        )
        steps.append({"step": "locate checkout", "ok": False, "output": hint})
        return JSONResponse({"steps": steps, "ok": False, "error": hint}, status_code=400)
    steps.append({"step": "locate checkout", "ok": True, "output": str(codebase_root)})

    # 0. Snapshot: stage, commit (if dirty), rebase, push.
    #    Captures in-flight writes so the pull that follows can't clobber them
    #    and so the peer instance can see this side's work.
    from datetime import UTC, datetime
    ts = datetime.now(UTC).strftime("%Y-%m-%d %H:%M:%SZ")
    ok, detail = await _commit_and_push(ws, f"pwa snapshot before deploy {ts}")
    steps.append({"step": "snapshot", "ok": ok, "output": detail[:500]})
    if not ok:
        return JSONResponse(
            {"steps": steps, "ok": False, "error": f"snapshot failed: {detail}"},
            status_code=500,
        )

    # 1. Git pull (idempotent after snapshot, but catches any race push).
    #    Uses the same retry helper as the snapshot step so a short DNS
    #    resolver flap doesn't fail the whole deploy with a confusing
    #    "Could not resolve host" error.
    rc, pull_out = await _git_pull_with_retry(codebase_root)
    if rc != 0:
        out = (pull_out or "").strip()[:500]
        steps.append({"step": "git pull", "ok": False, "output": out})
        return JSONResponse(
            {"steps": steps, "ok": False, "error": f"git pull failed: {out}"},
            status_code=500,
        )
    steps.append({"step": "git pull", "ok": True, "output": (pull_out or "").strip()[:500]})

    # 2. pip install
    import sys
    result = await asyncio.to_thread(
        run_step, [sys.executable, "-m", "pip", "install", "-e", "."],
        cwd=str(codebase_root), timeout=120,
    )
    steps.append(_record_step("pip install", result))
    if result.returncode != 0:
        # str() because `steps` is inferred as list[dict[str, object]] from its
        # first append; _record_step always puts a string here.
        hint = _pip_install_hint(str(steps[-1]["output"]))
        if hint:
            steps[-1]["output"] = f"{hint}\n\n{steps[-1]['output']}"
        # The step card renders the full output; the top-level error is the
        # one-line headline above it, not a second copy of the same text.
        return JSONResponse(
            {"steps": steps, "ok": False, "error": hint or "pip install failed."},
            status_code=500,
        )

    # 2b. npm install at repo root, only when a root package exists. The PWA's
    # package.json lives under web/, so running npm at the repo root on this
    # project would otherwise emit ENOENT on every deploy.
    result = await asyncio.to_thread(
        _run_root_npm_install, codebase_root,
    )
    steps.append(_record_step("npm install (root)", result))

    # 3. npm build
    web_dir = codebase_root / "web"
    result = await asyncio.to_thread(
        run_step, ["npm", "run", "build"],
        cwd=str(web_dir), timeout=120,
    )
    steps.append(_record_step("npm build", result))
    if result.returncode != 0:
        return JSONResponse(
            {"steps": steps, "ok": False, "error": f"npm build failed: {steps[-1]['output']}"},
            status_code=500,
        )

    # 4. Signal restart. Must go through app.state.request_restart (which sets
    # the restart flag and calls server.shutdown()). Raising RestartRequested
    # inside this detached task does NOT work:
    # the exception never reaches the `except RestartRequested` wrapping
    # server.serve() in ciao.main, so it gets swallowed as an unhandled task
    # exception and the process keeps running with stale code. Deploy then looks
    # successful (frontend rebuilt) but backend changes never load.
    from ciao.signals import RestartRequested

    async def _do_restart():
        await asyncio.sleep(2)
        fn = getattr(request.app.state, "request_restart", None)
        if callable(fn):
            fn(RESTART_EXIT_CODE)
        else:
            raise RestartRequested(RESTART_EXIT_CODE)

    asyncio.create_task(_do_restart())
    steps.append({"step": "restart", "ok": True, "output": ""})

    return JSONResponse({"steps": steps, "ok": True})


async def admin_skills(request: Request) -> JSONResponse:
    """List skills known to Ciaobot, labelled as custom or GitHub/package.

    With `?workspace=<name>`, only that workspace's own agent root. The PWA
    Settings → Extensions → Skills tab passes the active workspace, so the list is the
    catalog the user can actually act on: editing or deleting a row writes
    into the same root. Stock skills still appear, because `sync-skills`
    installs them into every agent root.

    Without the parameter the listing stays merged across every agent root,
    which is what the audit and CLI callers want. Reading `workspace_root`
    alone showed `{custom: 0, github: 0, stock: 29}` on a migrated install —
    measured — while 19 custom and 7 upstream skills sat in the primary
    root's catalog, so a bare install root is never the answer.

    A skill of the same name in two roots is reported once, with the workspaces
    that hold it, because the page is a catalog rather than a per-root listing
    and two rows for one name reads as a duplicate rather than as sharing.
    """
    config = request.app.state.config
    requested = request.query_params.get("workspace", "").strip()
    if requested and config.workspace(requested):
        roots = [(agent_root_for(config, requested), requested)]
    else:
        targets = getattr(config, "agent_root_targets", None)
        roots = list(targets()) if callable(targets) else [(config.workspace_root, "")]

    merged: dict[str, dict] = {}
    counts: dict[str, int] = {}
    for root, name in roots:
        inventory = build_skill_inventory(root)
        for skill in inventory.get("skills", []):
            key = str(skill.get("name") or "")
            existing = merged.get(key)
            if existing is None:
                skill["workspaces"] = [name] if name else []
                merged[key] = skill
                counts[str(skill.get("label") or "")] = (
                    counts.get(str(skill.get("label") or ""), 0) + 1
                )
            elif name and name not in existing.get("workspaces", []):
                existing.setdefault("workspaces", []).append(name)
    return JSONResponse(
        {"counts": counts, "skills": [merged[k] for k in sorted(merged)]}
    )


def _with_warnings(message: str, warnings: list[str]) -> str:
    """Append non-blocking import notes to a success message."""
    return " ".join([message, *warnings]) if warnings else message


async def skill_import(request: Request) -> JSONResponse:
    """Import a skill from a validated zip archive.

    Accepts multipart/form-data with a ``file`` field containing the zip.
    Validates zip-slip, exactly one top-level folder with SKILL.md,
    frontmatter name/description, and name equals folder. On success extracts
    to ``skills/<name>/`` and syncs the catalog. A SKILL.md over the 15 KB
    context budget imports with a warning on ``message``/``warnings`` rather
    than being rejected.
    """
    config = request.app.state.config
    # Reject oversized bodies before multipart parsing. `request.form()` fully
    # consumes and spools the multipart file, so a very large upload would
    # exhaust temporary disk before the per-file cap below is ever applied. A
    # missing or malformed Content-Length (chunked/HTTP2 clients) is rejected
    # too: without it there is no cheap pre-parse bound, and a legitimate zip
    # upload always carries the header.
    max_zip_bytes = 10 * 1024 * 1024
    content_length = request.headers.get("content-length")
    try:
        declared = int(content_length) if content_length else -1
    except ValueError:
        declared = -1
    if declared < 0 or declared > max_zip_bytes:
        return JSONResponse(
            {"ok": False, "error": "Zip too large (max 10 MB)."}, status_code=400
        )
    # Parse multipart
    try:
        form = await request.form()
    except Exception as exc:
        return JSONResponse({"ok": False, "error": f"Invalid form: {exc}"}, status_code=400)
    # Resolve destination skills root: per-root installs keep skills per
    # workspace. The client passes the active workspace so an upload lands in
    # the workspace the operator is actually working in, not always the primary.
    workspace_name = str(form.get("workspace") or "").strip()
    if workspace_name and workspace_name not in config.workspace_names():
        # `config.agent_root` accepts any single-segment name, so an unvalidated
        # form value would scaffold `<install>/<name>/skills` and a whole
        # orphan agent root on the next sync — reachable from a stale client
        # after a workspace was deleted, or a typo in a direct API request.
        return JSONResponse(
            {"ok": False, "error": f"Unknown workspace: {workspace_name}"}, status_code=400
        )
    # An upload with no workspace lands in the primary workspace's skills.
    workspace_name = workspace_name or config.primary_workspace()
    dest_skills: Path = (
        config.agent_root(workspace_name) if workspace_name else config.workspace_root
    ) / "skills"

    upload = form.get("file")
    # Fallback: allow any file field
    if upload is None:
        for key in form:
            val = form[key]
            if hasattr(val, "read"):
                upload = val
                break
    if upload is None or not hasattr(upload, "read"):
        return JSONResponse({"ok": False, "error": "Missing file field 'file' (multipart zip upload required)."}, status_code=400)
    # Optional force flag
    force_raw = form.get("force")
    force = str(force_raw).strip().lower() in {"1", "true", "yes"} if force_raw is not None else False
    # Also check query param
    if not force and request.query_params.get("force", "").lower() in {"1", "true", "yes"}:
        force = True

    # Read upload with size limit (zip + slack). The 15 KB SKILL.md budget is
    # a warning, not a gate — see ciao/skill_import.validate_skill_zip.
    try:
        data = await _read_upload_limited(upload, max_zip_bytes)
    except ValueError:
        return JSONResponse({"ok": False, "error": "Zip too large (max 10 MB)."}, status_code=400)
    except Exception as exc:
        return JSONResponse({"ok": False, "error": f"Failed to read upload: {exc}"}, status_code=400)

    # Basic content-type check (accept zip or octet-stream)
    filename = getattr(upload, "filename", "") or ""
    if filename and not filename.lower().endswith(".zip"):
        # Still allow; some clients may send octet-stream without .zip, but warn if clearly not zip
        if filename.lower().endswith((".tar.gz", ".tgz", ".tar")):
            return JSONResponse({"ok": False, "error": "Only .zip is supported (zip only for v1)."}, status_code=400)

    from ciao.skill_import import extract_skill_zip

    dest_skills.mkdir(parents=True, exist_ok=True)
    # Non-blocking notes (currently: SKILL.md over the context budget). The
    # import still happens; the note rides along on the success message so the
    # owner learns what it costs without being stopped at the door.
    warnings: list[str] = []
    name, errors = await asyncio.to_thread(
        functools.partial(
            extract_skill_zip, data, dest_skills, overwrite=force, warnings=warnings
        )
    )
    if errors:
        return JSONResponse({"ok": False, "error": "; ".join(errors)}, status_code=400)
    assert name is not None
    # Sync catalog
    try:
        from ciao.sync_skills import sync_workspace_skills

        # Sync the root that owns the skills folder
        # If dest_skills is under an agent root, sync that root; otherwise sync workspace_root
        sync_root = dest_skills.parent
        await asyncio.to_thread(sync_workspace_skills, sync_root)
    except Exception as exc:  # noqa: BLE001 — sync failure should not hide successful import
        logger.warning("skill import sync failed for %s: %s", dest_skills, exc)
        return JSONResponse(
            {
                "ok": True,
                "name": name,
                "warnings": warnings,
                "message": _with_warnings(
                    f"Skill '{name}' imported (sync warning: {exc}).", warnings
                ),
            },
            status_code=200,
        )
    return JSONResponse({
        "ok": True,
        "name": name,
        "warnings": warnings,
        "message": _with_warnings(
            f"Skill '{name}' added — available to all operators after next sync.",
            warnings,
        ),
    })



# ── Local session flow (current-branch sync + conflict-resolution chat) ──


def _local_manager(request: Request):
    return getattr(request.app.state, "local_session_manager", None)


def _host_general_project(config, pcm) -> Any:
    """The General project a system-opened chat should be hosted in, or None.

    Any workspace can host one; prefer the primary, then settle for the first
    workspace that has a General project. Keying on a workspace named
    "personal" meant the whole sync-conflict flow failed on installs whose
    workspaces are named anything else, and the same reasoning applies to the
    backup setup chat — both are opened by the app rather than by the user, so
    neither may depend on a workspace being called anything in particular.
    """
    project = next(
        (p for p in pcm.list_projects(config.primary_workspace()) if p.name == "General"),
        None,
    )
    if project is not None:
        return project
    for candidate in config.workspace_names():
        project = next(
            (p for p in pcm.list_projects(candidate) if p.name == "General"), None
        )
        if project is not None:
            return project
    return None


def _open_merge_chat(request: Request, branch: str) -> dict:
    """Open an interactive chat that resolves sync conflicts on ``branch``
    with the user. Returns {ok, chat_id, project_id} or {error}."""
    config = request.app.state.config
    pcm = request.app.state.project_chat_manager
    project = _host_general_project(config, pcm)
    if project is None:
        return {"error": "no General project in any workspace to host the merge chat"}

    from datetime import UTC, datetime
    from ciao.local_session import MERGE_PROMPT

    title = f"Resolve sync conflicts: {branch} {datetime.now(UTC).strftime('%Y-%m-%d %H:%M')}"
    prompt = MERGE_PROMPT.replace("{branch}", str(branch))

    chat = pcm.create_chat(
        project.project_id, title=title, model=config.claude_default_model
    )
    pcm.start_stream(chat.chat_id, prompt, _evidence_excluded=True)
    return {"ok": True, "chat_id": chat.chat_id, "project_id": project.project_id}


async def local_status(request: Request) -> JSONResponse:
    """Current workspace git state: git_repo, branch (may be null), dirty."""
    mgr = _local_manager(request)
    if mgr is None:
        return JSONResponse(
            {"error": "local session manager not initialised"}, status_code=500
        )
    status = dict(mgr.status())
    config = getattr(request.app.state, "config", None)
    status["restart_only"] = _restart_only(config)
    return JSONResponse(status)


async def local_handback(request: Request) -> JSONResponse:
    """Commit the session and sync the current branch with origin.

    Clean pull -> pushed directly. Conflict -> an interactive resolution chat
    is opened in Ciaobot. Never creates or switches branches.
    """
    mgr = _local_manager(request)
    if mgr is None:
        return JSONResponse(
            {"error": "local session manager not initialised"}, status_code=500
        )
    branch = mgr.branch
    if branch is None:
        return JSONResponse(
            {"ok": False, "error": "workspace is not a git repository (or is on a detached HEAD)"},
            status_code=400,
        )

    confirm_warnings = False
    try:
        body = await request.json()
        confirm_warnings = bool(body.get("confirm_warnings", False))
    except ValueError:
        pass

    preflight = await mgr.preflight()
    if preflight["blockers"]:
        return JSONResponse(
            {"ok": False, "error": "Blocked by secrets check", "blockers": preflight["blockers"]},
            status_code=400
        )
    if preflight["warnings"] and not confirm_warnings:
        return JSONResponse(
            {"ok": False, "error": "Warnings exist, require confirmation", "warnings": preflight["warnings"]},
            status_code=400
        )

    result = await mgr.commit_and_sync()
    if not result.get("ok"):
        return JSONResponse(result, status_code=400)
    if result.get("merged"):
        return JSONResponse(result)
    # Conflict: hand off to an interactive resolution chat.
    merge = _open_merge_chat(request, result.get("branch") or branch)
    return JSONResponse({**result, "merge": merge})


# ── Unattended memory backup (ciao/backup_service) ──
#
# Three routes over ONE service instance — the same object the five-minute loop
# holds, so a manual run and a scheduled tick cannot overlap and cannot report
# differently. Each is session-protected like every other /api route; the
# service itself refuses to run on a Mac that is not the host, and says so in
# the status rather than backing up where the host already does.


def _backup_service(request: Request):
    return getattr(request.app.state, "backup_service", None)


async def local_backup_status(request: Request) -> JSONResponse:
    """What the backup service knows: state, scope, and the last success.

    Always 200 — a data root with no remote is a state this endpoint reports,
    not a failure of the endpoint. Read-only: it never stages, commits or
    pushes.
    """
    service = _backup_service(request)
    if service is None:
        return JSONResponse(
            {"error": "backup service not initialised"}, status_code=500
        )
    return JSONResponse((await service.status()).as_dict())


async def local_backup_settings(request: Request) -> JSONResponse:
    """Turn the backup off/on, or pause/resume it. Persists across a restart.

    Body: ``{"enabled": bool}``, ``{"paused": bool}``, or both. An empty body is
    a 400 rather than a silent no-op, so a caller that meant to pause cannot
    read "200" as "paused".
    """
    service = _backup_service(request)
    if service is None:
        return JSONResponse(
            {"error": "backup service not initialised"}, status_code=500
        )
    try:
        body = await request.json()
    except (json.JSONDecodeError, ValueError):
        body = None
    if not isinstance(body, dict):
        return JSONResponse(
            {"error": "send a JSON object with 'enabled' and/or 'paused'"},
            status_code=400,
        )
    unknown = sorted(set(body) - {"enabled", "paused"})
    if unknown or not body:
        return JSONResponse(
            {"error": f"expected 'enabled' and/or 'paused'; got {unknown or 'nothing'}"},
            status_code=400,
        )
    if any(not isinstance(value, bool) for value in body.values()):
        return JSONResponse(
            {"error": "'enabled' and 'paused' must be booleans"}, status_code=400
        )
    service.set_flags(
        enabled=body.get("enabled"),
        paused=body.get("paused"),
    )
    return JSONResponse((await service.status()).as_dict())


async def local_backup_run(request: Request) -> JSONResponse:
    """Back up now, through the same serialized path the five-minute loop uses.

    200 when the run left the repository in a state that needs nothing from the
    caller (``ready``, ``pending``, ``paused``), and 400 when it could not do
    its job — no repository, no remote, a refused credential, an unreachable
    remote. The body is the same status object either way, so the reason is in
    the response rather than only in a log line.
    """
    service = _backup_service(request)
    if service is None:
        return JSONResponse(
            {"error": "backup service not initialised"}, status_code=500
        )
    status = await service.run_backup(source="manual")
    settled = status.state in {
        backup_service.STATE_READY,
        backup_service.STATE_PENDING,
        backup_service.STATE_PAUSED,
    }
    return JSONResponse(status.as_dict(), status_code=200 if settled else 400)


async def local_backup_setup_prompt(request: Request) -> JSONResponse:
    """The canonical setup prompt, plus the context it was rendered from.

    One prompt, two actions: this is what a Settings surface copies, and the
    exact same text is what ``POST /api/local/backup/setup-chat`` dispatches.
    Returning the context beside it is what lets a UI show "backing up
    /path/to/data" without parsing prose out of a prompt.

    Cheap and entirely local — every fact is a configuration read or a git
    read that never contacts the remote — so a Settings page may poll it and
    readiness still comes from ``GET /api/local/backup`` alone.
    """
    service = _backup_service(request)
    if service is None:
        return JSONResponse(
            {"error": "backup service not initialised"}, status_code=500
        )
    config = request.app.state.config
    context = await asyncio.to_thread(backup_service.setup_context, config)
    return JSONResponse(
        {
            "context": context,
            "prompt": backup_service.render_setup_prompt(config, context),
        }
    )


async def local_backup_setup_chat(request: Request) -> JSONResponse:
    """Open (or re-enter) a setup chat and send the prompt into it.

    Sends, never drafts: the whole point of the in-app action is that the
    owner does not have to copy, paste, and press enter, so this returns once
    the prompt is on its way to the provider.

    Idempotent on purpose. A retry after a dropped response, a double tap, or
    a reload mid-setup all land here, and each would otherwise spawn another
    agent working the same repository at the same time. A live setup chat is
    found by its stable title and re-entered instead; only a chat the owner
    archived (or deleted) is replaced. The prompt is not re-sent into a chat
    that already has it — that would queue a second identical turn.

    Readiness is not decided here. The chat does the work, the service
    re-reads the repository's real state, and ``GET /api/local/backup``
    reports what it finds — which is also how an external agent's setup is
    detected. A guided setup that verifies turns the service on, unless the
    owner has paused it.
    """
    service = _backup_service(request)
    if service is None:
        return JSONResponse(
            {"error": "backup service not initialised"}, status_code=500
        )
    config = request.app.state.config
    pcm = request.app.state.project_chat_manager
    project = _host_general_project(config, pcm)
    if project is None:
        return JSONResponse(
            {"error": "no General project in any workspace to host the setup chat"},
            status_code=500,
        )

    live = next(
        (
            chat
            for chat in reversed(pcm.list_chats(project.project_id))
            if chat.title == backup_service.SETUP_CHAT_TITLE and not chat.archived
        ),
        None,
    )
    if live is not None:
        # Re-arming a live chat is harmless: the answer is owed until the
        # repository actually verifies, and a retry must not consume it.
        service.begin_guided_setup()
        return JSONResponse(
            {
                "ok": True,
                "chat_id": live.chat_id,
                "project_id": project.project_id,
                "reused": True,
            }
        )

    context = await asyncio.to_thread(backup_service.setup_context, config)
    # No model is pinned: the chat runs on the host workspace's own provider
    # and model, which is where the owner's configured agent already is. A
    # pinned Claude model would name a model the opencode backend does not
    # have, and setup is not the place to fail on that.
    chat = pcm.create_chat(
        project.project_id,
        title=backup_service.SETUP_CHAT_TITLE,
    )
    pcm.start_stream(chat.chat_id, backup_service.render_setup_prompt(config, context), _evidence_excluded=True)
    service.begin_guided_setup()
    return JSONResponse(
        {
            "ok": True,
            "chat_id": chat.chat_id,
            "project_id": project.project_id,
            "reused": False,
        }
    )


async def usage_stats_endpoint(request: Request) -> JSONResponse:
    """Usage statistics for one workspace: ``?workspace=<name>&range=7|30|90|365``.

    Computed by :mod:`ciao.usage_stats` from the stores that already exist.
    The registry facts are copied here on the event loop; the file reads run in
    a worker thread. Completed days are cached in memory, today is live.
    """
    from ciao import usage_stats

    config = request.app.state.config
    workspace = request.query_params.get("workspace", "").strip()
    owner = config.workspace(workspace)
    if owner is None:
        return JSONResponse(
            {"error": "workspace must name a registered workspace"}, status_code=400
        )
    try:
        range_days = usage_stats.parse_range(request.query_params.get("range"))
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    sources = usage_stats.snapshot_sources(
        config, request.app.state.project_chat_manager, workspace
    )
    def read() -> dict[str, Any]:
        now = datetime.now(UTC)
        data = usage_stats.compute_usage_stats(sources, range_days, now=now)
        receipts = managed_note_receipts(config, owner)
        dates = set(usage_stats.selected_days(now.astimezone().date(), range_days))
        data["managed_notes"] = {
            "user": None if receipts is None else sum(
                1 for item in receipts
                if item.application is not None and item.application.actor == "user"
                and item.reviewed_at is not None and item.reviewed_at.astimezone().date() in dates
            ),
        }
        return data

    data = await asyncio.to_thread(read)
    return JSONResponse(data)


# ── Operator-action housekeeping strip ───────────────────────────────────


def _housekeeping_context(request: Request) -> "operator_actions.DetectionContext":
    """Build the cheap detection context from the request's app state.

    The package-status fetcher is the cached one the app already owns (see
    ``make_cached_package_status`` in ``app.py``). An expired cache asks GitHub
    or runs a provider CLI, so callers detect in a worker thread. The schedule manager, when present, exposes the missed one-time
    reminders. ``provider_checks_fetcher`` is the cached, offline provider-CLI
    check (``provider_versions.make_cached_checks``); absent, the provider
    update tile stays silent.
    """
    from ciao import operator_actions

    config = request.app.state.config
    fetcher = getattr(request.app.state, "package_status_fetcher", None)
    provider = getattr(request.app.state, "provider_checks_fetcher", None)
    return operator_actions.DetectionContext(
        config=config,
        schedule_store=getattr(request.app.state, "schedule_manager", None),
        package_status=fetcher if callable(fetcher) else None,
        provider_checks=provider if callable(provider) else None,
    )


async def list_housekeeping(request: Request) -> JSONResponse:
    """Return every detectable operator action for the home strip.

    This is the detector pass. Each action carries ``run_label``, ``chat_label``
    and ``chat_prompt`` so the client can render the buttons it needs and seed
    a chat without a second round-trip.
    """
    from ciao import operator_actions

    context = _housekeeping_context(request)
    actions = await asyncio.to_thread(operator_actions.detect_actions, context)
    return JSONResponse({"actions": [action.as_dict() for action in actions]})


async def run_housekeeping_action(request: Request) -> JSONResponse:
    """Perform one action's mechanical work, then re-detect and return the list.

    Re-running detection in the same response is what keeps the client from
    rendering a stale strip: a condition that cleared is gone, and one that
    persists returns with its detail replaced by the failure. Unknown id is
    404, never 500.
    """
    from ciao import operator_actions

    action_id = request.path_params["action_id"]
    context = _housekeeping_context(request)
    try:
        result, summary = await operator_actions.run_action(action_id, context)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=404)
    except Exception as exc:  # noqa: BLE001 — a failed run is a tile, not a crash
        logger.exception("operator action %s failed", action_id)
        actions = await asyncio.to_thread(operator_actions.detect_actions, context)
        # The condition persisted, so the same id is still detected. Replace its
        # detail with the failure text so the client shows a failed tile rather
        # than silently re-offering the button as though nothing happened.
        failure = str(exc)
        return JSONResponse(
            {
                "ok": False,
                "action_id": action_id,
                "error": failure,
                "summary": f"Run failed: {failure}",
                "actions": [
                    action.as_dict()
                    if action.id != action_id
                    else {
                        **action.as_dict(),
                        "detail": f"Run failed: {failure}",
                    }
                    for action in actions
                ],
            }
        )
    actions = await asyncio.to_thread(operator_actions.detect_actions, context)
    return JSONResponse(
        {
            "ok": True,
            "action_id": action_id,
            "result": result,
            "summary": summary,
            "actions": [action.as_dict() for action in actions],
        }
    )


async def dismiss_housekeeping_action(request: Request) -> JSONResponse:
    """Record a "not now" for one action, then re-detect and return the list.

    Only ask-style and advisory actions (the GitHub star nudge, a provider
    update) accept a dismissal; it
    writes a suppression receipt so the tile stops surfacing for a while. The
    response shape mirrors ``run_housekeeping_action`` so the client re-renders
    the strip the same way. Unknown id is 404, never 500.
    """
    from ciao import operator_actions

    action_id = request.path_params["action_id"]
    context = _housekeeping_context(request)
    try:
        result, summary = operator_actions.dismiss_action(action_id, context)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=404)
    actions = await asyncio.to_thread(operator_actions.detect_actions, context)
    return JSONResponse(
        {
            "ok": True,
            "action_id": action_id,
            "result": result,
            "summary": summary,
            "actions": [action.as_dict() for action in actions],
        }
    )


async def addresses_endpoint(request: Request) -> JSONResponse:
    """Where other devices can open this engine, trusted HTTPS first.

    Session-protected: it enumerates LAN interfaces. URLs never carry a
    password or setup token; every device signs in on its own.
    """
    from ciao.network_addresses import (
        is_loopback_url,
        server_addresses,
        tailscale_serve_urls,
    )

    config = request.app.state.config
    port = int(getattr(config, "pwa_port", 8443) or 8443)
    entries: list[dict[str, object]] = []
    # Tailscale Serve's HTTPS name never appears on an interface, so it is
    # asked for directly.
    for url in await asyncio.to_thread(tailscale_serve_urls, port):
        entries.append(
            {
                "url": url,
                "kind": "trusted",
                "source": "tailscale",
                "secure": True,
                "loopback": False,
            }
        )
    urls = await asyncio.to_thread(server_addresses, port)
    for url in urls:
        if is_loopback_url(url):
            continue
        entries.append({"url": url, "kind": "lan", "secure": False, "loopback": False})
    for url in urls:
        if is_loopback_url(url):
            entries.append({"url": url, "kind": "loopback", "secure": False, "loopback": True})
    return JSONResponse({"port": port, "addresses": entries})
