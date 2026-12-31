"""Package status, changelog and update web API routes (``/api/package/*``).

The Linux supervisor owns cutover; the Mac app owns macOS updates.
"""

from __future__ import annotations

import asyncio

from starlette.requests import Request
from starlette.responses import JSONResponse

from ciao.config import RESTART_EXIT_CODE
from ciao.package_version import (
    package_changelog,
    package_status,
    update_package,
)


async def package_status_endpoint(request: Request) -> JSONResponse:
    """Return installed package version and best-effort update status."""
    fetcher = getattr(request.app.state, "package_status_fetcher", None)
    status = await asyncio.to_thread(fetcher if callable(fetcher) else package_status)
    updates = getattr(request.app.state, "linux_updates", None)
    if updates is not None:
        status = {**status, "linux_update": updates.status()}
    return JSONResponse(status, headers={"Cache-Control": "no-store"})


async def linux_update_endpoint(request: Request) -> JSONResponse:
    """Only accept a release confirmation or an explicit automatic-update preference."""
    updates = getattr(request.app.state, "linux_updates", None)
    if updates is None:
        return JSONResponse({"error": "Linux updates unavailable"}, status_code=409)
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse({"error": "Invalid JSON"}, status_code=400)
    if isinstance(body, dict) and len(body) == 1:
        if isinstance(body.get("automatic"), bool):
            # The supervisor may already be switching versions. A stale
            # Settings screen must not acknowledge a cancellation now.
            if updates.status()["phase"] == "restarting":
                return JSONResponse({"error": "Restart already in progress. Try again after reconnecting."}, status_code=409)
            try:
                updates.configure(body["automatic"])
            except (OSError, RuntimeError):
                return JSONResponse({"error": "Could not save update preference"}, status_code=503)
            return JSONResponse(updates.status())
        if isinstance(body.get("version"), str):
            if not await updates.start(body["version"]):
                return JSONResponse({"error": "Update unavailable or already running"}, status_code=409)
            return JSONResponse(updates.status(), status_code=202)
    return JSONResponse({"error": "Expected a version or automatic preference"}, status_code=400)


async def package_changelog_endpoint(request: Request) -> JSONResponse:
    """Return the commits between the installed and latest release for the update modal."""
    fetcher = getattr(request.app.state, "package_status_fetcher", None)
    status = await asyncio.to_thread(fetcher if callable(fetcher) else package_status)
    current = str(status.get("current_version") or "")
    latest = str(status.get("latest_version") or "")
    changelog = await asyncio.to_thread(
        package_changelog,
        current_version=current,
        latest_version=latest,
    )
    return JSONResponse(
        {
            "current_version": current,
            "latest_version": latest,
            "update_available": bool(status.get("update_available")),
            **changelog,
        }
    )


async def package_update_endpoint(request: Request) -> JSONResponse:
    """Return update guidance; packaged app updates are owned by Ciaobot.app."""
    res = await asyncio.to_thread(update_package)
    if res.get("ok"):
        async def _do_restart():
            await asyncio.sleep(2)
            fn = getattr(request.app.state, "request_restart", None)
            if callable(fn):
                fn(RESTART_EXIT_CODE)
            else:
                from ciao.signals import RestartRequested
                raise RestartRequested(RESTART_EXIT_CODE)

        asyncio.create_task(_do_restart())
        return JSONResponse(res)
    else:
        status_code = 400 if res.get("mode") in {"bundled_app", "editable", "installer", "unknown"} else 500
        return JSONResponse(res, status_code=status_code)
