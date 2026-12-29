"""Workspace artifact library, previews and lifecycle operations."""
from __future__ import annotations

import asyncio
from html import escape
from html.parser import HTMLParser
import logging
from typing import Any

from starlette.requests import Request
from starlette.responses import JSONResponse, Response

from ciao.artifacts import ArtifactConflict, ArtifactStore
from ciao.config import CiaoConfig
from ciao.file_kernel import QueueLockError
from ciao.schedules import ScheduleConflict, ScheduleEntry, ScheduleStoreCorrupt, compute_next_run
from ciao.web.artifact_bridge import inject_bridge
from ciao.web.memory_pass import is_memory_pass_project
from ciao.web.project_chats import ChatInfo, ChatPinConflictError, ProjectChatManager, RecoveryLifecycleConflict
from ciao.web.routes_api import (
    _ARTIFACT_CSP, _WORKSPACE_FILE_MAX_BYTES, _artifact_error_page,
    _workspace_archive_lock, _workspace_registry_claim,
)
from ciao.web.routes_helpers import _allowed_roots, _resolve_workspace_path
from ciao.workspaces import WorkspaceRegistryConflict

logger = logging.getLogger(__name__)


class _Conflict(Exception):
    pass


def _validate(body: dict, *, text: tuple[str, ...], flags: tuple[str, ...] = ()) -> None:
    for key, value in body.items():
        if key in text and isinstance(value, str):
            continue
        if key in flags and isinstance(value, bool):
            continue
        raise ValueError("Unexpected field or invalid value.")


def _source(config: CiaoConfig, workspace: str, path: str, title: str) -> str:
    if not path:
        return (
            '<!doctype html><meta charset="utf-8"><meta name="viewport" '
            'content="width=device-width, initial-scale=1">'
            '<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui;'
            'margin:8%;overflow-wrap:anywhere}</style>'
            f'<h1>{escape(title)}</h1><p>Open Chat to describe what you want to build here.</p>'
        )
    # Match the viewer's input resolution exactly, then enforce the destination
    # workspace separately. Viewer search roots alone provide no such boundary.
    candidate = _resolve_workspace_path(
        _allowed_roots(config), path.strip(), allow_fuzzy=not path.strip().startswith("/")
    )
    roots = [config.agent_root(workspace).resolve(), config.workspace_vault_root(workspace).resolve()]
    if (isinstance(candidate, Response) or candidate.suffix.lower() not in {".html", ".htm"}
            or not any(candidate.is_relative_to(root) for root in roots)):
        raise ValueError("Choose an HTML file in this workspace or its vault.")
    with candidate.open("rb") as stream:
        raw = stream.read(_WORKSPACE_FILE_MAX_BYTES + 1)
    if len(raw) > _WORKSPACE_FILE_MAX_BYTES:
        raise ValueError("HTML exceeds the preview size limit.")
    return raw.decode("utf-8", errors="replace")


class _StaticContent(HTMLParser):
    """Detect a script-only shell. CSP, not parsing, enforces the sandbox."""
    hidden = False
    visible = False

    def handle_starttag(self, tag: str, attrs: list) -> None:
        if tag in {"script", "style", "title", "head"}:
            self.hidden = True
        if tag in {"svg", "img"}:
            self.visible = True

    def handle_endtag(self, tag: str) -> None:
        if tag in {"script", "style", "title", "head"}:
            self.hidden = False

    def handle_data(self, data: str) -> None:
        if not self.hidden and data.strip():
            self.visible = True


def _preview(store: ArtifactStore, item: dict, thumbnail: bool) -> Response:
    html = store.render(item["id"])
    policy = _ARTIFACT_CSP
    if thumbnail:
        policy = policy.replace("sandbox allow-scripts", "sandbox").replace(
            "script-src 'unsafe-inline'", "script-src 'none'"
        )
        contents = _StaticContent()
        contents.feed(html)
        if not contents.visible:
            html = (
                '<style>:root{color-scheme:light dark}body{margin:6%;font:26px/1.4 system-ui;'
                'overflow-wrap:anywhere}</style>'
                f'<h1>{escape(item["title"])}</h1><p>{escape(item["summary"])}</p>'
            )
    else:
        html = inject_bridge(html)
    return Response(html, media_type="text/html", headers={
        "Content-Security-Policy": policy, "X-Frame-Options": "SAMEORIGIN",
        "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer",
    })


class _Library:
    def __init__(self, request: Request, workspace: str):
        state = request.app.state
        self.config = state.config
        if not workspace or workspace not in self.config.workspace_names():
            raise ValueError("Select a registered workspace.")
        self.workspace = workspace
        self.pcm: ProjectChatManager = state.project_chat_manager
        self.manager = getattr(state, "schedule_manager", None)
        self.vault = self.config.workspace_vault_root(workspace)
        self.store = ArtifactStore(self.vault)
        self.key = request.path_params.get("artifact_id", "")
        self.links: dict[str, list[ScheduleEntry]] = {}

    def schedules(self) -> None:
        self.links.clear()
        if self.manager is not None:
            for entry, _ in self.manager.snapshot():
                if entry.artifact_id and entry.workspace == self.workspace:
                    self.links.setdefault(entry.artifact_id, []).append(entry)

    def public(self, item: dict) -> dict:
        folder = self.vault / item["folder"]
        if folder.is_relative_to(self.config.workspace_root):
            folder = folder.relative_to(self.config.workspace_root)
        return {**item, "folder": str(folder), "schedules": [
            {"id": s.schedule_id, "name": s.title or s.frequency,
             "enabled": s.enabled, "last_checked": s.last_dispatched_at,
             "next_run": due.isoformat() if s.enabled and (due := compute_next_run(s)) else None,
             "last_chat_id": s.last_run_chat_id, "status": s.last_status}
            for s in self.links.get(item["id"], [])
        ]}

    def project(self, project_id: str) -> Any:
        project = (self.pcm.get_project(project_id) if project_id
                   else self.pcm.find_project("General", self.workspace))
        if not project or project.workspace != self.workspace or is_memory_pass_project(project):
            raise ValueError("Select an available project in this workspace.")
        return project

    def usable_origin(self, chat: ChatInfo, project_id: str) -> bool:
        project = self.pcm.get_project(chat.project_id)
        return bool(
            project and project.workspace == self.workspace and not is_memory_pass_project(project)
            and (not project_id or chat.project_id == project_id)
            and not chat.archived and not chat.artifact_id and not chat.schedule_id
            and not chat.schedule_artifact_id and self.pcm.is_session_local(chat)
        )

    async def create(self, body: dict) -> dict:
        _validate(body, text=("workspace", "title", "path", "origin_chat_id", "project_id"),
                  flags=("saved",))
        title = body.get("title", "").strip()
        if not title:
            raise ValueError("Enter an artifact title.")
        project_id = body.get("project_id", "")
        if project_id:
            self.project(project_id)
        origin = body.get("origin_chat_id", "")
        use_origin = False
        if origin:
            chat = self.pcm.get_chat(origin)
            if not chat:
                raise ValueError("Unknown source chat.")
            self.project(chat.project_id)
            use_origin = bool(body.get("path")) and self.usable_origin(chat, project_id)
        html = await asyncio.to_thread(_source, self.config, self.workspace, body.get("path", ""), title)
        return await asyncio.to_thread(
            self.store.create, title, html, saved=body.get("saved", True),
            project_id=project_id, origin_chat_id=origin, use_origin_chat=use_origin,
        )

    def chats(self) -> list[ChatInfo]:
        runs = set(self.pcm.artifact_run_chat_ids(self.workspace, self.key))
        return [
            chat for chat in self.pcm.list_chats(active_only=True)
            if (chat.artifact_id == self.key or chat.chat_id in runs)
            and (project := self.pcm.get_project(chat.project_id))
            and project.workspace == self.workspace
        ]

    async def discussion(self, item: dict) -> dict[str, str]:
        if item["archived"]:
            raise _Conflict("Restore this artifact before opening a chat.")
        path = (self.vault.resolve() / item["folder"] / "index.html").as_posix()
        # A shared source is a navigation target only. Ownership stays on the
        # dedicated chat's artifact_id; the client selects the pin by revision.
        if item["chat_id"] and item["chat_id"] == item["origin_chat_id"]:
            origin = self.pcm.get_chat(item["chat_id"])
            if origin and self.usable_origin(origin, item["project_id"]):
                return {"chat_id": origin.chat_id, "path": path}
        project = self.project(item["project_id"])
        chat = next((c for c in self.chats() if c.artifact_id == self.key and not c.schedule_id
                     and c.project_id == project.project_id), None)
        if not chat:
            chat = self.pcm.create_chat(project.project_id, title=item["title"],
                                        _artifact_id=self.key, _initial_pin=path)
        if item["chat_id"] != chat.chat_id:
            await asyncio.to_thread(self.store.update, self.key, chat_id=chat.chat_id)
        return {"chat_id": chat.chat_id, "path": path}

    def source_pin_revision(self, item: dict) -> int | None:
        if not item["origin_chat_id"]:
            return None
        chat = self.pcm.get_chat(item["origin_chat_id"])
        if not chat or not self.usable_origin(chat, ""):
            return None
        # A project relink can leave the original pin behind. Deletion also
        # retires active paths left stale by an earlier archive.
        root = self.vault.resolve() / "Artifacts"
        areas = ("active", "archived") if item["archived"] else ("active",)
        if any(chat.pinned_file_path == (root / area / self.key / "index.html").as_posix()
               for area in areas):
            return chat.pin_revision
        return None

    def clear_source_pin(self, item: dict, revision: int | None) -> None:
        if revision is None or self.source_pin_revision(item) != revision:
            return
        try:
            self.pcm.set_chat_pin(item["origin_chat_id"], "", expected_revision=revision)
        except ChatPinConflictError:
            pass  # A newer selection wins, even if it returned to the same path.

    async def archive(self, item: dict) -> dict:
        revision = self.source_pin_revision(item)
        chats = self.chats()
        busy = set(self.pcm.workspace_busy_chat_ids(self.workspace))
        if any(c.chat_id in busy for c in chats):
            raise _Conflict("Wait for the active artifact chat or refresh to finish.")
        # The move commits the archive last. On interruption, retry skips
        # finished chats and the schedule store remembers the original pauses.
        try:
            # A one-shot can outlive its removed schedule row. The manager
            # still owns the running task and checks it before pausing.
            if self.manager is not None:
                self.manager.pause_artifact(self.workspace, self.key)
            for chat in chats:
                project = self.pcm.get_project(chat.project_id)
                outcome = await self.pcm.archive_chat(chat.chat_id)
                if outcome is not None:
                    await self.pcm.run_archive_postprocess(chat.chat_id, outcome, chat, project)
            shared = item["chat_id"] == item["origin_chat_id"]
            archived = await asyncio.to_thread(self.store.update, self.key, archived=True, saved=False,
                                               chat_id=item["chat_id"] if shared else "")
            self.clear_source_pin(item, revision)
            return archived
        except (OSError, RecoveryLifecycleConflict, QueueLockError) as exc:
            raise _Conflict("Archive interrupted. Some chats may be archived and schedules paused. "
                            "Retry Archive to finish.") from exc

    async def change(self, item: dict, body: dict) -> dict:
        _validate(body, text=("title", "project_id"), flags=("saved", "archived", "resume_schedules"))
        if "archived" in body:
            if set(body) - {"archived", "resume_schedules"}:
                raise ValueError("Change archive status separately.")
            if body["archived"]:
                return item if item["archived"] else await self.archive(item)
            paused = any(s.artifact_paused for s in self.links.get(self.key, []))
            if not item["archived"] and not paused:
                return item
            if body.get("resume_schedules"):
                self.project(item["project_id"])
            restored = (await asyncio.to_thread(self.store.update, self.key, archived=False)
                        if item["archived"] else item)
            if self.manager is not None and paused:
                try:
                    self.manager.resume_artifact(self.workspace, self.key, resume=body.get("resume_schedules", False))
                except OSError as exc:
                    # Keep Restore available if the schedule store could not commit.
                    if item["archived"]:
                        await asyncio.to_thread(self.store.update, self.key, archived=True)
                    raise _Conflict("Could not restore schedules. Retry Restore.") from exc
            return restored
        if not body or "resume_schedules" in body or item["archived"]:
            raise ValueError("Choose an editable field on an active artifact.")
        if body.get("project_id"):
            self.project(body["project_id"])
        if "project_id" in body and body["project_id"] != item["project_id"]:
            if any(entry.enabled for entry in self.links.get(self.key, [])):
                raise _Conflict("Pause this artifact’s schedules before changing its project.")
            if self.manager is not None and self.manager.artifact_busy(self.workspace, self.key):
                raise _Conflict("Wait for the current refresh before changing projects.")
            body["chat_id"] = ""
        return await asyncio.to_thread(self.store.update, self.key, **body)

    async def handle(self, request: Request, body: dict) -> Response:
        method = request.method
        action = request.url.path.rstrip("/").rsplit("/", 1)[-1] if self.key else ""
        if not self.key and method == "POST":
            return JSONResponse(self.public(await self.create(body)), status_code=201)
        if not self.key:
            items = await asyncio.to_thread(self.store.list)
            if items:
                await asyncio.to_thread(self.schedules)
            return JSONResponse({"artifacts": [self.public(item) for item in items]})
        item = await asyncio.to_thread(self.store.get, self.key)
        if method in ("GET", "HEAD"):
            if action == "preview":
                return await asyncio.to_thread(_preview, self.store, item,
                                               request.query_params.get("thumbnail") == "1")
            if action == "history":
                return JSONResponse({"history": await asyncio.to_thread(self.store.history, self.key)})
        self.schedules()
        if method == "POST" and action == "chat":
            return JSONResponse(await self.discussion(item))
        if method == "POST" and action == "restore":
            _validate(body, text=("revision", "expected_revision"))
            if item["archived"] or not body.get("revision") or not body.get("expected_revision"):
                raise ValueError("Choose an active artifact, a revision and the current revision.")
            item = await asyncio.to_thread(self.store.restore, self.key, body["revision"],
                                           expected_revision=body["expected_revision"])
        if method == "PATCH":
            item = await self.change(item, body)
            self.schedules()
        if method == "DELETE":
            if not item["archived"] or request.query_params.get("confirm") != self.key:
                raise _Conflict("Archive the artifact first and confirm its ID.")
            if self.links.get(self.key):
                raise _Conflict("Remove the linked schedules in Automations first.")
            revision = self.source_pin_revision(item)
            await asyncio.to_thread(self.store.delete, self.key)
            self.clear_source_pin(item, revision)
            return JSONResponse({"ok": True})
        return JSONResponse(self.public(item))


async def artifact_endpoint(request: Request) -> Response:
    try:
        body = {}
        if request.method in {"POST", "PATCH"} and await request.body():
            body = await request.json()
            if not isinstance(body, dict):
                raise ValueError("Expected an object.")
        workspace = request.query_params.get("workspace", body.get("workspace", ""))
        if not isinstance(workspace, str) or body.get("workspace", workspace) != workspace:
            raise ValueError("Workspace mismatch.")
        if request.method in {"GET", "HEAD"}:
            return await _Library(request, workspace).handle(request, body)
        async with _workspace_archive_lock(request), _workspace_registry_claim(request.app.state.config):
            return await _Library(request, workspace).handle(request, body)
    except FileNotFoundError:
        message, status = "Artifact, source file or revision not found.", 404
    except QueueLockError:
        message, status = "Artifact storage is busy. Try again.", 409
    except ScheduleStoreCorrupt:
        message, status = "Schedules are unreadable. Check Automations before changing this artifact.", 503
    except (WorkspaceRegistryConflict, RecoveryLifecycleConflict, _Conflict, ScheduleConflict, ArtifactConflict) as exc:
        message, status = str(exc), 409
    except UnicodeError:
        message, status = "Invalid text encoding.", 400
    except ValueError as exc:
        message, status = str(exc), 400
    except OSError:
        logger.exception("Artifact storage operation failed")
        message, status = "Could not access artifact files. Refresh and check storage.", 500
    if request.url.path.endswith("/preview"):
        return _artifact_error_page(status, message)
    return JSONResponse({"error": message}, status_code=status)
