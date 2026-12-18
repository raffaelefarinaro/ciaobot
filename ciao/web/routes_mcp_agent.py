"""Authenticated, bounded Streamable HTTP transport for managed agents."""
from __future__ import annotations

import contextvars
import json
import logging
from typing import Any

from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from mcp.server.transport_security import TransportSecuritySettings
from starlette.requests import Request
from starlette.responses import JSONResponse, PlainTextResponse
from starlette.types import Message, Receive, Scope, Send

from ciao.agent_surface import AgentDispatcher
from ciao.jsonio import loads_untrusted
from ciao.mcp_domains import domain_tools, resolve_call
from ciao.web.auth import is_loopback_client

MAX_BODY_BYTES = 1_048_576
logger = logging.getLogger(__name__)
_bearer: contextvars.ContextVar[str] = contextvars.ContextVar("mcp_bearer", default="")


def make_manager(service: Any) -> StreamableHTTPSessionManager:
    server: Server[Any, Any] = Server("ciaobot")

    async def list_tools(_request: types.ListToolsRequest) -> types.ServerResult:
        from mcp.shared.exceptions import McpError
        token = _bearer.get()
        access = await service.registry.verify_token(token)
        if access is None or "ciaobot" not in access.scopes:
            raise McpError(types.ErrorData(code=types.INVALID_REQUEST, message="Request rejected."))
        try:
            return types.ServerResult(types.ListToolsResult(tools=domain_tools(service, claims=access.claims)))
        except McpError:
            raise
        except Exception:
            raise McpError(types.ErrorData(code=types.INTERNAL_ERROR, message="Tool discovery failed.")) from None

    async def call_tool(request: types.CallToolRequest) -> types.ServerResult:
        from mcp.shared.exceptions import McpError
        token = _bearer.get()
        try:
            name, arguments = resolve_call(service, request.params.name, request.params.arguments or {})
        except ValueError:
            raise McpError(types.ErrorData(code=types.INVALID_PARAMS, message="Unknown tool or action.")) from None
        status, result = await AgentDispatcher(service).dispatch(token, name, arguments)
        if status == 500:
            raise McpError(types.ErrorData(code=types.INTERNAL_ERROR, message="Tool execution failed."))
        if status in (400, 401, 403, 404):
            raise McpError(types.ErrorData(code=types.INVALID_PARAMS, message="Tool request rejected."))
        return types.ServerResult(types.CallToolResult(
            content=[types.TextContent(type="text", text=json.dumps(result))],
            structuredContent=result,
            isError=result.get("ok") is False,
        ))

    server.request_handlers[types.ListToolsRequest] = list_tools
    server.request_handlers[types.CallToolRequest] = call_tool
    return StreamableHTTPSessionManager(
        app=server, stateless=True, json_response=True,
        security_settings=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )


class ManagedMcpEndpoint:
    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        request = Request(scope, receive)

        async def reject(status: int) -> None:
            await PlainTextResponse("Request rejected.", status_code=status)(scope, receive, send)

        if scope["path"] != "/agent/mcp":
            await reject(404)
            return
        if scope["method"] != "POST":
            await reject(405)
            return
        service = getattr(scope["app"].state, "mcp_service", None)
        manager = getattr(scope["app"].state, "mcp_manager", None)
        if service is None or service.control_plane is None or manager is None:
            await reject(503)
            return
        headers = scope["headers"]
        def values(name: bytes) -> list[bytes]:
            return [value for key, value in headers if key.lower() == name]

        host = f"127.0.0.1:{int(service.config.pwa_port)}".encode()
        origin = b"http://" + host
        if (not is_loopback_client(request) or values(b"host") != [host]
                or len(values(b"origin")) > 1
                or (values(b"origin") and values(b"origin") != [origin])
                or len(values(b"authorization")) != 1
                or len(values(b"content-length")) > 1):
            await reject(403)
            return
        auth = values(b"authorization")[0]
        try:
            text = auth.decode("ascii")
        except UnicodeDecodeError:
            await reject(401)
            return
        presented = text[7:].strip() if text.lower().startswith("bearer ") else ""
        # A provider process presents its fixed credential; it stands for the
        # grant of the turn that process runs now.
        token = service.registry.resolve(presented) if presented else ""
        between_turns = bool(presented and not token)
        access = await service.registry.verify_token(token) if token else None
        if access is None or "ciaobot" not in access.scopes:
            # A normally completed turn leaves discovery intact. Other
            # refusals of linked credentials still require fresh discovery.
            # Neither should send clients into OAuth for the engine's credential.
            if between_turns or (presented and service.registry.note_rejected(presented)):
                logger.info("Refused a managed agent request with no current turn grant.")
                await PlainTextResponse(
                    "Ciaobot tools require an active chat turn. No sign-in is needed.",
                    status_code=409 if between_turns else 403,
                )(scope, receive, send)
                return
            await reject(401)
            return
        lengths = values(b"content-length")
        if lengths:
            length = lengths[0]
            if not length or not length.isdigit():
                await reject(400)
                return
            if len(length) > 7 or int(length) > MAX_BODY_BYTES:
                await reject(413)
                return
        chunks: list[bytes] = []
        size = 0
        async for chunk in request.stream():
            size += len(chunk)
            if size > MAX_BODY_BYTES:
                await reject(413)
                return
            chunks.append(chunk)
        body = b"".join(chunks)
        raw: Any = None
        try:
            raw = loads_untrusted(body)
            if not isinstance(raw, dict):
                raise ValueError("Invalid frame")
            request_id = raw.get("id")
            if "id" in raw and (isinstance(request_id, bool) or not isinstance(request_id, (str, int))):
                raise ValueError("Invalid request ID")
            frame = types.JSONRPCMessage.model_validate(raw).root
            if isinstance(frame, types.JSONRPCRequest):
                types.ClientRequest.model_validate(frame.model_dump(by_alias=True, mode="json", exclude_none=True))
            elif isinstance(frame, types.JSONRPCNotification):
                # AGY disconnects its tools if the roots notification is refused.
                # Both notifications carry no data: never accept caller metadata
                # or workspace paths here (the SDK logs notifications at DEBUG).
                if (raw.get("method") not in ("notifications/initialized", "notifications/roots/list_changed")
                        or set(raw) - {"jsonrpc", "method", "params"}
                        or raw.get("params") not in (None, {})):
                    raise ValueError("Unsupported notification")
                types.ClientNotification.model_validate(frame.model_dump(by_alias=True, mode="json", exclude_none=True))
            else:
                raise ValueError("Unexpected frame")
        except ValueError:
            # SDK validation otherwise logs or returns the rejected input.
            if (isinstance(raw, dict) and raw.get("jsonrpc") == "2.0"
                    and isinstance(raw.get("method"), str)
                    and isinstance(raw.get("id"), (str, int))
                    and not isinstance(raw.get("id"), bool)):
                await JSONResponse({
                    "jsonrpc": "2.0", "id": raw["id"],
                    "error": {"code": types.INVALID_PARAMS, "message": "Invalid request parameters."},
                })(scope, receive, send)
            else:
                await reject(400)
            return
        sent = False
        async def replay() -> Message:
            nonlocal sent
            if not sent:
                sent = True
                return {"type": "http.request", "body": body, "more_body": False}
            return await receive()

        discovery = isinstance(frame, types.JSONRPCRequest) and frame.method == "tools/list"
        response_status = 0
        response_body = bytearray()

        async def send_response(message: Message) -> None:
            nonlocal response_status
            if discovery and message["type"] == "http.response.start":
                response_status = message["status"]
            if discovery and message["type"] == "http.response.body" and response_status == 200:
                response_body.extend(message.get("body", b""))
            await send(message)
            if (discovery and message["type"] == "http.response.body"
                    and not message.get("more_body", False) and response_status == 200):
                try:
                    response = json.loads(response_body)
                    if (isinstance(response, dict) and response.get("id") == request_id
                            and isinstance(response.get("result"), dict)
                            and isinstance(response["result"].get("tools"), list)):
                        service.registry.mark_discovered(presented, expected_token=token)
                except (ValueError, TypeError):
                    pass

        context = _bearer.set(token)
        try:
            await manager.handle_request(scope, replay, send_response)
        finally:
            _bearer.reset(context)
