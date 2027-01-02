# Remote-client boundary audit (issue #546)

## Superseded: the client-origin model is gone

This audit recorded the boundary that the multi-device client relay needed: a
remote host's UI and API mirrored onto a second Mac through `node_proxy.py`,
split across two loopback origins (`localhost` for proxied content, `127.0.0.1`
for local device controls) with a `X-Ciao-Local-Control: 1` capability header
and a one-time `/api/auth/bridge` to move a session between them.

Node mode is removed (#642). `ciao/node_proxy.py`, `ciao/node_state.py`,
`ciao/native_sessions.py` and `ciao/web/remote_boundary.py` are gone, along
with `/api/node/*`, `/api/device/*`, `/api/native/sessions`, `/api/auth/bridge`
and `/device/return`. There is no second origin to keep separate, so the
audit below is kept as history, not as a description of the code.

## The model that replaced it

**One engine, one origin, one browser.** A browser either reaches this engine's
own origin or it does not. There is no relay, no mirrored bundle, and no
capability header; the origin boundary that the relay used to need is now
carried by the session.

- After a configured, password-protected engine binds its network listener, it can serve its existing origin privately over Tailscale HTTPS. It reuses a private root proxy or starts a foreground Serve session on an unused port. It never enables Funnel. Bootstrap and loopback-only engines do not provision routes. Proxy requests still pass the session and actual-peer guards below.
- `ciao/web/auth.py` is the whole boundary. `/api/*` requires the signed
  `ciao_session` cookie, minus a small public allowlist (`/api/auth`,
  `/api/auth/check`, `/api/auth/biometric/login`, `/api/auth/biometric/revoke`, `/api/startup-status`,
  `/api/setup-status`, `/api/setup/finish`, `/api/setup/list-dirs`,
  `/api/setup/inspect-folder`, `/api/setup/mkdir`). The setup routes answer only in first-run bootstrap
  mode and only to a loopback TCP peer (`is_loopback_client`) whose `Host`
  also names loopback: first run binds 0.0.0.0, so the `Host` header alone
  would let a LAN client claim `localhost`. Every `/ws/*` handshake is checked for same-origin and
  then for the session. Every state-changing `/api/*` request that carries an
  `Origin` or `Referer` must present one that matches the request host, the
  request scheme (normalising `ws`/`wss`) and the effective port; a request
  with neither header is accepted, and the session cookie is the only control
  there. A request that carries a
  proxy-declared `X-Forwarded-Host` naming that origin's host is accepted on
  the host alone: a TLS-terminating proxy legitimately presents http to the
  engine while the browser's origin is https, and the port may differ across
  the hop too. A browser cannot set `X-Forwarded-Host`, so only a fronting
  proxy declares it.
- `ApiRequestBodyLimitMiddleware` (`ciao/web/request_limits.py`) is inside
  `AuthMiddleware`, so session, origin and loopback-peer refusals never consume
  the body. HTTP `/api/*` gets a 1 MiB default; only exact upload/write
  method-and-route pairs receive finite exceptions, plus one read-only exception:
  `POST /api/chats/{chat_id}/file-paths/resolve` gets 32 KiB (#2118). It rejects both oversized
  declared lengths and actual streamed bytes, spools admitted bodies with a
  1 MiB in-memory threshold and replays them unchanged. `/ws/*`, `/hooks/*` and
  `/share-target` do not pass through it. Malformed or excessively nested JSON
  is refused as 400 before handler dispatch; application errors are not
  translated as parse failures.
- `POST /agent/mcp` is a managed-agent Streamable HTTP endpoint on the engine's
  existing listener, not a browser API or external MCP endpoint. Before reading
  a body, `routes_mcp_agent.py` requires a real loopback TCP peer without proxy
  headers, exactly one `Host` equal to `127.0.0.1:<pwa_port>`, an absent `Origin`
  or exactly `http://127.0.0.1:<pwa_port>`, and one bearer that resolves to a live
  managed-agent grant with the `ciaobot` scope. An ACP agent process presents one
  fixed credential for its lifetime; the registry resolves it to the grant of the
  turn that process runs now (`AgentSessionRegistry.link`), and to nothing once
  that grant is revoked at turn end or the process is gone. A still-linked process
  between turns receives 409 even after a deferred or interrupted prompt
  on a discovered session. Other linked grants refused by the
  registry receive 403, both without an OAuth challenge; an unknown or
  unlinked bearer receives 401. Either is refused before reading the body.
  Duplicate authority, authorization or length headers
  are refused. Loopback alone is not authority: a proxy can connect from loopback,
  and a browser or DNS-rebound page can also be local. A browser session cookie
  confers no MCP access. Declared and streamed bodies
  are capped at 1,048,576 bytes; malformed or excessively nested JSON is refused
  before SDK dispatch. Discovery and calls recheck the live grant. The only
  accepted notifications are `notifications/initialized` and
  `notifications/roots/list_changed`, both without metadata or payload.
  A roots notification never changes the workspace grant.
  `memory` region edits, `vault {action:'create_note'}`, `chat {action:'follow_up'}` and `chat {action:'archive'}` require the exact grant attached to the current,
  unstopped stream and the same persisted workspace lifetime captured when
  that attachment was issued. Workspace registry ownership is held through
  the synchronous admission. Archiving another chat requires an idle target
  in the same workspace at or below the caller's mode. At the metadata commit
  the caller must still have the original live grant and the target must still
  be idle and unchanged. Self-archive queues the caller's own chat outside
  plan mode, regardless of turn origin. The deferred request
  must still match the workspace lifetime and the same successfully completed
  turn with no Stop, newer send, queued messages, or outstanding background
  work. The engine checks again under registry ownership at the metadata
  commit, before disconnecting the provider or consuming the live transcript.
  `chat {action:'follow_up'}` requests one managed continuation for previously
  authorized work; `after_background:true` on self-archive requests an archive
  review using the same mechanism. Both must be requested while
  a person’s turn has tracked background work. A provider-native late turn
  receives its own fresh grant linked to the live process only while that
  late turn is open. The grant uses the chat’s stored unattended flag, starts
  no turn budget over, and is revoked when the late turn closes or on Stop,
  archive, chat scope change or provider disconnect. It can use the same
  workspace and mode checks but cannot request `after_background` follow-ups.
  It is armed only for a clean between-turns link with intact discovery; a
  credential rejected or left linked to a failed turn is not rearmed.
  A native drain may finish during the wait for a managed review; that review
  gets its own grant after the engine rechecks the original execution,
  session, workspace lifetime and absence of newer user activity. Only a
  separate ordinary archive request can commit an archive.
  Schedule, loop, and webhook writes, and the chat, project and task control
  tools (`chat {action:'create'}`, `chat {action:'update'}`, `chat {action:'send'}`, `chat {action:'continue'}`,
  `chat {action:'retry'}`, `chat {action:'handover'}`, `chat {action:'stop'}`, `file_surface`,
  `project` create, name-only rename, repository-link review, `project {action:'complete'}`, `task {action:'create'}`, `task {action:'delegate'}`,
  `task {action:'link'}`, `task {action:'report'}`, `task {action:'add_update'}`, `task` (stop, resume, retry, detach)),
  require a current active execution
  grant for the grant's own live chat and the same workspace and permission
  mode checks regardless of how the turn started. A chat in another workspace
  answers `chat_not_found`, like one that does not exist. `chat {action:'send'}` turns
  are tagged `agent_send` and never count as a person-typed turn. Turns an
  agent starts are limited to 3 hops in a row from a person, 10
  turn-starting calls per run (a turn plus the wakes, resumes and retries
  that continue it), and the calling chat's permission mode (which also
  bars changing a higher-mode chat's model, project or mode, or stopping it), and
  never count as typed by the person; a schedule, loop or webhook an agent
  arms runs at that depth too, and is capped like a loop (agent schedules:
  10 per workspace, 5-minute minimum interval, paused after 288 runs; agent
  webhook triggers: 10 per workspace, 48 launches a day, 288 in all) until a person resumes
  or re-enables it. A run the person did not type creates at most 20
  chats, tasks and projects (`create_limit`). A `chat {action:'create'}` model must be
  a configured id (for a provider with its own catalog, a well-formed one),
  and a project name must name a vault folder: no path separators, control,
  invisible or line-separator characters, or dot-only names, in the app and through MCP alike. Managed
  `chat {action:'delete'}` and `project {action:'delete'}` only return the item's address
   for the user to confirm deletion in the app. Task deletion also defaults to
   review. Permanent removal requires an active attended grant, a writable
   mode, the original user message explicitly naming a single task by ID,
   `/tasks/<id>` or unique exact title, the same registered workspace and
   the current task revision. Agent-sent, background
   and unattended turns cannot authorize it. `project` with `action=update`
   and only `repo_path` returns a same-workspace review link for an active
   grant, including plan mode. The app pre-fills the requested path, then
   validates and links it only on the signed-in user's explicit confirmation.
   If the checkout resolves to a different path, its canonical path replaces
   the suggestion and requires another explicit confirmation.
   A loop wake can omit the loop ID to stop its current dispatch.
  Unattended `memory` region editing is available during the initial
  canonical workspace-scoped system Care dispatch: the live bearer, execution,
  admitted turn, persisted workspace lifetime and stop generation must still
  match that dispatch. Registry ownership is held through the synchronous edit.
  Follow-ups and other unattended runs do not inherit it.
  The SDK uses stateless JSON responses in the app lifespan; unsupported methods at the exact
  endpoint are 405 and `/agent/mcp/` or `/agent/mcp/{path:path}` are 404.
  There is no OAuth grant, legacy SSE endpoint, separate listener or wildcard CORS.
- `GET /api/voice-models` and `GET /api/voice-models/{model_id}/files/{index}`
  use the signed session, including from a remote device. Any signed-in client
  can read these optional assets. The Mac reads only catalog entries below
  `~/Library/Application Support/Ciaobot/FluidSpeechPro/fluid-speech-pro-coreml`,
  `~/Library/Application Support/Ciaobot/CohereNano/cohere-transcribe-2.0-nano-coreml-8bit`
  and `~/Library/Application Support/Ciaobot/VoiceModels/<catalog-id>`.
  Requests select a known ID and file ordinal, never a path or URL. Directory
  traversal uses no-follow descriptors; files must be single-link regular
  files matching pinned lengths and SHA-256 or Git blob SHA-1 digests.
  The verified descriptor supplies the uncached response. These routes
  cannot install files, contact model providers or process audio or text.
- `GET /api/chats/{chat_id}/worktree-changes` is session and same-origin gated,
  accepts no repository or command input, and reads only the registered chat
  checkout. Git runs with isolated metadata and configuration; the endpoint
  exposes bounded patch text and untracked names, never a write operation.
- `_LOOPBACK_ONLY_API` is the only peer-scoped surface: the loopback-only
  local feed (`/api/menubar-chats`; legacy route
  name, no native client), the update
  coordinator's drain handshake, `/api/admin/restart-blockers` (the
  reason-tagged list `ciao service` gates restart/stop on), and `POST /api/auth/host-sign-in` (it mints a one-time setup token and opens it, through an owner-only file, in the host's own default browser; it returns nothing a caller could reuse, so another local user or process can at most open a tab on the owner's screen, 10 s cooldown; the redirect port is the socket's own listening port, never the Host header's, and the token file is recreated owner-only on every mint). It requires a loopback TCP source address, a loopback `Host` (`localhost`, `127.0.0.1`, `::1`) and, when the request carries `Origin` or `Referer`, one naming this exact origin, for every method. The peer address is what makes a caller local; the `Host` check refuses a DNS-rebound page on this machine, which is a loopback peer whose `Origin` matches its own (attacker-chosen) `Host`. A request that fails takes the normal session path, so Settings still reads restart blockers with its session. A loopback peer carrying
  reverse-proxy headers (`Forwarded`, `Via`, any `X-Forwarded-*`,
  `X-Real-IP`, `X-Client-IP`, `True-Client-IP`, `CF-Connecting-IP`, any
  `Tailscale-*`) is not local: `tailscale serve` and
  other proxies on this machine connect from 127.0.0.1 on behalf of remote
  callers. `is_loopback_client` is the only "is it local" check in the
  codebase and nothing else grants access on it.
- `host_browser_request` (`ciao/web/routes_api.py`) is the "browser on the
  computer running Ciaobot" predicate, and it is an **exact origin** check, not
  a host-name check. It requires all of:
  - a loopback TCP peer (`is_loopback_client`): a real local connection, with
    no reverse-proxy headers, so a proxied caller is not the host;
  - a local `Host`: `localhost`, `127.0.0.1`, `::1`, or the accepted local
    spelling `0.0.0.0` (users copy that from the bind-address log; it is a
    local `Host` spelling gated by the loopback peer, not a loopback network
    address);
  - a browser origin that matches the request's own origin in **scheme, host
    and effective port**. `Origin` is the browser's declaration and takes
    precedence; `Referer` is only read when there is no `Origin`. A
    cross-port (`http://localhost:3000` against an engine on `:8443`),
    cross-scheme, cross-host, `null`, malformed or credential-bearing value is
    a refusal. A request carrying neither header is not a browser request and
    keeps the peer/Host gating alone.
  The port matters: two pages on `localhost` at different ports are different
  origins, and only the engine's own page is the host browser.
- Moving the install workspace (`/api/workspace-move/dirs`, `/plan` and the
  `POST`) needs the session *and* `is_loopback_client`, a local `Host` and a
  same-origin `Origin`: browsing folders and moving the install are for the
  computer running Ciaobot. The peer check narrows a session route here; it
  grants nothing. A remote browser gets the CLI command instead.
- Opening a terminal on the engine's machine (`GET`/`POST /api/host/terminal`)
  needs the session *and* the same host-browser rule (`host_browser_request`:
  loopback peer, local `Host`, same-origin `Origin`/`Referer`). It is
  deliberately not in `_LOOPBACK_ONLY_API`, because that set lets a loopback peer
  skip the session, and any local process or DNS-rebound page could then open
  terminals. The body carries an action id or a chat/project id, never a command
  or a path. `GET` reports `not_on_host` (200) to a signed-in remote browser so it
  can hide the buttons; `POST` answers 403.
- Native biometric registration requires both the signed session and the current
  password, including on the host. Login and revocation each require their own
  random bearer and enforce the usual origin checks without a session. All three
  require HTTPS except direct loopback with a local Host. The native client
  enforces biometric access; the engine verifies possession only. Login issues
  the ordinary session. Revocation disables future logins with this credential
  and leaves issued sessions alone. Settings password changes clear all records.
- `POST /api/auth/settings` (change the PWA password) needs the session and,
  from anywhere but the host, the current password. A browser on the host
  (`host_browser_request`: loopback peer with no proxy headers, local `Host`,
  and an exact same-origin `Origin`/`Referer` that includes the port) may skip
  the current password; the session is never
  skipped, so this route stays out of `_LOOPBACK_ONLY_API`. `GET
  /api/auth/settings` reports `on_host` from the same predicate so the card can
  hide the field. A `tailscale serve` or other proxied caller is not the host.
  An SSH local forward counts as the host; that caller can already read `.env`.
  Any password change re-keys the session signer, so every other device is
  signed out and must sign in with the new password.
- The `create_note` action on `POST /api/memory/managed-queue` requires
  both the signed session and `host_browser_request`. Queue reads and review
  decisions still use the normal session boundary. Its GET response reports
  `note_creation_on_host` so the PWA can hide creation and recovery controls
  for remote callers.
- The browser terminal's grant (`ciao_terminal`) is revoked by the auth
  actions, and it is revoked by the *bearer*, never by the session. A
  `POST /api/auth/logout` revokes the grant that request presents and
  nothing else: two browsers signed in inside the same second can hold
  byte-identical `ciao_session` cookies, so the login cookie cannot name
  a browser, and revoking "the grant for this session" would end another
  browser's terminal. A logout that presents no terminal cookie revokes
  nothing. A *successful* `POST /api/auth/settings` password change ends
  **every** grant, on every browser, and clears the `ciao_terminal` cookie
  — the grant is bound to the signed session, and the change re-keys the
  session signer, so every browser has to sign in again and ask for a new
  grant, including the one that made the change. A refused password
  change ends nothing. The grant is revoked here, and the terminal socket
  enforces it twice: a watchdog re-checks the store at most once a second
  and closes the socket `4401`, and the receive loop re-checks on every
  client frame, so a revoked grant ends the stream even between ticks. A
  detached session's shell keeps running until its own 15-minute detached
  TTL, which is what lets the browser get a new grant and recover it. The
  signed session cookie remains required for every route either way, and
  neither action names a user or a device: there are no per-device
  identities to revoke against.
- **The terminal's trust boundary is the signed-in session, and it is the
  session alone.** `POST /api/terminal/unlock` asks for no secret: it
  takes no body, and a signed-in browser on this engine's own origin gets
  the 15-minute grant that the socket and the session routes then ask
  for. The grant itself no longer proves anything about the password — it
  answers *which* browser may hold the socket and *for how long* — and the
  grant's own rules are unchanged: a host-only, HttpOnly, SameSite=Strict
  cookie, bound to the session cookie that minted it, a fixed 15-minute
  lifetime that does not slide, at most 32 live grants, one controller per
  session, and revocation on logout and on a password change. The lifetime
  bounds a *grant*, not an open pane: when the engine closes the socket
  because the grant expired or was revoked, an open pane asks for a new
  grant and resumes, so what the 15 minutes ends is the grant, not the
  pane. The consequence is written down rather than left implicit: a
  workspace that denies the agent `Bash` (or confines it to the workspace)
  no longer has a host-shell boundary. The terminal used to ask for the
  password a second time, and that second prompt was the last thing
  between a signed-in tab and a shell on the engine; it is gone, so a
  signed-in browser is now enough. Anything that relied on that prompt as
  a second barrier has to rely on the session instead.
- A workspace terminal uses the same signed session, same-origin/remote HTTPS
  policy, grant and WebSocket checks as chat/project terminals. The registered
  agent root is server-resolved, but workspace grouping is not authorization or
  a filesystem sandbox. Revoking a grant disconnects the browser, not the shell
  or its children. Sessions share the global four-session cap; replay is only
  in memory (256 KiB per session) and detached sessions expire after 900 seconds.
  Ordinary workspace-terminal creation supplies no command or input, although
  shell startup files run. The explicit CLI update action in Home and Settings
  starts a fresh shell and sends the provider's verified update line over its
  granted socket. Session creation still accepts no command or path.
- **Workspace diagnostics stop at the workspace.** `context {action:'logs'}` and a
  user schedule's `{{ISSUE_REPORT}}` see only failed background-job runs
  whose recorded `extra.workspace` is exactly the caller's/target's
  workspace. That value is the execution ownership captured at run time, not
  a chat's or project's current owner, so retargeting or moving a chat cannot
  relabel an older failure. The engine-wide `server_errors.log`,
  `server_debug.log` and service stderr log carry no immutable workspace
  provenance, so they are omitted from both surfaces even on an install with
  one workspace: there is no content, path, count or "only one workspace"
  heuristic, and no fallback to current ownership or archived folders.
  `context {action:'logs'}` keeps `version`, `lines` and the three log fields for API
  compatibility, but each field is always an empty string and `scope` /
  `omitted` state the reason; `failed_jobs` keeps only exact matches, and each
  returned job error is redacted, capped and fenced as untrusted data. A user
  schedule's `{{ISSUE_REPORT}}` is redacted and bounded to 64,000 characters
  with an explicit truncation marker before its fence is computed, and it is
  inserted only when prompt-preparation and execution ownership agree; a
  retarget during the report build withholds it rather than hand workspace A's
  failures to workspace B. A user schedule's `{{ERROR_LOG}}` becomes an
  omission notice, and a clean user run never clears the engine error log.
  Packaged `scope=system` routines may read engine-wide evidence and clear
  the consumed error log after a clean run. Home’s `/api/runtime-issues` uses the
  signed session plus the host-browser check, and returns only an error count
  unless the host operator asks for the bounded, redacted draft. Home opens that
  draft in the primary workspace and does not send it. An
  agent-created schedule is always `scope=user`; the control plane exposes no
  field that creates a system one.
- The welcome card's `GET /api/welcome/password` and `POST /api/welcome/open-folder`
  need the session *and* `host_browser_request`, and are not in
  `_LOOPBACK_ONLY_API`. A tailnet visitor through `tailscale serve` fails
  `is_loopback_client` (the `Tailscale-*`/`X-Forwarded-For` headers) and the
  loopback `Host` check. The password is returned only while
  `.runtime/welcome-pending` exists; dismissing or changing the password deletes
  it. An SSH port-forward looks local, and anyone with SSH to the host can
  already read `.env`.
- Model-authored HTML is served from `/api/workspace-html` under a sandboxing
  CSP (`sandbox allow-scripts`, no `allow-same-origin`, `connect-src 'none'`,
  `form-action 'none'`), so an artifact cannot reach the API or the local-only
  feeds at all. GET and HEAD enforce a 10 MiB ordinary preview limit. A 413
  exposes the resolved path and byte size to the authenticated caller.
  `/api/workspace-binary?download=1` streams exact `.html` and `.htm` originals
  without a size cap as `application/octet-stream` attachments with `nosniff`
  and `no-store`. All other downloads retain the 50 MiB cap. Coverage is in
  `tests/test_workspace_html.py` and `tests/test_workspace_binary.py`.
- Native Finder drops still send only a short-lived grant id, bounded display
  names, and opaque file references; the absolute path list stays in the
  server-side grant and is expanded only in the provider prompt.
- An ordinary browser has no Mac bridge. Only the selected origin's committed
  main frame in Ciaobot for Mac can request native device preferences (see
  [Mac bridge boundaries](../mac/docs/reference.md)). A browser is a local control path only
  through session routes that also require the host: `/api/workspace-move/dirs`,
  `/api/workspace-move/plan`, `POST /api/workspace-move`,
  `/api/host/terminal`, `GET /api/welcome/password`, `POST /api/welcome/open-folder`,
  `POST /api/settings/providers/{provider}/connect` and `POST /api/auth/settings`
  (current-password exemption only)
  check the loopback peer, a local `Host` and an exact same-origin `Origin`
  (scheme, host and effective port);
  `GET /api/workspace-move` is session-only and reports `local: false` for a
  non-host browser;
  `/api/workspace-open`, starting a `system_setting` needs-you card (which runs `open` on a constant System Settings URL), and `POST /api/desktop-drop` with `mode: "in_place"` (the Mac app's *Use in place*, whose reply carries real paths; the grant itself can only be written on this machine) check the loopback peer only. Each refuses a non-host
  peer. Remote Connect returns a device authorization command for Codex
  (202) or 403 `not_on_host` with a sign-in command. The existing in-app
  terminal runs server-built sign-in, install and repair commands on request.
  Ciaobot does not proxy OAuth callbacks or collect device codes.
- Signed-in clients may request sleep prevention, login registration and
  Sparkle changes through `/api/mac/management`. Only the host companion
  may report results via `/api/mac/management/native` (session and host
  browser checks). macOS approval remains local.
- **Usage statistics are session-gated and workspace-checked.** `GET /api/stats` is an ordinary session-gated route, not loopback-only; its `workspace` query value is checked against the registry. The `context {action:'usage'}` agent operation is principal-scoped and takes no workspace argument. Both return aggregates, project names and ids only, never transcript text.


A second device installs its own engine and reads `GET /api/addresses` to find
this one. There is nothing to unpair and no session to bridge.

### Residual: forged decision rows (#1745)

An agent with vault write access can forge the `via=pwa` memory rows and `actor=user` task rows the weekly rules pass reads as operator decisions. This is bounded: the resulting `Memory-Review-Rules.md` and `Task-Rules.md` only shape what memory review proposes and how tasks are filed, are linted on write and again on read, and are fenced as evidence. They never accept, promote or change permissions.

### Agent file access (2.0)

Ciaobot applies no filesystem sandbox and no file-access scope. Every chat, schedule and webhook-triggered run has the same file access as the engine's user account, limited only by the CLI's own permission mode. Automated turns keep their chat's permission mode and can ask the signed-in user for approval. The provider action stays pending until answered or cancelled. A schedule stores no mode of its own; a new run chat takes the workspace default, so a `bypass` default gives a schedule an unconfined bypass agent.

What disappears: the Seatbelt (macOS) and bwrap (Linux) sandbox, Claude `sandbox.filesystem`, and the `claude_file_tool_guard` hook. There is no data-root grant and no engine-supplied `GH_TOKEN`. A stored `agent_fs_scope` is ignored on load and dropped on the next workspace save.

What each CLI still enforces:

- Claude Code: the permission mode passed per chat (`permission_mode`); `can_use_tool` routes asks to Ciaobot's permission cards. The user's own `~/.claude/settings.json` and project `.claude/settings*.json` `permissions.deny` rules and its own `sandbox` settings still load because `setting_sources=["user","project","local"]` and Ciaobot no longer passes a `sandbox` value. In default mode, reads outside the working directory and all Bash commands ask; `auto` uses the CLI's classifier; `bypass` enforces nothing.
- Ciaobot's own surfaces keep their guards: the `ciao` control plane (mode gates, live execution and workspace confinement), `is_credential_adjacent` on `ciao` CLI file flags, `/api/*` session auth, and loopback-only routes.

The PWA's file, binary and image viewers, the in-PWA editor and snapshot restore have no workspace sandbox either: they read (and the editor and restore write) any path on disk, with relative paths anchored to the workspace root. The extension allowlist (no `.env`, no key files) and applicable size caps are the only guards, so a secret in an allowlisted file elsewhere on the machine is reachable from an authenticated PWA session. Exact HTML attachment downloads have no size cap.

`POST /api/chats/search` is a signed-session, same-origin, no-store read. Its body scopes a literal query to one registered workspace. The engine filters internal helper chats and system projects before scanning, then reads only registered active-chat transcripts and located archives through no-follow regular-file descriptors. Each request examines at most 100 chats, reads at most 8 MiB total and 512 KiB per transcript, and returns bounded plain-text excerpts; it stores no index or excerpts.

## Verification

- `PYTHONPATH=$PWD python -m pytest -n auto tests/`
- `mypy ciao`
- `cd web && npm test` and `cd web && npm run build`
  There is no `desktop/src-tauri` gate any more: the shell and its Rust tree are
  gone and the release is the engine (`#655`, `#656`).

## Remaining work (not claimed resolved)

Onboarding lifecycle progress (`/api/onboarding`) is browser-session authority only: every request requires the signed session, and mutations use the normal same-origin policy. It records only installation/registered-workspace journey step and completion; it cannot verify readiness or perform host actions. An agent bearer token does not authorize this browser surface.

1. Replace the dashboard password with named, revocable per-device credentials
   bound to a stable engine identity, and require verified TLS by default.
2. Constrain workspace file/image/write/open APIs to authorized roots with
   resolved-symlink checks and explicit secret/runtime/provider-path denials.
3. The session cookie is a browser credential, not a native control channel.
   Anything that must not be reachable from a browser at all needs one.
4. Isolate service workers, caches, local storage, drafts, and notification
   cursors per installation, and clear them on reinstall.
5. Negotiate a versioned engine identity before writes, so a browser that
   reached an incompatible engine is refused rather than half-served.
6. Separate app-only and engine-only update state and complete protocol
   coverage across every HTTP, WebSocket, reconnect, and revocation path.

Direct app-only remote mode should not be treated as safe until all six items
above are implemented.
