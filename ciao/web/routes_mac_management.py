"""Routes for bounded Mac remote administration.

Two surfaces, both behind the normal signed session cookie:

* ``/api/mac/management`` is available to any signed-in client (including a
  phone connected to this Mac's engine).  It reads the latest native snapshot
  and queues one of the fixed actions.
* ``/api/mac/management/native`` is only for Ciaobot for Mac on this engine's
  host.  On top of the session it uses the existing ``host_browser_request``
  boundary (loopback peer, local Host, same-origin when present), so a remote
  client cannot report native state or consume the pending action directly.
"""

from __future__ import annotations

from starlette.requests import Request
from starlette.responses import JSONResponse

from ciao.mac_management import MacManagement

_HUB_ATTR = "mac_management_hub"
_NO_STORE = {"Cache-Control": "no-store"}


def _hub(request: Request) -> MacManagement:
    hub = getattr(request.app.state, _HUB_ATTR, None)
    if not isinstance(hub, MacManagement):
        hub = MacManagement()
        setattr(request.app.state, _HUB_ATTR, hub)
    return hub


async def mac_management_endpoint(request: Request) -> JSONResponse:
    """Signed-in client snapshot (GET) and fixed action request (POST)."""
    hub = _hub(request)
    if request.method == "GET":
        return JSONResponse(hub.client_snapshot(), headers=_NO_STORE)
    try:
        payload = await request.json()
    except ValueError:
        return JSONResponse(
            {"error": "bad json", "reason": "invalid_request"},
            status_code=400,
            headers=_NO_STORE,
        )
    status, body = hub.accept_action(payload)
    return JSONResponse(body, status_code=status, headers=_NO_STORE)


async def mac_management_native_endpoint(request: Request) -> JSONResponse:
    """Host-only heartbeat, snapshot report and action result from the Mac app."""
    # Imported here to avoid a module-import cycle with routes_api.
    from ciao.web.routes_api import host_browser_request

    if not host_browser_request(request):
        return JSONResponse(
            {
                "error": "Mac management is only available to Ciaobot for Mac on this host.",
                "reason": "not_on_host",
            },
            status_code=403,
            headers=_NO_STORE,
        )
    try:
        payload = await request.json()
    except ValueError:
        return JSONResponse(
            {"error": "bad json", "reason": "invalid_request"},
            status_code=400,
            headers=_NO_STORE,
        )
    status, body = _hub(request).native_exchange(payload)
    return JSONResponse(body, status_code=status, headers=_NO_STORE)
