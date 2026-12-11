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
from ciao.web.auth import is_loopback_client

MAX_BODY_BYTES = 1_048_576
logger = logging.getLogger(__name__)
_bearer: contextvars.ContextVar[str] = contextvars.ContextVar("mcp_bearer", default="")
_MCP_DESCRIPTIONS = {
    "task_delete": (
        "Prepare a signed Ciaobot confirmation for permanent task deletion when the person asks. "
        "Use the task id and current revision from task_get, then share the returned href. "
        "This tool does not delete the task. The person must confirm deletion in Ciaobot."
    ),
    "task_action": (
        "Complete an ordinary task when the person explicitly says it is done. Use "
        'action="complete", the revision from task_get, and the person’s reason. '
        "Linked or delegated tasks require board approval: share task_get's href to the signed-in task editor. "
        "For other field edits use task_update."
    ),
}
# Claude Code defers MCP tools behind its tool search; a tool whose `_meta` carries
# `anthropic/alwaysLoad` loads upfront. Keep this set tiny: each upfront tool costs
# context on every turn. `chat_needs_action` is here because the agent has to reach for
# it when it would otherwise only paste a command the user must run; deferred, it is
# easy to forget. Other providers ignore the key.
_ALWAYS_LOAD_TOOLS = frozenset({"chat_needs_action"})
_ALWAYS_LOAD_META = {"anthropic/alwaysLoad": True}


def make_manager(service: Any) -> StreamableHTTPSessionManager:
    server: Server[Any, Any] = Server("ciaobot")

    async def list_tools(_request: types.ListToolsRequest) -> types.ServerResult:
        from mcp.shared.exceptions import McpError
        token = _bearer.get()
        access = await service.registry.verify_token(token)
        if access is None or "ciaobot" not in access.scopes:
            raise McpError(types.ErrorData(code=types.INVALID_REQUEST, message="Request rejected."))
        try:
            tools = []
            for operation in service.operation_table.values():
                tool = service.tool_for(operation)
                tools.append(types.Tool(
                    name=tool.name, description=_MCP_DESCRIPTIONS.get(tool.name, tool.description),
                    inputSchema=tool.parameters, annotations=tool.annotations,
                    _meta=dict(_ALWAYS_LOAD_META) if tool.name in _ALWAYS_LOAD_TOOLS else None,
                ))
            return types.ServerResult(types.ListToolsResult(tools=tools))
        except McpError:
            raise
        except Exception:
            raise McpError(types.ErrorData(code=types.INTERNAL_ERROR, message="Tool discovery failed.")) from None

    async def call_tool(request: types.CallToolRequest) -> types.ServerResult:
        from mcp.shared.exceptions import McpError
        token = _bearer.get()
        name = request.params.name
        if name not in service.operation_table:
            raise McpError(types.ErrorData(code=types.INVALID_PARAMS, message="Unknown tool."))
        status, result = await AgentDispatcher(service).dispatch(
            token, name, request.params.arguments or {}
        )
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
        access = await service.registry.verify_token(token) if token else None
        if access is None or "ciaobot" not in access.scopes:
            if presented and service.registry.note_rejected(presented):
                # A request between turns invalidates discovery reuse until
                # a fresh list succeeds or the next turn starts a new process.
                logger.info("Refused a managed agent request with no current turn grant.")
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
                # The SDK logs parsed notifications at DEBUG. This stateless
                # endpoint needs only initialized, with no caller metadata.
                if (raw.get("method") != "notifications/initialized"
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
