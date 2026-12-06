"""``POST /agent/v1/{op}`` and ``GET /api/agent/status``: the agent CLI surface.

Bearer-authenticated by the agent session registry (not the PWA session cookie,
so ``AuthMiddleware`` leaves ``/agent/`` alone the way it left ``/mcp/``).
The service is read from ``request.app.state.mcp_service`` like the MCP status
routes do.
"""
from __future__ import annotations

import importlib.metadata

from starlette.requests import Request
from starlette.responses import JSONResponse

from ciao.agent_surface import AgentDispatcher
from ciao.jsonio import loads_untrusted
from ciao.web.auth import is_loopback_client

#: Upper bound on one agent request body. ``chat_handover``/``chat_fork`` with
#: carried history are the largest legitimate callers and stay far below this.
MAX_BODY_BYTES = 1_048_576


def _too_large() -> JSONResponse:
    return JSONResponse(
        {"ok": False, "error": {"code": "payload_too_large", "message": f"Request body exceeds {MAX_BODY_BYTES} bytes.", "retryable": False}},
        status_code=413,
    )


def _app_version() -> str:
    """The installed distribution version, or ``""`` when not importable."""
    try:
        return importlib.metadata.version("ciaobot")
    except importlib.metadata.PackageNotFoundError:
        return ""


async def agent_status_endpoint(request: Request) -> JSONResponse:
    """Status of the agent CLI surface, for the Settings → Agent CLI panel."""
    service = getattr(request.app.state, "mcp_service", None)
    if service is None:
        return JSONResponse(
            {"ready": False, "operations": [], "telemetry_path": "", "version": _app_version()}
        )
    operations = AgentDispatcher(service).operations()
    telemetry = getattr(service, "_telemetry_path", None)
    return JSONResponse({
        "ready": getattr(service, "control_plane", None) is not None,
        "operations": operations,
        "telemetry_path": str(telemetry) if telemetry is not None else "",
        "version": _app_version(),
    })


async def agent_dispatch_endpoint(request: Request) -> JSONResponse:
    service = getattr(request.app.state, "mcp_service", None)
    if service is None or getattr(service, "control_plane", None) is None:
        return JSONResponse(
            {"ok": False, "error": {"code": "unavailable", "message": "Ciaobot control plane is not ready.", "retryable": True}},
            status_code=503,
        )
    header = request.headers.get("authorization", "")
    token = header[7:].strip() if header.lower().startswith("bearer ") else ""
    op = str(request.path_params.get("op") or "")
    # Loopback-only: the only legitimate caller is the `ciao` CLI in a managed
    # provider shell on this machine (`agent_url` is hardcoded to 127.0.0.1),
    # so a token presented from anywhere else is rejected before it is even
    # checked — with the default 0.0.0.0 bind this route is reachable from the LAN,
    # and a leaked token must not become a remote control plane.
    if not is_loopback_client(request):
        return JSONResponse(
            {"ok": False, "error": {"code": "forbidden", "message": "The agent surface is only reachable from this machine.", "retryable": False}},
            status_code=403,
        )
    # Authenticate before touching the body: with the default 0.0.0.0 bind this route
    # is reachable from the LAN, and buffering an unauthenticated upload first
    # would let anyone fill memory before the 401. Then read the body in
    # bounded chunks; a control-plane call is a few hundred bytes, the largest
    # legitimate payload (a handover with visible history) well under the cap.
    if not token or await service.registry.verify_token(token) is None:
        return JSONResponse(
            {"ok": False, "error": {"code": "unauthorized", "message": "A valid Ciaobot agent token is required.", "retryable": False}},
            status_code=401,
        )
    operation = service.operation_table.get(op)
    if operation is not None and not operation.cli_exposed:
        return JSONResponse(
            {"ok": False, "error": {"code": "unknown_operation", "message": "Unknown Ciaobot operation.", "retryable": False}},
            status_code=404,
        )
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > MAX_BODY_BYTES:
        return _too_large()
    chunks: list[bytes] = []
    received = 0
    async for chunk in request.stream():
        received += len(chunk)
        if received > MAX_BODY_BYTES:
            return _too_large()
        chunks.append(chunk)
    body = b"".join(chunks)
    if body.strip():
        try:
            arguments = loads_untrusted(body)
        except ValueError:
            return JSONResponse(
                {"ok": False, "error": {"code": "invalid_request", "message": "Body must be a JSON object.", "retryable": False}},
                status_code=400,
            )
    else:
        arguments = {}
    status, envelope = await AgentDispatcher(service).dispatch(token, op, arguments)
    return JSONResponse(envelope, status_code=status)


async def mcp_usage_endpoint(request: Request) -> JSONResponse:
    service = getattr(request.app.state, "mcp_service", None)
    if service is None:
        return JSONResponse(
            {
                "total_calls": 0,
                "total_errors": 0,
                "tool_count": 0,
                "window": {
                    "scope": "lifetime",
                    "label": "No MCP telemetry recorded yet.",
                    "retained_records": 0,
                    "retained_since": "",
                    "rolled_up_calls": 0,
                    "max_records": 0,
                    "rotated_at": "",
                },
                "tools": [],
            }
        )
    return JSONResponse(service.usage())
