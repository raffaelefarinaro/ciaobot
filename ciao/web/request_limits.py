"""Bound and replay HTTP API request bodies before route handlers run."""

from __future__ import annotations

import tempfile
from typing import Any

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Match

from ciao.jsonio import json_nesting_exceeds, loads_untrusted
from ciao.web.auth import _setup_finish_refusal

DEFAULT_BODY_LIMIT = 1024 * 1024
UPLOAD_BODY_LIMIT = 512 * 1024 * 1024 + 1024 * 1024
IMAGE_BODY_LIMIT = 100 * 10 * 1024 * 1024 + 1024 * 1024
SKILL_IMPORT_BODY_LIMIT = 10 * 1024 * 1024
WORKSPACE_WRITE_BODY_LIMIT = 13 * 1024 * 1024
# A read-only batch of up to 50 mention strings of at most 4 KiB each, JSON-escaped.
FILE_MENTION_BODY_LIMIT = 32 * 1024
SPOOL_MEMORY_LIMIT = 1024 * 1024
REPLAY_CHUNK_SIZE = 64 * 1024


def _route_limit(app: Any, scope: dict[str, Any]) -> tuple[int, str]:
    """The body cap and policy for the route ``scope`` resolves to.

    Every body whose policy is not a multipart one is depth-scanned for JSON
    nesting. A route that takes a raw binary body would need a policy of its
    own here: stray bracket bytes in random data exceed the depth limit more
    often the longer the body (rarely at a few KB, most bodies at 1 MiB), so
    scanning them would refuse ordinary uploads. No route does today.
    """
    path = scope.get("path", "")
    method = scope.get("method", "").upper()
    if not path.startswith("/api/"):
        return 0, ""
    current = app
    routes = getattr(getattr(current, "router", None), "routes", None)
    while routes is None and hasattr(current, "app"):
        current = current.app
        routes = getattr(getattr(current, "router", None), "routes", None)
        if routes is None:
            routes = getattr(current, "routes", None)
    if routes is None:
        return DEFAULT_BODY_LIMIT, ""
    for route in routes:
        match, _child_scope = route.matches(scope)
        if match is Match.FULL:
            route_path = getattr(route, "path", "")
            if method == "POST" and route_path == "/api/chats/{chat_id}/attachments":
                return UPLOAD_BODY_LIMIT, "multipart_only"
            if method == "POST" and route_path == "/api/chats/{chat_id}/images":
                return IMAGE_BODY_LIMIT, "multipart_only"
            if method == "POST" and route_path == "/api/workspace-file":
                return WORKSPACE_WRITE_BODY_LIMIT, ""
            if method == "POST" and route_path == "/api/skills/import":
                return SKILL_IMPORT_BODY_LIMIT, "skill_import"
            if method == "POST" and route_path == "/api/local/server-recovery/restore":
                return UPLOAD_BODY_LIMIT, "multipart_only"
            if method == "POST" and route_path == "/api/chats/{chat_id}/file-paths/resolve":
                return FILE_MENTION_BODY_LIMIT, ""
            return DEFAULT_BODY_LIMIT, ""
    return DEFAULT_BODY_LIMIT, ""


class ApiRequestBodyLimitMiddleware:
    """Buffer one bounded API body to a spooled file before dispatch."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        limit, policy = _route_limit(self.app, scope)
        if not limit:
            await self.app(scope, receive, send)
            return
        if scope.get("path") == "/api/setup/finish" and scope.get("method", "").upper() == "POST":
            refusal = _setup_finish_refusal(Request(scope))
            if refusal is not None:
                await refusal(scope, receive, send)
                return
        headers = {key.lower(): value for key, value in scope.get("headers", [])}
        content_length = headers.get(b"content-length")
        if content_length is not None:
            try:
                declared = int(content_length)
            except ValueError:
                declared = -1
            if declared < 0 or declared > limit:
                await self._reject(scope, receive, send, policy)
                return

        spool = tempfile.SpooledTemporaryFile(max_size=SPOOL_MEMORY_LIMIT, mode="w+b")
        size = 0
        try:
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                if message["type"] != "http.request":
                    continue
                chunk = message.get("body", b"")
                size += len(chunk)
                if size > limit:
                    await self._reject(scope, receive, send, policy)
                    return
                spool.write(chunk)
                if not message.get("more_body", False):
                    break

            media_type = headers.get(b"content-type", b"").split(b";", 1)[0].strip().lower()
            # Handlers read the body with `request.json()` whatever the declared
            # type, so every body is checked for deep nesting unless its route
            # parses multipart (`request.form()`). The route decides, never the
            # caller's Content-Type: a body labelled multipart on a JSON route
            # is still JSON to its handler. Only a body declared as JSON must
            # also parse. The PWA labels every request JSON, bodiless GETs
            # included, so an empty body is no body rather than malformed JSON.
            if size and policy not in ("multipart_only", "skill_import"):
                spool.seek(0)
                raw = spool.read()
                try:
                    if media_type == b"application/json" or media_type.endswith(b"+json"):
                        loads_untrusted(raw)
                    elif json_nesting_exceeds(raw):
                        raise ValueError("nested too deeply")
                except ValueError:
                    await JSONResponse({"error": "bad json"}, status_code=400)(scope, receive, send)
                    return

            # Non-JSON bodies need the same rewind as parsed JSON bodies before
            # a handler starts consuming the replay stream.
            spool.seek(0)
            terminal_delivered = False

            async def replay() -> dict[str, Any]:
                nonlocal terminal_delivered
                if terminal_delivered:
                    message: dict[str, Any] = await receive()
                    return message
                data = spool.read(REPLAY_CHUNK_SIZE)
                more_body = spool.tell() < size
                terminal_delivered = not more_body
                return {"type": "http.request", "body": data, "more_body": more_body}

            await self.app(scope, replay, send)
        finally:
            spool.close()

    @staticmethod
    async def _reject(scope: dict[str, Any], receive: Any, send: Any, policy: str) -> None:
        if policy == "skill_import":
            response = JSONResponse(
                {"ok": False, "error": "Zip too large (max 10 MB)."},
                status_code=400,
            )
        else:
            response = JSONResponse({"error": "request body too large"}, status_code=413)
        await response(scope, receive, send)
