from __future__ import annotations

import re
from pathlib import Path


# Browser-only or internal routes that intentionally don't have a curl recipe
# in PWA_API.md → Agent recipes. Each entry needs a one-line reason so future
# contributors can decide whether their new route really belongs here.
BROWSER_OR_INTERNAL_ROUTES: dict[str, str] = {
    "/api/openusage": "Owner opt-in and selection for shared Home and Usage views.",
    "/api/mac/management": "signed-in owner controls for the connected Mac",
    "/api/mac/management/native": "host-only native companion heartbeat and action results",
    "/api/server/alerts": "owner opt-in to device notifications from Server settings",
    "/api/local/server-recovery/backup": "explicit owner confirmation and private backup password",
    "/api/local/server-recovery/restore": "owner selects an encrypted archive and confirms separate recovery",
    "/api/package/linux-update": "operator confirmation or opt-in from Settings; never an agent deployment",
    "/api/artifacts": "The signed-in viewer imports files; agents use the managed artifact tool.",
    "/api/artifacts/{artifact_id}": "Home placement, archive and deletion are operator decisions.",
    "/api/artifacts/{artifact_id}/restore": "Only the operator can roll back a published revision.",
    "/api/artifacts/{artifact_id}/chat": "The operator opens the dedicated discussion.",
    "/api/memory/confirm-fact": "Only a person reviewing the Memory Map can attest that a fact is still true.",
    "/api/memory/managed-queue": "signed browser session stages and reviews proposals as the user; no agent verb",
    "/api/memory/proposal-decision": "Attended Queue reject/undo with an ephemeral receipt; agents do not receive the browser's undo receipt",
    "/api/memory/unsure": "Memory · Unsure row actions; the agent edits Workspace/Unsure.md itself, so it has no verb here",
    "/api/chats/search": "browser-only bounded read of saved chat text; workspace scoped and never agent initiated",
    "/api/tasks/{task_id}/order": "drag/menu reorder; signed session only, no agent verb, acts as the user",
    "/api/onboarding": "browser-only resumable lifecycle progress; signed session, no settings/readiness writes",
    "/api/onboarding/complete": "browser-only onboarding completion; signed session, no host actions",
    "/api/terminal/unlock": (
        "browser-only grant issue; signed session and exact origin/transport "
        "policy, no body and no secret, grant travels only in an HttpOnly cookie, "
        "never a command or path"
    ),
    "/api/welcome/open-folder": (
        "Home welcome card's Show in Finder; host-only (session + host_browser_request), "
        "opens the workspace root, takes no path"
    ),
    "/api/runtime-issues/dismiss": (
        "Home engine error notice's Dismiss; host-only (session + host_browser_request), "
        "stops counting errors logged so far and keeps the log"
    ),
    "/api/welcome/dismiss": (
        "Home welcome card's close control; deletes .runtime/welcome-pending for every device"
    ),
    "/api/host/terminal": (
        "browser Open/Run in Terminal button; host-only (session + loopback peer + "
        "loopback Host), takes an action id or a chat/project id, never a command or a path"
    ),
    "/api/chats/{chat_id}/file-paths/resolve": (
        "browser-only bounded completed-reply file discovery; signed session and origin, "
        "no file content/action or agent surface"
    ),
    "/api/auth": "browser login flow; the recipe's auth step covers this",
    "/api/auth/biometric/register": "native enrollment with the user's current password",
    "/api/auth/biometric/login": "native sign-in with a biometric-protected secret",
    "/api/auth/biometric/revoke": "native removal with a device-held revoke-only secret",
    "/api/auth/host-sign-in": (
        "browser login page 'Sign in on this computer'; loopback-only, opens a one-time "
        "sign-in tab on the host, returns no credential"
    ),
    "/api/auth/logout": "browser logout; clears the session cookie",
    "/api/chats/{chat_id}/actions/{action_id}/start": (
        "Needs-you card buttons (Sign in / Not now / Continue); signed session, browser-only. "
        "Agents raise actions with `request_action` but never start, dismiss or continue them"
    ),
    "/api/chats/{chat_id}/actions/{action_id}/dismiss": (
        "Needs-you card buttons (Sign in / Not now / Continue); signed session, browser-only. "
        "Agents raise actions with `request_action` but never start, dismiss or continue them"
    ),
    "/api/chats/{chat_id}/actions/{action_id}/continue": (
        "Needs-you card buttons (Sign in / Not now / Continue); signed session, browser-only. "
        "Agents raise actions with `request_action` but never start, dismiss or continue them"
    ),
    "/api/chats/{chat_id}/actions/{action_id}/answer": (
        "Needs-you input submission; signed browser session and matching Origin, no agent verb"
    ),
    "/api/auth/settings": "browser Settings auth form; enable/disable or change PWA password",
    "/api/setup/finish": "browser first-run setup handoff; writes local config and requests restart",
    "/api/setup/mkdir": "browser first-run setup folder picker; creates a local folder (bootstrap + localhost only)",
    "/api/workspace-move": "browser Settings move of the install workspace (loopback only); agents run `ciao workspace-move`",
    "/api/workspace-move/plan": "browser Settings dry run for the workspace move (loopback only); agents run `ciao workspace-move`",
    "/api/desktop-drop": "native app bridge; consumes a short-lived Finder-drop grant created outside HTTP",
    "/api/chats/{chat_id}/images": "browser image upload",
    "/api/chats/{chat_id}/attachments": "browser chat attachment upload",
    "/api/chats/{chat_id}/continue": "browser continuation of archived chat",
    "/api/chats/{chat_id}/prompt": "agents trigger prompts via ciao create-chat, not curl",
    "/api/chats/{chat_id}/compact": "browser Compact button beside the context meter; agents do not compact their own session",
    "/api/schedules": "agents create/edit schedules via the schedule_* MCP tools, not curl",
    "/api/schedule-drafts/{draft_id}/create": "only a signed-in browser operator may commit a proposal",
    "/api/schedules/{schedule_id}": "agents edit schedules via the schedule_* MCP tools, not curl",
    "/api/status": "internal status PATCH",
    "/api/settings/keyboard": "user-owned keyboard preferences are managed through Settings",
    "/api/settings/appearance": "user-owned appearance preferences are managed through Settings",
    "/api/push/subscribe": "browser push registration",
    "/api/push/unsubscribe": "browser push registration",
    "/api/admin/snapshot": "admin internal; deploy is the agent-callable wrapper",
    "/api/admin/drain": "update coordinator drain (loopback-only CLI)",
    "/api/admin/drain/cancel": "update coordinator drain (loopback-only CLI)",
    "/api/package/update": "browser update action; production engine updates through the signed one-line installer",
    "/api/workspace-health/fix": "browser Settings health Fix button; creates missing scaffold files and re-links skills",
    "/api/workspace-open": "browser file-viewer Open-in-default-app button; hidden and refused unless the PWA runs on the engine's own machine",
    "/api/workspaces": "browser workspaces list config",
    "/api/workspaces/{name}": "browser workspaces management endpoint",
    "/api/settings/providers/{provider}/{action}": "browser-only handoff to provider CLI login, verification, or logout",
    "/api/skills/import": "browser skills import; uploads validated zip",
}


STATE_CHANGING_METHODS = {"POST", "PATCH", "DELETE"}


def _parse_routes(app_source: str) -> list[tuple[str, frozenset[str]]]:
    """Return (path, methods) tuples for every explicit Route in app.py."""
    pattern = re.compile(
        r'Route\(\s*"([^"]+)"\s*,\s*[^,]+,\s*methods=\[([^\]]+)\]',
        re.MULTILINE,
    )
    out: list[tuple[str, frozenset[str]]] = []
    for match in pattern.finditer(app_source):
        path = match.group(1)
        methods = frozenset(
            m.strip().strip('"').strip("'") for m in match.group(2).split(",") if m.strip()
        )
        out.append((path, methods))
    return out


def test_pwa_api_documents_all_explicit_app_routes() -> None:
    repo = Path(__file__).resolve().parents[1]
    app_source = (repo / "ciao" / "web" / "app.py").read_text(encoding="utf-8")
    api_doc = (repo / "PWA_API.md").read_text(encoding="utf-8")

    route_paths = re.findall(r'(?:Route|WebSocketRoute)\("([^"]+)"', app_source)
    missing = [
        path
        for path in route_paths
        if path != "/{path:path}" and path not in api_doc
    ]

    assert missing == []


def test_managed_mcp_route_inventory_describes_denied_aliases() -> None:
    repo = Path(__file__).resolve().parents[1]
    source = (repo / "ciao" / "web" / "app.py").read_text(encoding="utf-8")
    docs = (repo / "PWA_API.md").read_text(encoding="utf-8")
    for path in ("/agent/mcp", "/agent/mcp/", "/agent/mcp/{path:path}"):
        assert f'Route("{path}", ManagedMcpEndpoint())' in source
        assert path in docs
    assert "Other methods at the exact path are 405" in docs
    assert "are 404, not aliases" in docs


def test_state_changing_routes_have_agent_recipe_or_allowlist() -> None:
    """Every POST/PATCH/DELETE /api/... route must either appear in
    PWA_API.md → "## Agent recipes" or be allowlisted in
    BROWSER_OR_INTERNAL_ROUTES above. This forces a recipe-or-justification
    decision for every new agent-relevant action."""
    repo = Path(__file__).resolve().parents[1]
    app_source = (repo / "ciao" / "web" / "app.py").read_text(encoding="utf-8")
    api_doc = (repo / "PWA_API.md").read_text(encoding="utf-8")

    # Slice the doc to the "## Agent recipes" section so a path mention
    # elsewhere (e.g. the routes table) doesn't satisfy the check.
    sections = re.split(r"^## ", api_doc, flags=re.MULTILINE)
    recipes_blob = ""
    for sec in sections:
        if sec.startswith("Agent recipes"):
            recipes_blob = sec
            break
    assert recipes_blob, "PWA_API.md is missing the '## Agent recipes' section"

    state_changing_paths: set[str] = set()
    for path, methods in _parse_routes(app_source):
        if not path.startswith("/api/"):
            continue
        if methods & STATE_CHANGING_METHODS:
            state_changing_paths.add(path)

    missing: list[str] = []
    for path in sorted(state_changing_paths):
        if path in BROWSER_OR_INTERNAL_ROUTES:
            continue
        # Match the route shape, not literal placeholder names. A curl
        # example writes `/api/projects/$PID/chats`, not the literal
        # `/api/projects/{project_id}/chats`. Split on `{name}` placeholders,
        # escape each literal segment, and rejoin with a non-slash wildcard.
        parts = re.split(r"\{[^}]+\}", path)
        pattern = r"[^/\s'\"`]+".join(re.escape(p) for p in parts)
        if re.search(pattern, recipes_blob):
            continue
        missing.append(path)

    assert missing == [], (
        "State-changing routes missing from PWA_API.md → Agent recipes "
        "(add a curl example or allowlist them in BROWSER_OR_INTERNAL_ROUTES "
        f"with a one-line reason): {missing}"
    )

    # The allowlist must not drift either: every entry must still correspond
    # to a real state-changing route, or it's stale and should be removed.
    stale = sorted(set(BROWSER_OR_INTERNAL_ROUTES) - state_changing_paths)
    assert stale == [], (
        "BROWSER_OR_INTERNAL_ROUTES has entries for routes that no longer "
        f"exist or are no longer state-changing: {stale}"
    )


def test_gws_integration_routes_are_gone() -> None:
    repo = Path(__file__).resolve().parents[1]
    app_source = (repo / "ciao" / "web" / "app.py").read_text(encoding="utf-8")

    route_paths = re.findall(r'(?:Route|WebSocketRoute)\("([^"]+)"', app_source)
    assert [path for path in route_paths if path.startswith("/api/integrations/gws")] == []
    assert "/api/chats/{chat_id}/actions/{action_id}/callback" not in route_paths
