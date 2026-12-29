"""Server health snapshot endpoint (``GET /api/server/health``)."""

from __future__ import annotations

import logging

from starlette.requests import Request
from starlette.responses import JSONResponse

from ciao.server_health import snapshot

logger = logging.getLogger(__name__)


async def server_health_endpoint(request: Request) -> JSONResponse:
    """Return redacted metrics, checks, recent events and stable alert codes."""
    try:
        payload = await snapshot(request.app.state)
    except Exception:  # noqa: BLE001 — never expose probe internals to the browser
        logger.exception("Server health snapshot failed")
        return JSONResponse(
            {"error": "Server health unavailable"},
            status_code=500,
            headers={"Cache-Control": "no-store"},
        )
    return JSONResponse(payload, headers={"Cache-Control": "no-store"})
