# PWA API

Local HTTP API for the Ciaobot PWA. Default base URL is `http://localhost:$PWA_PORT` with `PWA_PORT=8443`.

The route source of truth is `ciao/web/app.py`. This file is kept in sync by `tests/test_pwa_api_docs.py`.

## Auth And Browser Security

- Browser-terminal access (`GET /api/terminal/status`, `POST /api/terminal/unlock`) always requires a signed session, including on loopback. Terminal policy additionally requires the request's exact scheme, hostname and effective port: POST needs a bare `Origin` (no path, query or fragment); GET may use a same-origin page `Referer`, whose path and query are the page's own and are permitted, while a fragment is refused (browsers strip it before sending). Userinfo — including empty userinfo such as `http://@host` — missing/null origins and mismatches are refused. Remote access requires effective HTTPS; plain HTTP is allowed only for a direct loopback peer without proxy headers and a loopback Host. **The signed-in session is the terminal's trust boundary:** unlock asks for no secret. It takes no body at all — a request that carries one is 400 `bad_request`, and a body over 4096 bytes is 413 — and returns a 15-minute grant only in a host-only HttpOnly SameSite=Strict cookie (`Secure` over HTTPS). The grant answers which browser may hold the socket and for how long: it is bound to the session cookie, has a fixed 15-minute lifetime that does not slide, and is revoked when the session behind it is re-keyed. No bearer appears in JSON. Responses are `no-store`. These routes launch no shell; session and stream integration are separate. The consequence is plain: a workspace that denies the agent `Bash` no longer has a host-shell boundary, because a signed-in browser is enough to reach a shell on the engine.
- The terminal routes answer with two different envelopes, and a client must not assume one of them. A refusal from the terminal's own policy is `{"ok": false, "reason": ..., "error": ...}`; a refusal from the ordinary `AuthMiddleware` origin check — which runs first on a state-changing request and can answer before the terminal handler is reached at all — is `{"error": "forbidden origin"}`, with no `reason` key. The terminal's policy is intentionally stricter than the app's general rule (it also refuses userinfo and a non-bare `Origin`), so the two are not expected to accept the same set of requests.
- The browser terminal's session routes (`GET`/`POST /api/terminal/sessions`, `DELETE /api/terminal/sessions/{session_id}`) carry the same door, in the same order: the terminal policy, then the signed session, then a fresh grant. A request that is not this engine's own page never has its body read, and a browser that has not unlocked the terminal never reaches a session — no grant is `403 locked` on all three routes. They name a *target*, never a folder and never a command: exactly one of `chat_id`, `project_id`, or a registered `workspace`; the folder comes from the engine's own resolution. Route responses are `no-store`, and a session record carries no output bytes and no connection id.
- The browser terminal's socket (`WS /ws/terminal/{session_id}`) carries the same door, in the same order, and every refusal is a close code rather than a body: `4403` for the terminal policy (a foreign origin, or plain HTTP from a remote browser), `4001` for a missing signed session, `4401` for a missing or revoked terminal grant, `4404` for a session that is gone. A handshake carries no credential in its query string — the signed session and the `ciao_terminal` grant travel in cookies only. The grant is re-checked while the socket is open (at most once a second, and again for every client message), so a revoked or expired grant closes the socket with `4401` rather than leaving a shell open behind it.

- Password protection is always on; nothing turns it off. `PWA_AUTH_TOKEN` in the workspace `.env` is the dashboard password: the first-run wizard asks for it and `POST /api/auth/settings` changes it (the current password is required, except from a browser on the host: loopback TCP peer with no reverse-proxy headers, loopback `Host`, exact same-origin `Origin`/`Referer` - the session is still required; `tailscale serve` callers are not the host). A change re-keys the session signer: every other device is signed out, and only the browser that made the change gets a new cookie. A successful change also ends **every** terminal grant, on every browser, and clears the `ciao_terminal` cookie: the grant is bound to the signed session, and the change re-keys the session behind it, so every browser has to sign in again and ask for a new grant — including the browser that made the change. A refused change (a missing or wrong current password, a too-short new password) ends no grant and clears no terminal cookie. A missing current password is 400 `current_password_required`, a wrong one 403 `wrong_current_password`; neither is 401, which is reserved for a missing session. After 5 wrong current passwords from one client IP within 15 minutes, further changes from that IP are 429 `rate_limited` (even with the right password) until the window passes; a successful change clears the count, a missing current password does not count, and host browsers, which send no current password, are never limited. A forgotten password is read back from `.env`, or bypassed once with a `ciao setup-url` localhost login or the login page's *Sign in on this computer*.
- `POST /api/auth` accepts `{"token": "<PWA_AUTH_TOKEN>"}` and returns an HttpOnly `ciao_session` cookie.
- Native biometric re-login requires HTTPS (except direct loopback with a loopback Host), same-origin `Origin`/`Referer` when sent, and a configured engine. Send secrets only in JSON bodies. Responses containing credentials or sessions are `no-store`. The native client gates credential access with biometrics; the server checks possession.
  - `POST /api/auth/biometric/register` requires the session and `{"token":"<current password>"}` even on the host. Returns `{"credential":"…","revocation":"…"}` once. Keep the first in biometric-protected storage and the second separately accessible for removal. Only hashes and expiry persist. Fixed 90-day lifetime, up to 32 active registrations (409 `device_limit`). Wrong password: 403 `wrong_current_password`, sharing the Settings failure limit. Changing the password in Settings clears every registration.
  - `POST /api/auth/biometric/login` accepts `{"credential":"…"}` without a session. Returns `{"ok":true}` and the usual signed session cookie, or 401 `invalid_credential` for an unknown, revoked or expired credential. Login and registration share the password login rate limit (10 attempts per IP per minute).
  - `POST /api/auth/biometric/revoke` accepts only `{"revocation":"…"}` without a session or biometric unlock. Returns `{"ok":true}` even for an unknown or already revoked secret. Disables future login for that registration alone. Existing sessions remain valid. Separate 10 attempts per IP per minute. All three return 429 when throttled and 503 on store failure.
- `GET /?setup=<token>` is the local first-launch shortcut path. It is accepted only on `localhost`, `127.0.0.1`, or `::1`; when the token matches `.runtime/setup-token`, the server sets the same signed `ciao_session` cookie, deletes the token file, and redirects to `/`.
- `POST /api/auth/host-sign-in` is loopback-only and needs no session (it is in `_LOOPBACK_ONLY_API`): a browser on the host's login page calls it to mint a fresh setup token, which the engine writes into an owner-only `.runtime/sign-in-*.html` and opens in the host's default browser; that page redirects to `/?setup=<token>`. The response is `{"ok": true}` and never carries the token. The redirect uses a port the engine actually bound. From the Mac app's private HTTPS listener it targets the engine's loopback HTTP origin so the default browser can open it. If that origin is unavailable, the route returns 409 `no_loopback_http` before minting a token. The token file is recreated owner-only on every mint. A request relayed by `tailscale serve` or any local proxy, a signed-in remote browser, a cross-origin page or a rebound host is refused. Errors: 403 `not_on_host`, 409 `setup_required`/`no_desktop`/`no_loopback_http`/`no_workspace`/`open_failed`, 429 `cooldown`.
- Production cookies are `Secure`, `SameSite=Lax`, and host-only (scoped to the exact host that served them).
- `POST /api/auth/logout` clears the same host-only cookie, and ends **this browser's** terminal grant: the `ciao_terminal` cookie it presents is revoked, and the cookie is cleared with the shape the unlock gave it (host-only, `Path=/`, HttpOnly, `SameSite=Strict`, `Secure` over HTTPS). Other browsers' terminal grants are untouched even when their login cookies are byte-identical — the login cookie is not a browser identity, so the grant is revoked by the bearer, not by the session. A logout that presents no terminal cookie revokes no grant.
- All `/api/*` routes except `POST /api/auth`, `POST /api/auth/biometric/login`, `POST /api/auth/biometric/revoke`, `GET /api/auth/check`, `GET /api/startup-status`, `GET /api/setup-status`, `POST /api/setup/finish`, `GET /api/setup/list-dirs`, `GET /api/setup/inspect-folder`, and `POST /api/setup/mkdir` require the signed session cookie. All `/ws/*` routes require the signed session cookie.
- Node mode is gone: there is one engine per install and a browser either talks to it directly or not at all. There is no second origin, no local-control capability header, and no session bridge between origins. `docs/REMOTE_BOUNDARY.md` records what replaced the old model.
- `POST /api/setup/finish` is only accepted in bootstrap mode from localhost with a matching browser origin/referer (off-localhost requests get a 403 pointing at `http://localhost:<port>`). Body: `workspace` (required — the operational folder, `~/Ciaobot` in the wizard), `vault_root` (optional, default `<workspace>/memory-vault`; absolute or `~` paths are honored for an existing notes folder elsewhere), `password` (required — the dashboard password, at least 4 characters; setup always enables protection), plus optional `vault_mode`, `workspace_name`, `push_contact`, `launch_agents_dir`, `app_dir`, and `restart`. The engine keeps the port it serves on (`pwa_port`) and the first workspace gets the default provider; `port`, `python` and `provider` are not read. The guided onboarding that opens after setup chooses the runtime and model. It writes the real workspace config, creates local launch artifacts, and asks the supervisor to restart into the configured workspace. For combined-layout callers, when the chosen folder already contains nested workspace directories (`memory-vault/<name>/` with a `MEMORY.md` inside), those are adopted as the workspace registry and `workspace_name` is ignored. The vault location is selected by the same read-only rule as `inspect-folder`: a nonblank `.env` `CIAO_VAULT_ROOT`, then the registry, then a pending legacy `CIAO_WORKSPACES`, then `vault_root`, then bounded discovery for an existing folder (`docs/DEVELOPMENT.md`, Existing-folder vault selection). When the folder already had Ciaobot data, so its onboarding receipt is `legacy_exempt`, finish reopens the installation journey at `runtime` as a short journey (sidecar marker `.runtime/onboarding-short-journey`; the receipt schema is unchanged); a completed or in-progress receipt is left alone, and CLI setup or engine startup never does this. An ambiguous or unusable location returns HTTP 400 `{"error": ...}` listing the candidates, with nothing written and no restart requested.
- `GET /api/setup/list-dirs`, `POST /api/setup/mkdir`, and `GET /api/setup/inspect-folder` back the setup wizard. They are only accepted in bootstrap mode from localhost with a matching browser origin/referer (404 outside bootstrap mode, 403 off-localhost). The folder picker (`list-dirs`, `mkdir`) lists directories only and never reads file contents. `inspect-folder?path=<dir>` returns `{mode: "scratch"|"existing", vault_root, existing_workspaces, cloud_sync_warning, macos_access_note}` for combined-layout callers. `cloud_sync_warning` is a sentence when the folder is inside iCloud Drive, Dropbox, Google Drive or OneDrive, or in Desktop/Documents synced by iCloud, otherwise empty. `macos_access_note` is a sentence when the folder is inside ~/Desktop, ~/Documents or ~/Downloads on macOS, otherwise empty. For an existing folder, `vault_root` is the vault that finish would select, and `existing_workspaces` lists the registered workspace names when a registry or legacy configuration exists. An ambiguous folder returns HTTP 400 `{"error": ...}` with the same candidates finish reports.
- For a new installation the wizard uses `inspect-folder?path=~/Ciaobot&notes_folder=<vault>`. The operational default may be absent until Finish. The selected vault must exist and may be empty. Inspection writes nothing and returns `notes_resolved` and `notes_identity` after checking that the existing directory is accessible and separate from `path`. Send all three fields to `setup/finish`; finish rechecks the location and identity and rejects a changed target or an existing installation. An interrupted separate-notes setup is retried with the same password and selected path, and a retry rebuilds the `.env` it already journaled (the first attempt's port and vault root) rather than the new request's. A setup journal that had published nothing is discarded when the notes folder, its identity or the `.env` no longer match, so a different folder starts clean; once a binding was published it is kept. The wizard can retry only while the engine is still in bootstrap mode: after the workspace pointer (app mode) or service definition is written, a restarted engine boots into the configured workspace and `setup/finish` answers 404, so finish with `ciao setup --workspace <path> --notes-folder <path>` instead.
- `/api/host/terminal` takes the normal session path (it is in neither the public nor the loopback-only allowlist, so a local process without a session gets 401) and then requires a browser on the engine's computer: loopback TCP peer, local `Host`, exact same-origin `Origin`/`Referer` (scheme, host and effective port). The body carries an action id or a chat/project id, never a command or a path; the `opencode-update` and `claude-update` actions resolve their target from the packaged provider record.
- `/api/welcome/password` and `/api/welcome/open-folder` take the normal session path and then require a browser on the engine's computer (`host_browser_request`: loopback TCP peer with no proxy headers, local `Host`, exact same-origin `Origin`/`Referer`). They are in neither allowlist. The password is returned only while `.runtime/welcome-pending` exists, which `ciao setup` writes only when it generated the password; dismissing or changing the password deletes it.
- State-changing `/api/*` requests with an `Origin` or `Referer` header must match the request host, scheme and effective port, or name a host a proxy declared in `X-Forwarded-Host` (which matches on the host alone). Missing headers are accepted for non-browser clients.
- The host-browser rule (`host_browser_request` in `ciao/web/routes_api.py`) is an exact-origin check, not a host-name check. It requires a loopback TCP peer (no reverse-proxy headers, so a proxied caller is not the host), a local `Host` (`localhost`, `127.0.0.1`, `::1`, or the accepted local spelling `0.0.0.0` that users copy from the bind-address log), and a browser origin matching the request's own origin in scheme, host and effective port. `Origin` takes precedence; `Referer` is read only when there is no `Origin`. A cross-port (`http://localhost:3000` against an engine on `:8443`), cross-scheme, cross-host, `null`, malformed or credential-bearing origin is a refusal. A request with neither header is not a browser request and keeps the peer/Host gating alone. It gates `/api/host/terminal` (`GET` and `POST`), `/api/workspace-move/dirs`, `/api/workspace-move/plan`, `POST /api/workspace-move`, `/api/welcome/password`, `/api/welcome/open-folder`, `POST /api/settings/providers/{provider}/connect` and the `POST /api/auth/settings` current-password exemption. `GET /api/workspace-move` is session-only and reports `local: false` for a non-host browser.
- HTTP responses include baseline security headers, including CSP, `X-Content-Type-Options`, `Referrer-Policy`, and frame denial.
- `POST /agent/mcp` is the engine-owned managed-agent MCP Streamable HTTP transport, not a PWA route. It requires a live managed-agent bearer, direct loopback peer, exact `Host: 127.0.0.1:<pwa_port>` and, when present, exact `Origin: http://127.0.0.1:<pwa_port>`; a browser cookie does not authorize it. See `docs/AGENT_CONTROL_PLANE.md`. Requests are capped at 1 MiB and malformed JSON is refused before dispatch. Initialize, discovery and calls use stateless SDK JSON responses; the initialized notification is accepted without caller metadata. Other methods at the exact path are 405; `/agent/mcp/` and `/agent/mcp/{path:path}` are 404, not aliases. It is not automatically attached to managed chats and is not externally exposed; see `docs/REMOTE_BOUNDARY.md`.
- `POST /hooks/v1/{trigger_id}` is the **webhook receiver**, and it is a machine surface: not `/api/*`, so `AuthMiddleware` does not guard it and it does not accept the session cookie (a valid `ciao_session` authorizes nothing here). It takes one webhook trigger's own secret in an `Authorization: Bearer` header — the secret `POST /api/webhooks` shows once — an `Idempotency-Key` header, and a body of exactly `{"text": "..."}` (the trigger's `event_text` input policy; any other key, including one naming a workspace, project, model, mode or path, is a 400). `POST` only: any other method is a 405 with `Allow: POST`, refused ahead of the bearer check rather than answered by the SPA catch-all. A foreign or `null` `Origin` on this state-changing request is a 403. Success is `202` with `{receipt_id, trigger_id, status}`, `status` being `accepted`: **the event is recorded, not dispatched**. The launch happens after the response, in the background, so the answer carries no chat id and no output — see the sender recipe under "Agent recipes". Refusals use `{"ok": false, "error": {code, message, retryable}}`: 401 without a valid secret (missing, disabled, revoked and wrong are one answer), 400 for a bad body or key, 409 for the same key with a different body, 413 over 65536 bytes, 429 over 10 attempts a minute per trigger (with `Retry-After`), 503 when the trigger already has 20 receipts still awaiting launch, and 500 when the trigger store itself cannot be read. See `docs/WEBHOOK_TRIGGER_STORE.md`.

## Routes

### OpenUsage

All three operations require a signed session and `?workspace=<registered name>`
(400 otherwise). Paired devices share the workspace's choices.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/openusage` | Detection and preferences only: `{supported, installed, today, home, connected, dismissed, selected}`. The first six fields are booleans. Only Mac supports the helper. Today defaults on; Home, connection and dismissal default off. |
| PATCH | `/api/openusage` | Send a nonempty JSON subset of `today`, `home`, `connected`, `dismissed` (booleans), or exactly `{account: string, enabled: boolean}` to toggle one known workspace account atomically. Returns the same shape as GET. `selected` is read-only. Unknown account keys and invalid patches return 400. Neither preference operation runs the helper. |
| GET | `/api/openusage/limits` | Requires `connected` (409 otherwise). Returns `{accounts, selected}`. Each account has `key`, `provider` (`claude`, `codex`, `ollama`), `label`, `session`, `weekly`, `fetched_at` (ISO timestamp), `stale` (boolean). Windows are null or `{remaining: number, resets_at: ISO timestamp or null}`; remaining is a percentage. |

`selected` starts as null. The first nonempty result selects all current
accounts atomically. Later accounts stay unchecked until explicitly selected.
No readings returns `accounts: []`. The host caches attempts for five minutes;
`&retry=1` rereads at most once every three seconds, without refreshing providers.
Missing helper, timeout, incompatible schema or storage failure returns 503.

### Other routes

**Unsure tick eligibility (supersedes the older tick description in the table):**
`POST /api/memory/unsure` returns 422 `incomplete_change` without writing if a
tick lacks a nonempty exact quoted entry and a supported destination: an allowed
`to:` for facts and observations, or `profile`/`memory` for drop and restore.
Untick and remove remain available for previously checked legacy rows. Care
uses the read-only `ciao unsure-check` before acting, but provider filesystem
tools are not sandboxed and the check is not an enforcement boundary on them.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/onboarding` | Read the installation and registered-workspace lifecycle receipt (signed browser session required). `installation.journey` is `full` or `short`; `short` (AI and model, Access, Finish) marks a folder adopted through the setup form. |
| PATCH | `/api/onboarding` | Advance or step back one target with `{"expected_revision": n, "target": {"kind":"installation"}, "step":"runtime"}`. Only progress changes; status is server-controlled. |
| POST | `/api/onboarding/complete` | Complete a target with `{"expected_revision": n, "target": {"kind":"installation"}}`; its step must already be `finish`. |
| POST | `/api/auth` | Login with `PWA_AUTH_TOKEN` |
| POST | `/api/auth/biometric/register` | Enroll with session and fresh password |
| POST | `/api/auth/biometric/login` | Exchange a native credential for a session |
| POST | `/api/auth/biometric/revoke` | Disable one registration with its revoke-only secret |
| POST | `/api/auth/logout` | Clear session cookie and end this browser's terminal grant |
| GET | `/api/auth/check` | Verify current session |
| GET, POST | `/api/auth/settings` | Read whether a password is configured and whether this browser is on the host (`on_host`), or change the PWA password (`current_password` required unless on the host) |
| POST | `/api/auth/host-sign-in` | Open a one-time signed-in tab in the host's default browser (loopback-only, no session; returns no credential) |
| GET | `/api/projects` | List projects. Each carries `repo_path` and `repo`: `{path, branch, dirty, missing, instructions}` or `null` when unlinked. `instructions` is `{name, chars}` for the AGENTS.md (CLAUDE.md when there is no AGENTS.md) that code mode injects (every chat in a linked project is in code mode), `chars` being the injected text's length after the 20,000-character cap, or `null` when there is none or the folder is missing |
| POST | `/api/projects` | Create project. Optional `repo_path` links a local git checkout (absolute path to its top level; 400 with the reason otherwise) |
| PATCH, DELETE | `/api/projects/{project_id}` | Update or delete project. PATCH accepts `repo_path` (`""` unlinks). DELETE accepts `?delete_vault=1` (`"true"` also): the vault-backed project's folder under `projects/active/<folder>/` is removed and the inbound links to its notes are stripped first. Without the flag a vault-backed project is refused (400). Answers 409 `{"error"}` while one of its chats is still stopping (nothing is changed). Returns `{"ok": bool, "vault_entry_removed": bool, "removed_notes": int, "removed_files": int, "edited_backlinks": [str]}` |
| POST | `/api/projects/reorder` | Reorder a workspace's projects (drag-to-reorder). Body `{workspace, order, expected_order}`; 400 `project_order_invalid` or 409 `project_order_conflict` (with the current `order`) |
| POST | `/api/projects/{project_id}/complete` | Close a vault-backed project. Body `{"outcome": "completed"\|"stopped", "note": "..."}`; both fields optional (`completed` and an empty note when omitted). The note is written into the project document before the folder moves to `completed/`. Chats are archived. Open tasks stay on the board. Answers 409 `{"error"}` while one of its chats is still stopping (nothing is changed) |
| GET | `/api/projects/completed` | List completed projects (vault `completed/` scan) |
| POST | `/api/projects/completed/restore` | Restore a completed project to active |
| GET, POST | `/api/projects/{project_id}/chats` | List or create project chats. `?archived=1&offset=0&limit=10` returns a paginated compact archive catalog. POST refuses a body carrying a `memory_pass` helper (400) and refuses the app-owned Memory project (400). In the workspace's General project, `{title, unsure_item_id, unsure_section, unsure_token}` opens a draft for an active discussion-only finding (201), or returns its existing chat with `discussion_reused: true` (200). The Unsure list includes `discussion_chat_id` for linked findings. Echo the list’s opaque `discussion_token` as `unsure_token`. A changed file revision or vault invalidates stale requests. Managed archive, dismiss, tick, untick and restore operations preserve links to other uniquely identifiable findings. Direct file rewrites may retire links even when the text is unchanged. The section and exact line must uniquely identify the finding. The server commits the initial Unsure file pin with the chat. After archive commits, the engine attempts removal once, without ticking the line. A busy workspace, active Care run, failed write, or ambiguous match leaves it for review. `{title, memory_capture_id}` opens an unsent Queue draft and adds `draft_prompt` to the create response. The capture must still be available in that workspace (409 otherwise). The chat uses normal workspace defaults. The engine attaches evidence only as provider context on a foreground browser send or `{action:"try_now",schedule_id}` for the current retry. Automatic retries wait for the person. Creating the chat starts no turn and grants no proposal write authority. |
| GET | `/api/projects/{project_id}/files` | List project files (feeds the composer's @-mention picker) |
| GET | `/api/repos/candidates` | Git checkouts one level under ~/repos, ~/code, ~/src, ~/dev, ~/Developer, ~/projects: `{roots, candidates: [{path, name, root}]}` |
| POST | `/api/desktop-drop` | Consume a native app's single-use Finder-drop grant; returns bounded opaque file references. In import mode, `image_source_indices` gives each `image_refs` entry's zero-based position in the original selection, including documents. `mode: "in_place"` (the Mac app's *Use in place*, loopback TCP peer only, else 403) copies nothing: each file or folder includes `kind`, the validated real `path` and `sensitive` (a credentials folder); with a chat it also includes an opaque `ref` and `outside` (outside the chat's folders). Without a chat, Home receives paths without opaque references; the engine's runtime folder is refused |
| GET | `/api/chats` | List all chats; `?active_only=1` returns only active chats plus compact memory-pass source metadata for Home |
| POST | `/api/chats/search` | Browser-only workspace search of saved chat titles and visible transcript text. Body `{workspace, q, cursor?}` (2–200 trimmed query characters); response has up to 30 plain-text matches and a continuation cursor. Reads are bounded; response is `no-store` |
| GET | `/api/menubar-chats` | Compact native tray feed. Rows with a reply still in progress carry `working: true` and suppress unread; independent background shells do not delay replies. `widget=1` also returns workspace colors and a separate page of chat/project names per workspace. The existing session and loopback rules apply. |
| POST | `/api/chats/read-all` | Mark all chats read |
| GET, PATCH, DELETE | `/api/chats/{chat_id}` | Read compact chat metadata (including archived chats), update, or delete chat. DELETE answers 409 `{"error"}` while the chat is still stopping. A PATCH body must be a JSON object: a body that is not JSON, or JSON that is not an object (a list, a string, a number, a boolean, `null`), is **400** with a static message (`{"error": "invalid JSON body"}` / `{"error": "body must be a JSON object"}`) before the chat is looked up, and the raw body is never echoed back. A PATCH body of `{"pin": {"path": "...", "expected_revision": N}}` sets the chat's pinned file instead (`path: ""` closes it; a path ending in `/` pins a folder); see **Chat pins** below. There is no code-mode field: chats in a project with a linked repository work in code mode automatically; put a chat in a project without a repository (`project_id`) to keep it out. A project move clears the chat's `repo_location` and publishes `chat_repo_location` with `{}` |
| POST | `/api/chats/{chat_id}/new` | Start a new provider session. 409 `{"error"}` while the chat is still stopping |
| POST | `/api/chats/{chat_id}/handover` | Continue chat on a fresh provider session. 409 `{"error"}` while the chat is still stopping |
| POST | `/api/chats/{chat_id}/fork` | Fork chat continuing from a completed turn |
| POST | `/api/chats/{chat_id}/archive` | Archive chat. For archive review, send `{"archive_if_unchanged":"<last_activity_at>"}`. Returns 409 `{"error"}` on a stale or ineligible review, or while the chat is still stopping. An empty body retains manual archive behavior. |
| POST | `/api/chats/{chat_id}/continue` | Create a new active chat continuing from this archived one |
| POST | `/api/chats/{chat_id}/read` | Mark chat read |
| POST | `/api/chats/{chat_id}/unread` | Mark chat unread on purpose ("come back to this"); clears the read stamp and emits a cross-device `chat_unread` event |
| POST | `/api/chats/{chat_id}/retry` | Set, stop, or run deferred chat retry |
| POST | `/api/chats/{chat_id}/compact` | Compact the chat's provider session to shrink its context window (the Compact button beside the context meter). Runs as a stream like a turn, so status and result events arrive on the chat socket. 404 unknown chat; 409 `{error:"chat is archived", archived:true}`, `{error:"chat is busy"}` while a turn runs, the open-question error while a native question awaits an answer, or `{error:"nothing to compact yet"}` before the chat has a provider session |
| POST | `/api/chats/{chat_id}/stop` | Stop an in-flight turn; HTTP fallback for the websocket `stop` message, for when that chat's socket is disconnected or mid-reconnect |
| POST | `/api/chats/{chat_id}/actions/{action_id}/start` | Start a needs-you card's work (`device_code` or `system_setting`). Body: a JSON object, usually `{}`, or empty. `{action}` with state `waiting` (the sign-in URL is in `params.url`) or `failed`. 400 `{"error":"invalid_body","action":null}` when the body is not an object; 400 `{"error": <reason>, "action": <payload>}` for any refusal such as `invalid_state`; 404 `{"error":"not found"}` for an unknown chat; 409 `{"error":"chat_action_conflict","actions":[...]}` for an unknown or stale action id. `command` cards take `{"step": "typed"}` after the PWA typed the command into the chat's terminal (state `working`), or `{"step": "ran"}` when the user says they ran it (state `done`); any other body is 400 `invalid_body`, and a step on a card that is not `open` or `working` is 400 `invalid_state`. The engine never writes to a terminal for this kind. Browser-only; an agent cannot start a card |
| POST | `/api/chats/{chat_id}/actions/{action_id}/dismiss` | "Not now" on a needs-you card. Removes the card, cancels any sign-in attempt, and remembers its key so later turns do not re-raise it. `{actions}` with the remaining list; 404 unknown chat; 409 `chat_action_conflict` for a stale id. Browser-only |
| POST | `/api/chats/{chat_id}/actions/{action_id}/continue` | Continue on a `done` needs-you card. Wakes the chat once (origin `chat_action`) and removes the card. `{actions, delivery}` with `delivery` one of `queued`, `deferred` or `started`; 400 `{"error":"invalid_state","action":...}` unless the card is `done`; 404 and 409 as above. Browser-only |
| POST | `/api/chats/{chat_id}/actions/{action_id}/answer` | Submit a `request_input` answer. Requires a signed session and matching `Origin` header; an agent bearer alone is not sufficient. Body is a closed JSON object `{revision: string, answers: object}`, at most 32 KiB. Returns `{status:"submitted", action_id, revision}` without answer values. Answer content is delivered in the ordinary provider conversation and may appear in its user echo and chat history; it is not kept in action snapshots or receipts. 400 for an invalid body or answer; 403 for a missing or invalid Origin; 404 unknown chat; 409 stale, replaced or temporarily busy request; 413 body too large. Browser-only; an answer supplies information, not consent to another action. |

For a scoped `provider_settings` action, the immutable action id is its revision.
CLI `/start` accepts exactly `{"step":"authorize_launch"}`, requires a signed
host-browser session, returns the unchanged action, and never launches a process.
A non-host request gets 403 `not_on_host`; stale scope gets 409. Hosted settings
never use `/start`. `/continue` on the open card atomically consumes it and
requests a read-only connection check in the originating chat; it does not assert
authentication succeeded. It starts directly rather than queuing or deferring;
a busy chat or pending retry returns 409. A definite pre-admission failure keeps
the card retryable; an ambiguous admission consumes it to prevent a duplicate.
`/dismiss` cancels the pending request, not terminal
input that has already been delivered.

| POST | `/api/chats/{chat_id}/prompt` | Submit a user prompt, with optional `images` (refs from `/images`). Returns 400 `{error}` without starting a turn when an image ref is unknown or malformed, rather than sending without it. Follow-ups queue behind a running turn and briefly behind the agent's own late reply; background shells and subagents never hold them. If the previous turn has closed admission but still owns the chat, returns 409 `{error, retryable:true}` without accepting the prompt. Returns 409 `{error:"chat is archived", archived:true}` if the chat was archived; start a new chat (or `continue`) instead of retrying |
| GET | `/api/chats/{chat_id}/messages` | Load persisted chat messages. On a paginated request, repeat `send_id` up to 100 times to reconcile uncertain sends. The optional `send_receipts` map includes only requested IDs this chat currently owns: `{turn_index}` for an admitted turn, `{pending:true}` for a queued send. A receipt confirms admission, not provider success. A missing ID may have expired from the bounded turn history; absence does not establish rejection. WS admission failures (`error` or `server_restarting`) carry the supplied send ID so clients can identify a rejected draft. |
| GET | `/api/chats/{chat_id}/messages/part` | Fetch one full history row by absolute index (lazy expansion) |
| POST | `/api/chats/{chat_id}/images` | Upload chat images; a HEIC/HEIF photo becomes a JPEG (macOS), or else returns a `file_ref` plus `notice` instead of a `ref`. A refused image is still a 200 entry, `{error, filename}` (e.g. `Larger than the 10 MB image limit.`); clients must show it rather than send without the image |
| POST | `/api/chats/{chat_id}/attachments` | Save original files in the active project folder; the browser receives opaque `file_refs`, not server paths |
| GET | `/api/images/{ref}` | Read uploaded image blob |
| GET | `/api/workspace-file` | Read allowed text file (2 MiB by default). Non-HTML previews allow 10 MiB with `display=normal`. A 413 with `X-Ciao-Display-Path` offers **Display anyway**: request that percent-encoded canonical path with `display=large` (50 MiB, exact lookup). `X-Ciao-Plain-Text: 1` selects read-only plain text. |
| GET | `/api/workspace-file-path?path=...` | Canonical absolute identity of a pinnable file (relative paths anchor to `workspace_root`, exact match only, text-viewer extensions, workspace images and MP4). A caller holding a viewer path resolves it here before pinning it to a chat, because a pin anchors relative paths to the chat agent root. 400 bad path, 404 missing, 415 unsupported type |
| GET | `/api/system-prompt` | The Ciaobot core (`ciao/system_prompt.md`) sent in the stable context block for all ACP providers (Claude Code, OpenCode, Codex and Antigravity CLI). `{text, chars}`. Read-only; shown in Chat details → Always loaded |
| GET | `/api/chats/{chat_id}/file-path?path=...` | Resolve an allowlisted chat file to its canonical absolute identity, relative to the chat agent root; fuzzy-matched only inside the chat's agent and vault roots |
| POST | `/api/chats/{chat_id}/file-paths/resolve` | Browser-only batch: canonical path or `null` for each mentioned file in a completed reply; exact matching only, read-only (see the chat-file contract) |
| GET | `/api/chats/{chat_id}/worktree-changes` | On-demand bounded diff of the chat's recorded worktree or linked checkout; authenticated, read-only, `Cache-Control: no-store` |
| GET | `/api/workspace-dir?path=...&chat_id=...` | Read-only folder listing for the folder browser, confined to the workspace, vault and (with `chat_id` or `project_id`) that workspace's agent root, vault and the project's linked repo. With a chat or project and no `path`, it lists the project's own vault folder (the project page's Browse files passes `project_id`); an unknown `project_id` is 404. A file path answers 400 `{error:"not_a_directory", kind:"file", path}` so one request classifies a link |
| POST | `/api/workspace-file` | Write user-edited text file (extension allowlist). Optional `expected_content`: the save happens only when the file exists and holds exactly that text, else 409 `{error, code: "file_changed"}` and nothing is written (the proposal Reject and Undo send the text they read); without it the save is unconditional |
| GET, HEAD | `/api/workspace-html` | Preview `.html` or `.htm` under a sandboxing CSP. HEAD checks eligibility without rendering. Ordinary files up to 10 MiB inclusive. |
| GET, POST | `/api/artifacts` | List a workspace’s artifacts or create one from a title and optional HTML file |
| GET, PATCH, DELETE | `/api/artifacts/{artifact_id}` | Inspect, rename, link, save to Home, archive, restore or permanently remove |
| GET | `/api/artifacts/{artifact_id}/preview` | Sandboxed published page; `thumbnail=1` disables scripts |
| GET | `/api/artifacts/{artifact_id}/history` | Publication revisions and summaries |
| POST | `/api/artifacts/{artifact_id}/restore` | Restore using `{"revision":"…","expected_revision":"current head"}`; a stale head returns 409 |
| POST | `/api/artifacts/{artifact_id}/chat` | Return `{"chat_id":"…","path":"…"}` for the source conversation or a dedicated discussion, with the canonical path to the managed HTML. |
| GET | `/api/workspace-image` | Read allowed image file (`?chat_id=` anchors a relative path to that chat's agent and vault roots, exact match only, no fuzzy walk; absolute and `..` paths keep the unrestricted viewer policy) |
| GET | `/api/workspace-binary` | Read an allowed binary file (up to 50 MiB), including inline MP4 with byte-range seeking. `download=1` streams original bytes as an attachment for the binary, text and image allowlists, with exact path matching. Only `.html` and `.htm` attachments are exempt from the 50 MiB cap. |
| GET | `/api/libreoffice-status` | Whether LibreOffice (`soffice`) is available to render `.pptx` previews |
| POST | `/api/libreoffice-install` | Install LibreOffice via Homebrew Cask (macOS); no restart needed |
| POST | `/api/workspace-open` | Open a workspace file (or directory) with the OS default app on the machine running Ciao; loopback clients only (403 otherwise) |
| GET | `/api/host/terminal` | Can this browser open a terminal on the engine's machine: {available, platform, reason, terminal, actions}; a non-host browser (wrong peer, wrong `Host`, or a browser origin that is not this engine's exact origin) gets available:false, reason:"not_on_host" |
| GET | `/api/terminal/status` | Signed session + terminal origin/transport policy; returns {available, reason, platform, host, unlock_expires_in, detached_ttl_seconds}. Status grants nothing and includes no credential. |
| POST | `/api/terminal/unlock` | Issues the terminal grant to a signed-in, same-origin browser; no body (a body is 400 bad_request, one over 4096 bytes is 413). 200 {ok:true, expires_in:900} plus HttpOnly grant cookie; 401 unsigned session, 403 policy, 429 grant capacity. Never launches a shell. |
| GET | `/api/terminal/sessions?chat_id=` \| `?project_id=` \| `?workspace=` | Sessions for exactly one target: {sessions:[info], locations:[{location:"repo"\|"workspace", folder}]}. A workspace target has exactly one location, `workspace`, at its registered agent root; duplicate workspace selectors, mixed targets and extra workspace query keys are 400, unknown workspace 404, missing root 409. `info` is {session_id, folder, cols, rows, seq, attached, exited, exit_code} — no output bytes or connection id. |
| POST | `/api/terminal/sessions` | Open a shell for exactly {"chat_id"}, {"project_id"}, or {"workspace"}; optional `location` is `workspace` or `repo` for chat/project, but only `workspace` for a workspace target (`repo` is 409 folder_missing). Workspace JSON with duplicate keys is refused. No path, command, argv or dimensions are accepted. 200 {session:info}; 400 bad_request, 403 locked, 404 not_found, 409 capacity or folder_missing, 413 too_large, 500 spawn_failed. |
| DELETE | `/api/terminal/sessions/{session_id}` | End a session: the shell is closed and the record removed; 200 {ok:true}. 400 bad_request (not a session id), 404 not_found, 409 closed. |
| POST | `/api/host/terminal` | Open a terminal on the engine's machine: {"action": <id>} runs one allowlisted command, {"open":"folder", chat_id?\|project_id?} opens the chat's code-mode worktree, the project repo or the workspace agent root; 200 {ok, platform, launched}; 403 not_on_host; 409 unavailable_headless / no_terminal_found / unsupported_platform / folder_missing / not_applicable (an update action when the provider is not older than the tested version); 400 unknown_action |
| GET | `/api/welcome` | Is the one-time welcome card pending: {pending:false}, or {pending:true, workspace_root, provider, provider_label, on_host, platform}; never carries the password; `Cache-Control: no-store` |
| GET | `/api/runtime-issues` | Home’s engine error notice: `{workspace, count}` for recent errors, capped at 200 records. `?report=1` adds a bounded, redacted, unsent chat draft when errors are present. Errors logged before the last dismissal are not counted. Signed session and host-browser check required; 403 otherwise. `Cache-Control: no-store`. |
| POST | `/api/runtime-issues/dismiss` | Home's Dismiss on the engine error notice: errors logged so far stop counting (stamped in `.runtime/runtime_issues_dismissed.json`; `server_errors.log` is kept); answers the fresh `{workspace, count}`. Same signed session and host-browser check as the GET; 403 otherwise. `Cache-Control: no-store`. |
| GET | `/api/welcome/password` | {password} while the welcome marker exists and this is a host browser (loopback peer, local `Host`, exact same-origin `Origin`); 403 {reason:"not_on_host"} otherwise, 404 when nothing is pending; `Cache-Control: no-store` |
| POST | `/api/welcome/open-folder` | Open the workspace root in Finder/Explorer on the engine's machine; takes no body path; 200 {ok}; 403 not_on_host; 404 folder not found; 500 opener failed |
| POST | `/api/welcome/dismiss` | Delete the welcome marker for every device; idempotent; 200 {ok} |
| GET | `/api/vault-markdown-paths` | List workspace-relative markdown paths (file viewer resolves Obsidian wikilinks) |
| GET | `/api/vault/backlinks` | List notes whose wikilinks resolve to a given markdown path |
| GET | `/api/vault/shared-brain-graph` | Read-only, bounded [shared note clusters and citations](#shared-brain-graph) for a required `?workspace=<name>`. Complements the existing `/api/vault/graph`. |
| POST | `/api/memory/confirm-fact` | Signed browser session, `?workspace=<node.workspace>`. Send `{path: node.id, fact_id: finding.fact_id}` from `/api/vault/graph`. Only fully displayed, single-line `entry_coverage.stale_entries` findings in Ciao-owned vaults carry this opaque signed string. It binds the workspace, node, entry and exact file revision, and expires on engine restart. Returns `{"ok":true}` after stamping the selected list item `[verified: YYYY-MM-DD]` (UTC), preserving sibling ages including mtime fallback. Reload the graph after success or 409 (invalid token, changed or no longer safely confirmable); 400 malformed request or unknown workspace, 503 lock unavailable. |
| GET | `/api/vault/graph` | Vault-wide note graph (frontmatter `related:` + `[[wikilinks]]`) for the Memory Map page; optional `?workspace=` scopes to one logical workspace | `stale` means eligible for daily Care before its batch limit. `check` is `{"checked_on":"YYYY-MM-DD"}` during a vault-relative path's 30-day Care cooldown and `null` otherwise. A review clears `stale` temporarily without implying full verification or changing `age_days` or `entry_coverage`.
| GET | `/api/care-report` | Read-only Workspace care status for `?workspace=<name>` (400 for an unknown workspace): `<vault>/Workspace/Care-Report.md` parsed into {status (`ok`, `missing` = never run, `too_large` over 64 KB, `unreadable`: a symlink at any step, a directory, a FIFO or another non-regular file; the file is opened with `O_NOFOLLOW`/`O_NONBLOCK` relative to the vault and checked with `fstat`), modified_at, updated, weekly_done, weekly_retry[{id, runs}], interrupted_ids, nothing_due, malformed, steps[{id, state (`done`/`blocked`/`open`), what, evidence, verify, step_file}], needs_you[{title (the item's first sentence), detail, path (the vault-relative file from the item's `(path: …)` tail, or, for an item with no tail and an even number of backticks, its first quoted span that passes the same check (a stray tick, an over-long or space-padded span gives none) and is `AGENTS.md` or a file under a folder (backticks are then removed from title and detail); `AGENTS.md` for the workspace guide, `""` when absent or unsafe: absolute, `~`, drive-letter, backslash, empty, `.` or `..` segments are dropped), open_path (that file as the file viewer opens it, `""` for the guide or no path), section (the heading of the report that holds the item's details, from `; section: <heading>` after the tail's path or a `(section: <heading>)` tail alone: plain words up to 80 characters with leading `#` marks dropped, `""` when absent or holding a character a path may not), proposal_status (for a `Workspace/Proposals/<slug>.md` path, the file's front matter `status` read now with the same no-follow bounded read, else `""`; the page hides an item whose proposal is `applied` or `rejected`)}], notes (the `## Notes` bullets, at most 20), counts{total, done, blocked, open}, report_path, unsure_path, schedule{id, enabled, last_status, last_run_at} or null, running{since, step, index, total} or null}. `running` comes from the care schedule's `last_status: "running"`; its step is the first open `- [ ]` line only when the report was written after that dispatch. Step lines count only before the first `##` heading. 409 `{"error": "vault unavailable"}` when the vault cannot be resolved (the detail is logged, never returned). Never writes; a proposal's Reject on the care page re-reads this route and the file, and only when both still say `draft` or `ready` is it `POST /api/workspace-file` with the file's text and only its `status:` line changed; "Run care again" is `POST /api/schedule-run/{schedule.id}`, which answers 409 `already running` for the care schedule while its `last_status` is `running` |
| GET, POST | `/api/memory/unsure` | The workspace's Unsure list, `<vault>/Workspace/Unsure.md`, for Memory · Unsure. GET `?workspace=<name>` answers {workspace, path (workspace-relative, for the file viewer and a pinned chat), found (false when there is no list yet), items[{id, checked, kind (``, `observation`, `drop`, `restore`, `category`, `repo`, `rule`; lower case only), qualifier (the region, repository path or rule key), title (the first sentence of the item), text, reason, source, date, destination (the line's `to:` field: a vault note path or a region; `""` when the line has none), destination_ok (true only when `destination` is `profile` or `memory`, or a vault-relative `.md` path with no leading `/` or `~`, no `..`, `.` or dot segment, no control character, not under `Workspace/` or `automations/` and not `AGENTS.md`, compared after NFKC and casefolding with trailing dots and spaces dropped; the page shows any other value as not allowed and never approves it), section (the heading the line sits under, `""` for none), proposal (the last quoted span after the first sentence, straight or curly quotes, or the whole text when it is one quoted span: the line approving writes, or the entry a drop removes or a restore puts back; `""` when none), raw, malformed}], counts{waiting, ticked}}. Lines are split on `\n` only (one trailing `\r` stays with its line; U+2028, NEL, VT and FF do not end a line). Every `- [ ]`/`- [x]` line and every plain bullet outside fenced code is an item, in file order; a plain bullet or an empty tick line is `malformed: true` and still listed; headings and prose are never items. `id` is `<first 16 hex of the SHA-256 of the exact line>-<n>`, `n` counting identical lines from 0, so two identical lines never change together. POST `{"workspace", "op": "tick" \| "untick" \| "remove", "id"}` (body at most 32 KB; a larger `Content-Length` is refused before reading) changes that one item line: `tick` writes `[x]`, `untick` `[ ]`, `remove` deletes the line. POST `{"workspace", "op": "restore", "line", "before"?, "after"?, "section"?}` is the page's Undo of a dismissal: it adds one unticked item or discussion line (starting with `- [ ] `, `* [ ] ` or `- Discuss: `, with text, at most 4,000 characters, no character in Unicode categories Cc (tab included), Cf, Zl or Zp, nothing credential-shaped; anything else is 400 `bad_request`) after the item whose id is `after` or before the one whose id is `before`, whichever is still under the heading `section`, else at the end of that heading's part, else at the end, and changes nothing when the list already holds the exact line. It runs under the same file lock as the engine's own appends (`ciao.unsure_list`), waiting at most 2 s, and replaces the file through `ciao.file_kernel.write_queue_atomically` (the folder opened without following links and re-checked before the rename, a fresh `O_EXCL`/`O_NOFOLLOW` temp file, fsync, the file's mode kept), then answers the list as written. Every refusal is `{error, code}`: 409 `line_changed` (no item line has that id any more; read the list again), 423 `care_running` (the workspace's care schedule has `last_status: "running"`), 422 `not_plain_file` (`Workspace` or the file is a link, the file is hard-linked or not a regular file, or it resolves outside the vault), 413 `too_large` (file over 256 KB or body over 32 KB), 503 `busy` (lock held past 2 s), 503 `vault_unavailable`, 400 `bad_request` (unknown workspace, op or id, or a tick on a plain bullet), 500 `io_error`. The client names a workspace, never a path, and line text is never logged. A ticked line is applied by the next Workspace care run (`curation-pass-1-unsure.md`). Residual: the care run's agent edits the file with its own file tools, which do not take the lock; the 423 covers a run the scheduler marks running, but an attended chat editing `Unsure.md` at the same moment as a page action can still overwrite it (the agent is told to re-read the file right before each edit) |
| GET | `/api/memory/changes` | Read-only feed in `?workspace=<name>` (400 for an unknown workspace, 409 `{"error": "vault unavailable"}` when the vault cannot be resolved). Returns `{workspace, undo_log, undo_log_path, groups, week, today, care_run, managed_notes_available, learning?}`. The optional workspace summary `learning` has its own `window_days` and counts for `tasks_examined`, `repeated_patterns`, `skill_proposed`, `skill_applied`, `skill_rejected`, `automation_proposed`, `automation_applied`, `automation_dismissed` and `reuse_confirmed`. Unknown counts are null. The undo log status is `ok`, `missing`, `tail` (only the newest 512 KB), or `unreadable`. Groups are `care` (latest run) or `day`, with `date`, `at`, `entries` and `steps` for Care. Entries cover undo-log `memory-remove`, `note-edit`, `merge`; Care `care-step`, `task-closed`; `skill-suggestion`; `chat-processed`; and receipt-backed `note-created` (`area:"notes", by.kind:"user", undo:false`). A `note-created` entry has an `open_path` if the current file at the saved vault path has matching bytes; the link does not establish file identity. The historical entry remains after deletion and does not count as an undo-log line change or Care work. At most 60 groups and 300 entries, newest days first. Undo offers an attended chat with the previous text. |
| GET | `/api/memory/proposals` | Workspace-scoped, bounded, no-follow list of open proposals including `automation`. Items carry SHA-256 `revision` and file `identity`; `folder_state`, `skipped` and `truncated` qualify completeness. With `path=Workspace/Proposals/<slug>.md`, returns `{workspace,item}` for one exact proposal independent of the list cap (`draft`, `ready`, `applied` or `rejected`, with revision and file identity), or null when unavailable, invalid or unsafe. With `legacy_key=prv_<64 hex>`, returns `{workspace,item}` for an exact original unsettled 1.10 bullet or schema-1 skill record, or null when the original or its status cannot be verified. Credential-shaped records are withheld. Neither exact lookup accepts arbitrary paths or writes. Queue decisions use the attended-chat approval and conditional rejection described below. |
| POST | `/api/memory/proposal-decision` | Attended Queue rejection or undo: `{workspace,path,kind,revision,identity,op}` (`op: reject`) using the revision and file identity from `/api/memory/proposals`, or the same with `op: undo` and the returned `previous_status`, `revision`, `identity` and `receipt`. The engine resolves the workspace and vault-relative proposal slug; symlinks and non-regular or multi-link files are refused. Matching SHA-256 revision, identity and kind are required. Reject returns the actual prior status, new revision, file identity and an unguessable process-local undo receipt. Undo requires that receipt and the exact rejected bytes and identity, and restores the exact original bytes including YAML representation. Receipts index at most 128 in-memory originals and expire on eviction or restart. A conflict returns 409. Care observed running before dispatch returns 423; unavailable care state returns 503. This check is not atomic with a care run starting afterward. Managed decisions use a file lock and check the target immediately before a descriptor-relative rename. Independent editors do not take that lock: an edit in the final check-to-rename window can still be overwritten; this is not an atomic compare-and-swap against arbitrary writers. Hosts without safe descriptor-relative operations refuse these writes. |
| GET | `/api/memory/managed-queue` | Signed session; `?workspace=<name>`. Returns `{workspace, next_after, next_questions_after, questions, captures, proposals}`, with independent pages of up to 25 questions and 25 source receipts in that registered lifetime. Use `after` for source receipts or `questions_after` for questions; a cursor request reads only that stream. Source rows carry `id`, `kind`, `source_id`, `event_id`, `chat_id` and stable `group_id` (one source object). Captures include redacted `evidence`; proposals include `statement`, `status`, `revision`, `evidence_ids`, `outcome`, `care_review` (`keep`, `low_value` or null) and `basis` (`user_said`, `observed` or `inferred` for extracted proposals; null for user-staged or older ones). Dismissals appear as `status:"reviewed", outcome:"dismissed"`; archived detail appears until purged. `application_title` identifies an unresolved managed note intent; committed typed applications return `outcome:"applied"` with `note_path`. Private, discarded, legacy status-only applications and purged records are excluded. `history=1` returns only receipts with a visible proposal. `activity=1` returns waiting excerpts for Captured activity, 25 per page: those a person must handle first, then the rest, newest first, as `{workspace, next_after, manual, waiting, history, care_paused, last_check, captures}`. Each capture has `id`, `kind`, `evidence`, `title`, `project`, `chat_id`, `captured_at`, `messages` (`[{reply, text}]`, or null when the transcript is missing or differs), `check` (`automatic`, `retrying` or `manual`), `check_reason` (`linked`, `disabled`, `unsupported` or null) and `provider`. `last_check` is `{at, checked, with_suggestions}` or null. Pass its opaque `next_after` back with `activity=1`. |
| POST | `/api/memory/managed-queue` | Signed session; same workspace query. `{action:"stage",capture_id,statement}` stages one user-authored proposal. `{action:"discard",capture_id}` retracts unstaged evidence and replies `{id,status:"discarded"}`; a staged capture returns 409. `{action:"approve"|"dismiss"|"reopen",proposal_id,revision}` records a decision. Approval records `approved_unapplied`. A separate `{action:"create_note",proposal_id,revision,title,body}` confirms the approved revision and exact body, creates one ordinary note in the personal vault without replacing a file, and replies with `{id,revision,status,outcome,operation_id,note_path,undo_supported:false}`. Identical retries return the committed receipt or reconcile the original artifact. Missing or different artifacts in an uncertain operation, existing names, paused admission and stale decisions return 409. |
| DELETE | `/api/vault/note` | Permanently delete one vault note (`?path=`, the `Entry.path` string form); strips dangling `related:`/`relatedTo:` and `[[wikilink]]` references from every note that linked to it first |
| GET, POST | `/api/schedules` | List or create automations of any cadence, including `frequency: "interval"`. A target the app will not run in — the app-owned Memory project, or a memory pass — is refused with 400, and so is a `mode` field: a schedule stores no permission mode. `auto_title: true` (sent by the web form only) saves an empty `title` as the prompt's first line, then replaces it in the background with the chat titler's answer (15 s budget), only while the row still has the revision the create returned. That write bumps the revision, so a client holding the create response's revision gets a 409 on its next conditional write and refetches |
| POST | `/api/schedule-run/{schedule_id}` | Run now. A confirmed rerun can pass `?failed_dispatch=<last_dispatch_id>&revision=<revision>` to require the same failed run and routine; a change returns 409. 409 for an interval entry whose target chat has a turn in flight (refused, not queued); 400 for a target the app will not run in (the Memory project, or a memory pass) |
| PATCH, DELETE | `/api/schedules/{schedule_id}` | Update, pause/resume (`{"enabled": bool}`), or delete. A chat-owned loop (`owner_chat_id` set) cannot be paused or retargeted: either change is 400, and it ends by deletion when its expiry or run cap is reached. A PATCH is applied field by field to the stored row under a cross-process writer lock (`schedules.lock` beside `schedules.json`), so concurrent edits to different fields both land and unknown stored keys survive; a row deleted meanwhile answers 404 instead of coming back, and an unreadable store answers 503 (POST, PATCH and DELETE) without being rewritten. Checks that span several fields (project/chat target, frequency versus interval) run on the row as the caller read it, so two disjoint concurrent edits can merge into a combination neither request validated. Every schedule in `GET /api/schedules`, the create response and the PATCH response carries an opaque `revision` of its editable content (run-state stamps such as `last_status` do not move it). Send it back as `revision` in the PATCH body, or as `?revision=` on DELETE, to make the write conditional: if anything editable changed since — including an edit that was later reverted, or a delete and restore — the answer is `409 {"code": "schedule_conflict"}` with no mutation, no notification and no row contents. Without `revision`, two edits to the *same* field are last-writer-wins and a bodyless DELETE still works. The MCP `schedule` tool take the same optional `revision` and answer `schedule_conflict`. An old `schedules.json` restored by hand can revive an old revision; that is not detected. The same holds for the exact-bytes rollback of a failed workspace migration or rename: it puts the previous file back, so a revision read while that attempt was in flight can match again. The lock covers cooperating local processes only: older binaries and manual edits do not take it |
| GET | `/api/tasks?workspace=` | One workspace's board rows (`?workspace=` is required, 400 otherwise), valid tasks in board order (the manual order of each status column, see `order`) followed by one row per file that could not be read as a task — a row carrying `code` and no task fields, so a malformed file never reads as an empty board. A row carries `id`, `title`, `status`, `project_id`, `due`, `assignee`, `chat_id`, `attempt_id`, `created_by` (`"agent"` for a task the agent filed, else `null`), `created_at`, `updated_at`, `revision` and `relative_path`, and `chat_archived` whenever `chat_id` is set (the registry's answer, so an archived chat is known after a reload). The answer also carries `order`: `{version, sequences: {backlog, in_progress, in_review, done}}`, each sequence the task ids of that column in display order (version 0 until a manual order is saved), and `order_error`, `null` or a message when `Workspace/task-order.json` is unreadable (the board then lists in baseline order and `order.version` is -1, which no `expected_order_version` can match). Create, PATCH, complete, DELETE and the order route carry the same `order` and `order_error`, read after the write, so a client adopts the latest order without a second read |
| GET | `/api/tasks/{task_id}?workspace=` | One task as the store reads it now, `body` included — the list above deliberately carries no description, so this is the read an editor needs before it writes one back. The row carries `created_by` (`"agent"` or `null`) like the list. `?workspace=` is required (400 otherwise), an unknown id in this workspace is a 404 |
| POST | `/api/tasks` | File one task: `{"workspace", "title", "body", "project_id", "due"}`. `project_id` takes an id or a name and must be a project of this workspace (400 otherwise). Answers 201 with the record as stored, `body` and `revision` included |
| PATCH | `/api/tasks/{task_id}` | Edit one task at `expected_revision` (required, 400 without it): only the fields sent change — `title`, `status` (`backlog` \| `in_progress` \| `in_review` \| `done`), `project_id`, `due`, `assignee`, and `body` replacing the description wholesale. Any other key is a 400. A stale revision is a **409** and writes nothing. Optional `placement` `{before_id, after_id, expected_order_version}` (at most one anchor; neither appends) puts the task in its new column in the same write; it is valid only when the request changes the status, else 400 `task_order_invalid` (a malformed placement, both anchors, or a self or foreign anchor too). A stale `expected_order_version` is a **409** `task_order_conflict` (retryable: re-read `order`) and writes nothing; an unreadable order file is a 409 `task_order_unreadable`. Anchors are the nearest visible neighbour: `before_id` when there is a card below the drop point, else `after_id` when there is one above, else none (append); hidden tasks keep their relative order. A change with no `placement` appends to the destination column |
| DELETE | `/api/tasks/{task_id}` | Remove one task record at `expected_revision` (required, 400 without it). The record is the user's own Markdown file and this unlinks it — there is no trash. A stale revision is a 409 and the file stays. Optional `reason` (string, at most 1000 characters after trimming; a non-string or an over-long one is a 400 `invalid_task`, never truncated) is recorded with the decision in the workspace's append-only `Workspace/Task-Decisions.jsonl`, which outlives the deleted file: a `delete` row. |
| POST | `/api/tasks/{task_id}/complete` | Mark one task `done` at `expected_revision` (required). Optional `resolution` is the user's completion note and lands in the same write. This is the signed-in user's own session, so completion is theirs to make here; through the agent's `task` tool the same gesture needs the user's reason and is refused `completion_requires_user` without one or on a linked task. A task linked to a live chat or attempt is refused too — detach it first. Optional `reason` (string, at most 1000 characters after trimming; a non-string or an over-long one is a 400 `invalid_task`, never truncated) is recorded with the decision in the workspace's append-only `Workspace/Task-Decisions.jsonl` as an `approve` row when the task's attempt is `ready_for_review`; a `reason` on any other completion is a 400 `invalid_action`. Optional `placement` as on PATCH places the completed card in Done; a stale `expected_order_version` is a 409 `task_order_conflict`. |
| POST | `/api/tasks/{task_id}/order` | Reposition one task inside its own status column: `{"workspace", "before_id", "after_id", "expected_order_version"}`. `expected_order_version` is required (an integer, not a boolean; 400 `expected_order_version_required` otherwise); give at most one of `before_id` / `after_id`, neither means move to the end. Touches no task file, so task revisions are unchanged. Answers `{workspace, task, order, order_error}`. 409 `task_order_conflict` (retryable) on a stale version, 400 `task_order_invalid` for a bad anchor, 404 for an unknown task, 409 `task_order_unreadable`. Session only and acts as the user; no agent verb |
| POST | `/api/tasks/{task_id}/updates` | Append one progress note: `{"workspace", "expected_revision", "text", "send"}`. Allowed while the task is `in_progress` or `in_review`. `send: true` also delivers the note to the live attempt's chat and is refused when nothing is live. A note is not a description edit and does not complete the task. A stale revision is a 409 and writes nothing |
| PATCH | `/api/tasks/{task_id}/updates/{update_id}` | Reword one progress note at `expected_revision`: `{"workspace", "expected_revision", "text"}`. The author and recorded time stay. A stale revision is a 409 |
| POST | `/api/tasks/{task_id}/chats` | Delegate to an existing ordinary chat with `{"workspace", "expected_revision", "chat_id"}`. Returns `{workspace, task}` with an agent-owned, in-progress attempt. Watches the current turn or waits for the next one (`needs_you`); sends and queues nothing. A stale revision or conflicting owner returns 409. Use `detach` to release the attempt. `"remove": true` only removes an older reference. |
| POST | `/api/tasks/{task_id}/delegate` | Hand one task to the agent as **one ordinary chat**, at `expected_revision` (required): `{"workspace", "expected_revision", "project_id", "instructions", "provider", "model"}` and nothing else. `instructions` is the user's note for this hand-over, quoted after the description; `provider` and `model` override the workspace default for the delegated chat. An unknown provider, malformed model ID, or Claude tier alias paired with another provider returns 400 `invalid_task_field` before chat creation. A well-formed ID for a dynamic catalog can return 200 with a new chat even when the adapter does not offer it: if the adapter cannot confirm the explicit selection, the initial turn fails asynchronously in that chat without sending a prompt. There is no body key that replaces the prompt, which is built server-side from the record's own fields. `project_id` takes an id or a name in this workspace and overrides where the chat is hosted; omit it to use the task's own project, or the workspace's General. The turn runs with the **default** attendance — never `unattended`, so an approval card it raises is an ordinary Needs-you card. Answers 200 with `{workspace, created, attempt, chat_id, project_id, project_origin, task}`; `created: false` means a live attempt already existed and nothing was created or sent |
| GET | `/api/tasks/{task_id}/attempts?workspace=` | One task's whole attempt history, the live attempt first. A row is `{attempt_id, task_id, task_revision, chat_id, state, created_at, updated_at, ended_at, detail, live}`, plus `chat_archived` when `chat_id` is set (the `task` carries the same flag); `state` is one of `running`, `needs_you`, `failed`, `interrupted`, `ready_for_review`, `stopped` |
| POST | `/api/tasks/{task_id}/attempt/{attempt_id}/{action}` | One lifecycle gesture on one attempt; `{"workspace"}` plus an optional `reason` (`detach` only) are the body keys, because the gesture acts on an attempt rather than editing a record (there is no field to present a revision at). `action` is `stop` (ends the turn irreversibly; the task keeps its linkage and stays uncompletable), `resume` (continues the **same** chat under the **same** attempt; only an attempt that did not finish is resumable), `retry` (starts a **new** attempt in a new chat, leaving the previous one as history, on the provider and model the retried attempt ran on, held to the same model confirmation as an explicit delegation choice) or `detach` (stops the turn if running and clears the linkage, which is what makes the task completable again). An unknown verb is a 400 `invalid_action`; an unknown attempt id is a 404. Optional `reason` (string, at most 1000 characters after trimming; a non-string or an over-long one is a 400 `invalid_task`, never truncated) is recorded with the decision in the workspace's append-only `Workspace/Task-Decisions.jsonl` as a `reject` row when `detach` releases a `ready_for_review` attempt; a `reason` on any other verb, or on a detach of an attempt that is not `ready_for_review`, is a 400 `invalid_action`. |
| GET | `/api/webhooks?workspace=` | List a workspace's webhook triggers (public records only, never secrets) |
| POST | `/api/webhooks` | Create a webhook trigger; returns the trigger plus its one-time secret |
| GET | `/api/webhooks/{trigger_id}/receipts?workspace=` | One trigger's recorded events, newest first, at most `limit` rows (#1044), beside that trigger's `trigger_id`, `trigger_name` and the same `limit`. `?workspace=` is required (400 otherwise) and a trigger that is not that workspace's is a 404 — the same answer as an unknown id |
| PATCH | `/api/webhooks/{trigger_id}` | Update a trigger's name, instructions, or enabled flag (revision-checked) |
| POST | `/api/webhooks/{trigger_id}/rotate` | Rotate a trigger's secret; returns the trigger plus the new one-time secret |
| DELETE | `/api/webhooks/{trigger_id}` | Delete a trigger and its verifier (`?expected_revision=`, revision-checked) |
| POST | `/hooks/v1/{trigger_id}` | Webhook receiver (machine surface, bearer + `Idempotency-Key`, not the session cookie): records a durable receipt for one event and answers `202 accepted` — recorded, not dispatched; the background launch turns it into an ordinary chat in the trigger's own project. See `docs/WEBHOOK_TRIGGER_STORE.md` |
| GET | `/api/commands` | Returns `{commands, skills}` for `workspace` and `provider`. Add `chat_id` in chat or `project_id` before chat creation to include the matching workspace project's linked `skills/<name>/SKILL.md` entries. Missing, mismatched or ineligible targets contribute no repository skills. The server resolves the checkout; no path parameter is accepted. Entries contain metadata only. Case-insensitive priority: commands, installed workspace skills, linked skills, provider inventory. |
| GET | `/api/agent-assets` | List subagents, slash commands, and workspace health for Settings; `?workspace=<name>` scopes the subagent and command lists to that workspace's agent root |
| GET | `/api/workspace-health` | Scan workspace/vault/discovery-file health |
| POST | `/api/workspace-health/fix` | Apply the automatic remedies (create missing scaffold files, re-link skills); returns the fresh report |
| POST | `/api/agent-assets/subagents` | Create a workspace-owned subagent and vault mirror; the body must carry `workspace` |
| PATCH, DELETE | `/api/agent-assets/subagents/{name}` | Update or delete a custom workspace-owned subagent; `workspace` in the PATCH body, `?workspace=` on the DELETE |
| POST | `/api/agent-assets/commands` | Create a workspace-owned slash command and vault mirror; the body must carry `workspace` |
| PATCH, DELETE | `/api/agent-assets/commands/{name}` | Update or delete a custom workspace-owned slash command; `workspace` in the PATCH body, `?workspace=` on the DELETE |
| GET | `/api/housekeeping` | List the home-screen operator actions (detector pass; each carries `run_label`, `chat_label`, `chat_prompt`, and `terminal_action` / `command` — a host-terminal action id and the same command as copyable text — on a `provider-update:<provider>` tile, otherwise empty); the `mac-app-switch` tile (an installer-managed engine on an Apple-silicon Mac) leads with a *Download for Mac* external link instead |
| POST | `/api/housekeeping/{action_id}/run` | Perform one action's mechanical work, re-run detection, and return the fresh action list; unknown id is 404 |
| POST | `/api/housekeeping/{action_id}/dismiss` | Record a "not now" for an ask-style or advisory action (the GitHub star nudge, `provider-update:<provider>`, which hides the tile for the current release-tested version only, or `mac-app-switch`, which hides the *Switch to the new Ciaobot app* tile on every device for 30 days), re-run detection, and return the fresh action list; unknown id is 404 |
| GET | `/api/models` | Lists configured aliases and runtime-provider descriptors plus `provider_catalog_evidence`. Optional `workspace=<registered-name>` scopes evidence/catalog; paths are not accepted. Successful ACP catalogs are cached per provider and workspace for one hour, refreshed in the background hourly, and `?refresh=1` forces a fresh probe. ACP agents report their own per-provider catalog, read from the agent's model options (`provider_models[id]`, `provider_defaults[id]`, `provider_catalog_evidence[id]`); `model_reasoning_levels` is keyed by bare model id, and OpenCode's levels win on a shared id. A failed ACP probe serves the last good cached catalog; only a provider that has never produced one is empty for that response. Configured aliases are not availability evidence; runtime-reported evidence is not proof a generation will succeed. |
| GET, PATCH | `/api/memory/entity-types` | The vault's category list (`?workspace=` required) as `{workspace, vault, types}`, where each row is `{id, label, kind, folder, description, aliases, enabled, builtin, note_count}`. A `stale_after_days` key from an older client or an older file is ignored, since the review horizon is one number for every note. `GET` returns every effective entry, disabled ones included; `note_count` is the notes carrying that `type:` (an alias counts for its category, drift under its own spelling). A `PATCH` sends the whole desired list as `{"types": [...]}` — a row whose `id` is a shipped one is a partial override of that category's default (an omitted field falls back to the shipped default; a custom row's omitted fields take the built-in defaults instead, so send the whole list), only rows that differ from the shipped default are written to `<agent vault root>/entity-types.yaml`, and the write regenerates `VOCABULARY.md` with a `## Categories` section. 400 for a malformed body, a duplicate id, two enabled categories sharing a folder, an alias that is another entry's id, a missing label, or a delete of a custom category whose notes still name it; 500 when the file cannot be written (the old file is left in place) |
| GET, PATCH | `/api/status` | Read or update status |
| GET, POST | `/api/mac/management` | Signed-in Mac host capabilities, pending operation and latest acknowledgement. POST `{action,on}` for `setKeepAwake`, `setStartAtSignIn`, `setAutomaticUpdates` (boolean), or `{action:"checkForUpdates"}`. Only one pending action. 202 queued, 400 invalid, 409 busy, 503 disconnected. Check the matching result and host snapshot before showing success. macOS and Sparkle may still require approval on the Mac. |
| POST | `/api/mac/management/native` | Mac companion heartbeat: signed-in host browser only, loopback peer, local host and origin checks. Sends `{v:1,snapshot,result}` to report capabilities and completed actions and receive the pending request. No arbitrary commands, files or addresses. |
| GET | `/api/local/server-recovery/status` | Signed-in portable backup availability, idle state, size and password limits, scope and server-selected restore root. |
| POST | `/api/local/server-recovery/backup` | Browser-only JSON `{password, confirm:true}`. Downloads an encrypted `.ciaobak` attachment. Requires an idle installation. No path argument. A file name that restore would reject answers 400 and names the file to rename. The download is aborted after 60 s without progress. |
| POST | `/api/local/server-recovery/restore` | Browser-only multipart `file`, `password`, `confirm=true`. Validates the archive and recovers to a fresh server-selected directory. Returns the recovery location, file count and manual switch instructions. No live workspace replacement. Invalid input 400, busy 409, oversized 413. |
| GET | `/api/server/health` | Signed-in, no-store server snapshot: `{platform, version, uptime_seconds, cpu_percent, memory, disk, checks, events, alerts}`. Memory and disk report `{used, total}` bytes. Unavailable measurements are null. Checks have `id`, `label`, `status` and `detail`; checks that do not apply to the install are omitted (`reverse_proxy` off Linux, `service` when Ciaobot for Mac runs the engine); events have `time`, `level` and `message`. Alerts are stable condition codes. |
| GET, POST | `/api/server/alerts` | Signed-in server health notifications. POST `{"enabled":true}` or `{"enabled":false}` to set the server-wide preference. Returns `{enabled, available, web_push, latest}`. `latest` is null or the current incident `{event_id, time, title, body}`. Two consecutive samples open or clear each condition. Backup and provider status is cached (5 and 10 minutes), and only a new probe counts as another sample. New incidents publish `server_health_alert` on `/ws/events` and use existing Web Push subscriptions. 400 invalid preference, 409 unavailable, 503 save failed. |
| GET | `/api/startup-status` | Read startup phase progress. The payload carries `phases` (each `{name, status, message, started_at, finished_at}`), `overall_ready`, and `port_in_use` — a boolean that is `true` only when the engine could not bind its port (#1654), so a client can tell "the port is taken" from "still starting" without reading a phase's prose. A real engine also reports `startup_id` and `pid`: the opaque ID is fresh per engine run and correlates with the held runtime lock; it is not authentication or a control capability. Bare/test apps without a real startup tracker omit both fields. No paths or credentials are returned. |
| GET | `/api/setup-status` | Read first-run setup checks, provider readiness, and the engine HTTP port |
| GET | `/api/package/status` | Read installed package version and best-effort latest GitHub release version. Supported Linux services include `linux_update: {automatic, phase, version}`. Phases: `idle`, `staging`, `waiting`, `restarting`, `updated`, `rolled_back`, `failed`. |
| POST | `/api/package/linux-update` | Signed-in Settings action. `{"automatic":true}` or `false` as the value saves the preference (200); `{"version":"X.Y.Z"}` confirms the offered stable release (202). Returns the Linux update state. Invalid request 400, unsupported host, busy or stale release 409, preference write failure 503. |
| GET | `/api/package/changelog` | List commits between the installed and latest release for the update prompt |
| POST | `/api/package/update` | Return update guidance for the installed package; an installer-managed engine is not updated by the engine: on macOS Ciaobot for Mac updates it (Sparkle), on Linux run `ciao update` (it re-runs the latest installer, see [docs/LINUX.md](docs/LINUX.md)) |
| POST | `/api/setup/finish` | Finish first-run setup from bootstrap mode |
| GET | `/api/setup/list-dirs` | List local subdirectories for the setup wizard folder picker (bootstrap mode, localhost only) |
| GET | `/api/setup/inspect-folder` | Probe a candidate workspace folder for vault mode and any nested workspaces (bootstrap mode, localhost only) |
| POST | `/api/setup/mkdir` | Create a folder from the setup wizard folder picker (bootstrap mode, localhost only) |
| GET | `/api/workspace-move` | The install workspace path, whether this browser may move it (`local`), whether this engine is the one inside Ciaobot for Mac (`app`), a `cloud_sync_warning` sentence (empty unless the workspace is in a cloud-synced folder), and the last move's record |
| GET | `/api/workspace-move/dirs` | List local subdirectories for the Move workspace folder picker (host browser only: loopback peer, local `Host`, exact same-origin `Origin`) |
| POST | `/api/workspace-move/plan` | Dry-run moving the install workspace to `{target}`: `{ok, refusals, warnings}` (host browser only: loopback peer, local `Host`, exact same-origin `Origin`) |
| POST | `/api/workspace-move` | Start moving the install workspace to `{target}`: detached drain, stop, move, repoint, restart (host browser only: loopback peer, local `Host`, exact same-origin `Origin`; 202). In Ciaobot for Mac (`app: true`) the engine drains, restarts itself and moves the folder before it boots again; it repoints the app-owned workspace pointer and starts no launchd job. 409 when another move holds the move lock. There is no cancel while it drains (up to 600 s, with new-chat admission closed), and chats paused on a question form are not counted as active (same as the Settings restart drain) |

| GET | `/api/stats` | Usage statistics for one workspace: `?workspace=<name>` (required, a registered workspace, else 400) and `?range=today\|yesterday\|7\|30\|90\|365` (default 30, anything else 400). Calendar days use the engine's local timezone; today compares with yesterday, yesterday with the day before. `range_days` is 1 for both. The fixed 364-day `daily_messages` heatmap is independent of the selection. Chat and message figures include recorded schedule, loop and webhook turns, excluding helpers, retries and internal wakes; unattributed older unattended turns cannot be counted reliably. Returns `{workspace, range_days, generated_at, today, totals, previous, daily_messages, projects, hours, models}` computed from existing stores (`ciao/usage_stats.py`); completed local days are cached in memory, today is live. For every range, `today`, `totals` and `previous` include `tasks_created` (once per valid task at `created_at`, regardless of status or repeated completions) and `tokens` (reported input plus output). `today.avg_tasks_created_30d` and `today.avg_tokens_30d` are daily means over the preceding 30 complete local days, including zeros, rounded to one decimal. The response also includes `managed_notes:{user}`: the count of committed user-confirmed notes in the same selected period (`null` when receipts are unavailable), read live. This does not backfill historical or Care activity. |
| GET | `/api/workspaces` | List configured logical workspaces |
| GET | `/api/shared-brain-folders` | Signed-in folder navigation on the engine host. `?path=` defaults to home; returns `{path, display_path, parent, dirs: [{name, path}], home}` with visible subdirectories. Absolute paths are used exactly, including explicitly entered hidden paths. On a Mac with iCloud Drive, the home listing starts with an `iCloud Drive` entry pointing at its real folder. |
| GET | `/api/workspaces/{name}/shared-brains/preview` | Read-only inspection with `?path=&revision=`. The revision comes from the shared-brain list; a stale workspace or list returns 409. Returns `{path, name, kind, sync, sync_unavailable}` with a folder-derived name, `kind` of `folder`, verified `git` or unverified `git_metadata`, and `sync` of `{origin, approval}` or `null`. The shown origin preserves the transport, port and path spelling and omits credentials. Does not link or fetch. Send `sync_approval` with the revision only after the operator opts into Git updates. |
| POST | `/api/workspaces/{name}` | Add or update a logical workspace config. A genuinely new workspace registers workspace-scoped onboarding at `runtime` before registry persistence and adds `onboarding_target: {kind: "workspace", name}` to the response; updating an existing workspace does not register progress. Restore does not create progress; reusing an archived name is a new creation. |
| GET | `/api/workspaces/{name}/shared-brains` | Live state of each shared brain the workspace links: `{shared_brains: [{name, kind, enabled, identity, path, origin_changed, missing, problem, setup, branch, head, head_date, dirty, upstream, fetched_at, last_update}], revision}`; `setup` is `empty`, `unfinished`, `existing`, `unavailable`, or "" when the link is off or has a problem; `problem` is "" or why the folder cannot be used now (`missing`, `moved` for a symlink, `not_a_checkout` for a missing or linked-worktree `.git`, `outside_install` for a link kept from before it moved into the install or a vault, `approval_needed` when the checkout has no saved approval, `unsafe_config` for a folder whose own git settings are outside the allowlist or whose branch fetches from a remote other than origin, `origin_changed` when its origin no longer gives the linked identity), and git is not read then, `[]` when none. Read-only; 404 `{"error": "unknown workspace"}` for an unknown name. |
| POST | `/api/workspaces/reorder` | Persist a new workspace order: body `{order: [name, ...]}` must list every registered (non-archived) workspace exactly once, else 400. The order is the registry's list order: it drives the switcher, the 1-9 shortcuts and every workspace list. Returns the `GET /api/workspaces` payload. When no workspace is named `personal` the first one is the main workspace and stays first: an order that would change it is refused with 409. A restored workspace is appended last |
| POST | `/api/workspaces/{name}/archive` | Archive a workspace: unregister it, archive its chats, take its user schedules (chat-owned loops are not taken: they are deleted with their chat in the same pass), and move its folder intact into `<install>/.archived-workspaces/<name>-<YYYYMMDD-HHMMSS>/`. Refuses the primary or last workspace, a workspace with a running chat or one still stopping (before anything moves), and layouts it cannot move safely (409). If search cleanup fails after archival, the response includes the archive ID, an error, and a null search-row count (503 for a busy connected index, otherwise 500). After resolving the error, restore that archive and archive the workspace again to retry cleanup. |
| GET | `/api/workspaces/archived` | List archived workspaces, newest first: `{archived: [{id, name, archived_at, path, layout, color, default_provider, disallowed_tools, schedules, schedules_dropped, restorable, blocked_reason}]}`. The settings and `schedules` count are what a restore would apply after validation (`archive.json` syncs through git, so it is treated as untrusted); the PWA shows them in the restore confirmation |
| POST | `/api/workspaces/archived/restore` | Restore an archived workspace (`{id}`): move its folder back, re-register it, and put its schedules back **paused**. Every registry field and schedule row is rebuilt from validated metadata: invalid schedules and system rows are dropped, and restored ones are pinned to the workspace; chat-owned loops are never in an archive, so none comes back. Refuses when the name or the folder is taken, or when the archive's vault location is not inside the restored folder (409). Response `restored: {id, name, path, schedules, schedules_paused, schedules_dropped}` |
| GET | `/api/settings/providers` | Read each provider CLI's connection status. Each installed row carries `mcp_command`, the CLI's launch command (`claude`, `opencode`, `codex` or `agy`; the bare word when the user's terminal resolves it, else the binary by absolute path, shell-quoted) and `mcp_slash`, the command the in-app terminal types after launch to open the MCP view (`/mcp` for Claude Code, Codex and Antigravity CLI, `/mcps` for OpenCode). The OpenCode row includes `credential_inventory` as described below; successful responses are `Cache-Control: no-store`. |
| POST | `/api/settings/providers/{provider}/{action}` | `disable` and `enable` persist an engine-wide preference and return the updated connection row. Disabled CLIs remain visible in Settings (`state: disabled`), are skipped during discovery, and reject connection actions with 409. `connect` launches a host terminal only for a host browser. Remote Codex returns 202 `{ok, launched:"browser_terminal", mode:"device_auth", device_auth:true, command, fallback_command}`. Other remote logins return 403 `not_on_host` with `command`. Settings uses the in-app terminal and polls `sign-in-status` for the selected provider without inventory. Free models alone do not confirm sign-in. Connection rows may include `terminal_command` for install or repair and `device_auth_command` for device login. `logout` signs out. A successful OpenCode `verify` includes the inventory and `Cache-Control: no-store`, and invalidates all workspace model caches before probing. Later model reads fetch again; existing pickers must refetch, running chats are not restarted, and responses may arrive out of order. |
| GET | `/api/push/public-key` | Read VAPID public key |
| POST | `/api/push/subscribe` | Store push subscription |
| POST | `/api/push/unsubscribe` | Remove push subscription |
| GET | `/api/push/subscription` | Check one subscription |
| GET | `/api/local/status` | Workspace git state: `git_repo`, current `branch` (nullable), dirty |
| POST | `/api/local/handback` | Commit pending work, pull from origin, push the current branch |
| GET | `/api/local/backup` | Memory-backup status: `state`, `scope`, `branch`, sanitized `remote` and `last_remote`, `enabled`, `interval_s`, last attempt/success, `pending_changes`, `pending_commits`, `reason` (read-only) |
| PATCH | `/api/local/backup` | Turn the memory backup off/on (`enabled`) or pause/resume it (`paused`); persists across a restart |
| POST | `/api/local/backup/run` | Back up now, through the same serialized path the five-minute loop uses |
| GET | `/api/local/backup/setup-prompt` | The canonical setup prompt plus the trusted `context` it was rendered from (read-only, entirely local) |
| POST | `/api/local/backup/setup-chat` | Open (or re-enter) a setup chat and **send** the prompt into it; idempotent |
| GET | `/api/addresses` | Where other devices can open this engine: the Tailscale Serve HTTPS URL first when one exists (`kind: trusted`, `secure: true`), then LAN/Bonjour HTTP URLs (`kind: lan`), then localhost (`kind: loopback`). Session-protected; URLs never carry a password or token |
| GET | `/api/voice-models` | Signed session. `{"models":["fluid-speech-pro","cohere-nano","phonon-40m-de"]}` lists verified optional installations on this Mac. Empty on other hosts. No paths, bundled voices, downloads from upstream or inference. `Cache-Control: no-store, no-transform`. |
| GET | `/api/voice-models/{model_id}/files/{index}` | Signed session. Zero-based decimal file index in the client's pinned catalog (Fluid manifest order or Swift `VoiceModel.files` order). Returns the entire raw `application/octet-stream` file with exact `Content-Length`, no compression and `Cache-Control: no-store, no-transform`. Missing, invalid or unknown model/file: 404. The client verifies each file before installing it for offline use. |
| POST | `/api/admin/snapshot` | Git add, commit, and push snapshot |
| POST | `/api/admin/deploy` | Reinstall deps, rebuild frontend, and restart with latest code (source checkout; refused on a bundled-app or installer install. Settings offers it only where the host is not restart-only, i.e. `/api/local/status` reports `restart_only: false`) |
| POST | `/api/admin/restart` | Drain active chat work and restart the installed engine without pulling or rebuilding code (authenticated) |
| POST | `/api/admin/drain` | Close admission for new turns ahead of an engine update or workspace move. The body `{"owner": "<operation id>"}` is required (400 without it) and a drain belongs to one owner (409 for another while held). The Linux supervisor adds `require_existing: true` to verify a held claim; missing ownership or remaining chat blockers return 409. Returns `{draining, active_chat_ids, schedule_work_count}`; a missing count means busy. Loopback only, no session. |
| POST | `/api/admin/drain/cancel` | Reopen admission after a drain timed out; the same `owner` body is required and only the owner reopens its drain (409 otherwise); returns `{draining: false}` (loopback-only, no session; used by `ciao update apply` and the workspace move job; if the job that owns a drain died without cancelling, send the cancel with the owner recorded in its operation file, or restart the engine) |
| GET | `/api/admin/restart-blockers` | Chats a restart/stop would interrupt: `{restart_blockers: [{chat_id, reasons}]}`, reasons ⊂ streaming, background_work, open_question, open_permission (loopback-only without session; session otherwise; used by `ciao service` and Settings → Server → Restart) |
| GET | `/api/service/login` | Whether the engine service starts at the next sign-in, as the machine reports it |
| PATCH | `/api/service/login` | Turn that start-at-sign-in state on or off for this engine's own service (`{"enabled": bool}`) |
| GET | `/api/admin/skills` | List skills labelled as custom or stock; merged across every agent root, or one workspace's root with `?workspace=<name>` |
| POST | `/api/skills/import` | Import a skill from a validated zip (multipart `file`; validates zip-slip, one SKILL.md, frontmatter). A SKILL.md over the 15KB context budget imports with a note on `warnings`/`message` |
| WS | `/ws/chat/{chat_id}` | Per-chat AG-UI 1.0 events and Ciaobot controls over a signed, same-origin socket |
| WS | `/ws/events` | Global event socket |
| WS | `/ws/terminal/{session_id}` | The browser terminal's byte stream: cookies only, the terminal policy + signed session + live grant before the socket is accepted, then `attach` → `ready` → replay → live `output` frames |

`healthy` means a reliable scan found no actionable items. `needs_attention` means a reliable scan found findings. `error` means one or more required inputs could not be inspected reliably; `total_issues` includes those scan errors, while `total_errors` counts them separately. Each section object contains its detailed counts, findings, and local errors. An unexpected handler failure returns HTTP 500 with `{"error":"failed to run AI OS audit"}`.

The workspace-move operation record includes `denied` and, when launchd observed it, `startup_exit_code`. A destination access denial or engine startup exit 78 is captured before rollback; the source engine's successful restart can clear the shared denial notice without erasing the operation's diagnosis.

`provider_catalog_evidence` is keyed by `claude` and `opencode`; each value is `{status: "observed"|"unknown", source: "claude_initialize"|"opencode_catalog"|null, models: [{id, label, description?}], reason: "not_observed"|"expired"|"invalid_response"|"no_models_reported"|null}`. Claude evidence is passively captured from `get_server_info()` after an already-authorized chat connection, scoped to its SDK working directory and retained in process memory for 300 seconds. Missing/malformed/expired evidence has no models. `description` is present when the agent describes an entry; Claude Code describes its `default` entry by the concrete model it runs, which the PWA shows as that entry's name. The `provider_models`/`models` fields remain configured aliases and must not be represented as account availability; observed catalog metadata is not generation-verified.

OpenCode `credential_inventory` is `{status, providers}`. Status is `complete`,
`partial` (entries omitted or truncated), or `unknown` (the list could not be
read; providers is empty, not proof of no connections). Each provider has only
`id`, `name`, `auth_types` (`oauth`, `api_key`, `environment`, or `unknown`),
`configured: true`, and `verified: null`. It describes CLI-reported
configuration, not successful authentication. Only the first 100 providers and
32 connections per provider are examined; IDs and names are bounded to 128
characters and filtered for control characters. IDs and names are nevertheless
untrusted user-visible metadata: a deliberately embedded secret cannot be
detected. Credential labels, values, account details and raw errors are not
included. Ollama appears when the CLI lists its connection, not merely because a
local model is discoverable. If a workspace startup is quarantined, the operator
must ensure the old server/tree is stopped before restarting the engine; restart
alone does not prove termination.

Chat metadata includes `unsure_discussion: true` when the chat came from an
Unsure discussion, including after archive or loss of the link. Absence means
the origin was not recorded. This flag does not establish that a finding still
exists or was resolved. A current link is proven by the Unsure list's
`discussion_chat_id`. If more than one live chat claims the same finding, the
list omits that link and opening a discussion for the finding returns 409
rather than choosing a chat.

### Workspace care discussions

`GET /api/care-report` includes `schedule.last_run_chat_id` when a schedule
exists. It identifies the latest active or archived run registered in that
workspace, or is `""` if the run is unavailable or belongs elsewhere.
Project chat lists exclude Workspace care runs before archive pagination and
counts. Chat search excludes them before scanning. `/api/menubar-chats`
omits them from both tray and widget lists and their attention counts.
The `/api/chats` catalog and direct chat links still include these runs.

`GET /api/care-report` can add an aggregate shared-brain coverage note to
`notes` and fixed follow-ups to `shared_suggestions` (`[{text, count}]`) for
that exact report revision, even when the private checklist has nothing due. Project-scoped links contribute counts only.
No shared titles, paths or excerpts are included in those summaries.

`GET /api/care-report` includes an opaque `care_key` on findings and steps,
and `chat_id` when an active discussion is linked. Pass the key on
`POST /api/projects/{project_id}/chats` in that workspace's General project.
A stale key or an existing discussion returns 409; refresh and open the
current chat. Only a newly created chat receives the initial message.

Archiving or deleting a linked discussion requests a verification of the
workspace's open findings when care is enabled. The report shows `running`
during verification. This uses the care provider without consuming the daily
run or changing its schedule. The report remains the source of open items;
closing a discussion alone never resolves one.

## Shared brain graph

`GET /api/vault/shared-brain-graph?workspace=personal` requires a signed-in
session and returns `Cache-Control: no-store`. Missing workspace is `400`,
unknown workspace `404`, a changed registration `409` (retry), and an
unreadable registry `503`. Errors have `{"error": "<message>"}`.

```ts
type Edge = {source: string; target: string}
type SharedBrainGraph = {
  workspace: string
  brains: Array<{
    id: string
    name: string
    kind: 'folder' | 'git'
    status: 'available' | 'disabled' | 'unavailable'
    truncated: boolean
    nodes: Array<{id: string; title: string; type: string; degree: number}>
    edges: Edge[]
  }>
  connections: Edge[]
  citations: Edge[]
  citations_truncated: boolean
}
```

`brains` is in registration order. Disabled rows carry empty arrays and
`truncated: false`; unavailable rows carry empty arrays and `truncated: true`.
`connections` joins the workspace name to each enabled
brain ID, including unavailable ones; these edges mean “linked in Settings.”
Neither these connections nor `citations` contribute to the `degree` of a
shared note. `available` means the opened folder matches its private
registration pin and does not overlap a protected workspace, vault or runtime
root. On macOS the pin is the volume UUID, persistent 64-bit directory ID and
creation time, all read from the open descriptor. Preview-era macOS pins
without a volume UUID require unlinking and adding the folder again in
Settings. On Linux the pin remains device, inode and birth time, using
descriptor `statx` for birth time where supported. Linux also requires the
opened mount to report `/`
as its backing root and checks all placements of the same backing filesystem
against protected roots from the pinned registry. A placement beneath a
protected root or ambiguous mount ancestry makes the brain unavailable, even
when its linked path is outside that root. This includes subtree binds and
subvolumes reported as subtree mounts. An alternate placement whose parent
cannot be traversed, or whose mount ancestry passes through a subtree mount
(including a Btrfs subvolume), cannot be proved disjoint. The graph then
returns the brain as `unavailable` with no notes. If the parent and mountpoint
metadata can be verified, the mountpoint's contents do not need to be readable.
A subtree mount outside the ancestry of all placements of the backing
filesystem does not affect the result.

Released 1.10.x had workspace vaults and no shared-brain links to migrate.
An archive restore does not approve a folder for map reads or approve Git
updates. To populate the map again, unlink and add the folder in Settings on
a supported filesystem. The endpoint never approves the folder now at a
previous path, and filesystems without the required identity evidence remain unavailable.
Git links must also have their own `.git` directory and an unambiguous
`remote.origin.url` matching the exact approved destination. Git parses only
bounded snapshots of `.git/config` and active `.git/config.worktree` from
stdin, with includes disabled. Git interprets `extensions.worktreeConfig`:
a bare setting enables the extra file, an explicitly empty value disables it,
and malformed or duplicate settings are refused. The endpoint does not run
Git against the checkout or contact a remote.

`brains[].edges` are undirected relationships between returned notes of the
same brain, from exact `related:`/`relatedTo:` paths (an omitted extension is
accepted only when unique in a complete scan) or relative Markdown links.
`citations` are directed, between notes in distinct scanned brains or from the
workspace's own vault to a shared note. Accepted spellings are
`related: ['team:Guide/Onboarding.md']`,
`[Onboarding](team:Guide/Onboarding.md)`, and a dedicated
`` Source: `team:Guide/Onboarding.md` `` line (optionally a bullet). A citation
must name the currently linked brain and the exact case-sensitive, root-relative
filename including extension. Markdown link destinations decode URL path
escapes; frontmatter and `Source:` use the literal filename. Code blocks,
inline code examples and HTML comments do not create edges. Both ends must be
sampled; an own-vault source ID uses the
existing `/api/vault/graph` note ID, and clients should only draw it when the
node exists in the current graph response. `citations_truncated` means an
enabled brain was unavailable, the sample was partial, or the citation edge
budget was exceeded. It can be true even when no notes or citations were
returned.

Shared IDs are opaque and scoped to the link lifetime. The only text exposed
for shared notes is a display title (up to 160 characters) and type (48); no
note body, absolute paths, checkout identity, or file open/edit/delete handles.

Caps: five registered brains, 96 nodes and 192 internal edges per brain, and
192 citations per response. The own-vault citation sample is capped at 192
notes. Per root, traversal considers up to 2,048 directory entries and 12
directory levels (relative paths at most 512 characters), and opens up to
192 candidate notes per shared brain or 384 for the own-vault sample. Notes
larger than 32 KiB are skipped; frontmatter above 8,192 characters and Markdown
blocks or reference definitions with a physical line over 2,048 characters
are skipped for edges. Git config
is capped at 32 KiB. Shared `.md` and
`.markdown` files are supported; the own-vault sample uses `.md` to match the
personal map. Hidden paths, generated and bookkeeping files, and hardlinks,
symlinks, other non-regular files, and descendants crossing another mount
are refused. `.ciaoignore` is read with the same
32 KiB cap, within a 64-rule, 128-character-per-rule budget (at most one `**`
and one other `*` per pattern); an unreadable or over-budget ignore file makes
the affected shared brain unavailable rather than including files it may exclude.

## Agent recipes

### Shared-brain evidence and consent

### Restart an installed server

`POST /api/admin/restart` uses the backend's existing chat-drain lifecycle and
does not run git, pip, npm, or frontend builds. Settings chooses this action when
`/api/local/status` reports `restart_only: true`: every Linux host (source
installs there are updated by the administrator), a legacy bundled-app or
installer install, and any install that is not a deployable source checkout.
A deployable macOS source checkout retains
`/api/admin/deploy`, which returns 400 up front on an installed (non-checkout)
engine.

```sh
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/admin/restart"
```

Concrete curl examples for the in-session agent acting on the local API. Auth once, reuse the cookie jar.

**Auth**

```bash
source .env
curl -sS -c /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/auth" \
  -H 'content-type: application/json' \
  -d "{\"token\":\"$PWA_AUTH_TOKEN\"}"
```

Reuse the jar with `-b /tmp/ciao.jar` on every other call. The Origin/Referer same-origin check is skipped when those headers are absent, so plain curl works.

**Browser terminal sessions**

Use `?workspace=<registered-name>` to list, or `{"workspace":"<registered-name>"}` (optionally `"location":"workspace"`) to create, without a chat or project. The engine resolves the registered workspace's agent root; workspace names group sessions but are **not an authorization boundary**. A removed workspace cannot be listed or used to create a session; existing sessions remain reachable by ID, and recreating the same name exposes them in that group's list. A successful create supplies no command or input: shell startup files may execute, and subsequent commands are manual. Settings integration comes later. The existing four-session limit, 256 KiB in-memory replay per session and 900-second detached lifetime apply; transcripts are not persisted. Grant revocation disconnects the browser, not the shell or its children.

`/api/terminal/sessions` opens, lists and ends the shells the browser terminal runs. The three routes carry the terminal's own door: the request must declare this engine's exact `Origin` (a `curl` sends it explicitly — the terminal's policy, unlike the app's, refuses a request that declares no source at all), it must carry the signed session cookie, and it must carry a live terminal grant. The grant comes from `POST /api/terminal/unlock`, which asks for no secret — the signed-in session is the terminal's trust boundary — and leaves its cookie in the same jar; without it every one of the three routes answers `403 locked`.

The body and the query name a *target*, never a folder and never a command: exactly one of `chat_id`, `project_id`, or `workspace`, and the engine resolves the folder itself. The list also answers `locations`, the folders a new shell may start in. For a chat or project, these are the workspace and the linked repository when there is one; a create may pick one with `"location": "workspace"` or `"repo"`. For a workspace target, the only location is `"workspace"`, at the registered workspace's agent root; `"repo"` is unavailable. A record answers `{session_id, folder, cols, rows, seq, attached, exited, exit_code}` — no output bytes and no connection id.

```bash
# Get the terminal grant. It takes no body: the signed-in session is the
# terminal's trust boundary, so there is no password to send. The grant
# cookie lands in the jar next to the session cookie.
curl -sS -c /tmp/ciao.jar -b /tmp/ciao.jar -X POST \
  "http://localhost:${PWA_PORT:-8443}/api/terminal/unlock" \
  -H "origin: http://localhost:${PWA_PORT:-8443}"

# The sessions opened for one chat, and the ones opened for one project.
curl -sS -b /tmp/ciao.jar \
  "http://localhost:${PWA_PORT:-8443}/api/terminal/sessions?chat_id=$CHAT_ID"
curl -sS -b /tmp/ciao.jar \
  "http://localhost:${PWA_PORT:-8443}/api/terminal/sessions?project_id=$PROJECT_ID"

# Open one. The shell is started in the folder the engine resolves for
# that target; the window is the manager's own.
curl -sS -b /tmp/ciao.jar -X POST \
  "http://localhost:${PWA_PORT:-8443}/api/terminal/sessions" \
  -H "origin: http://localhost:${PWA_PORT:-8443}" \
  -H 'content-type: application/json' \
  -d "{\"chat_id\":\"$CHAT_ID\"}"

# End it: the shell is closed and the record removed. A second end is a 404.
curl -sS -b /tmp/ciao.jar -X DELETE \
  "http://localhost:${PWA_PORT:-8443}/api/terminal/sessions/$SESSION_ID" \
  -H "origin: http://localhost:${PWA_PORT:-8443}"
```

**Browser terminal stream**

`WS /ws/terminal/{session_id}` carries a session's bytes to the browser. It is a WebSocket, so `curl` cannot speak it: use a WebSocket client that can set the cookies and the `Origin` header. The credentials are the same ones the HTTP half uses — the signed session cookie and the `ciao_terminal` grant cookie, both from the jar above — and **nothing in the query string is a credential**.

The handshake answers with a close code, never a body: `4403` (the terminal policy: a foreign origin, or plain HTTP from a remote browser), `4001` (no signed session), `4401` (no live grant), `4404` (no such session). Once accepted, the first client frame must arrive within five seconds and must be exactly the attach frame; anything else is `4403`.

```text
→ {"type":"attach","offset":0,"takeover":false}   # offset = bytes already consumed
← {"type":"ready","session_id":"…","folder":"…","cols":80,"rows":24,
   "seq":42,"replay_start":0,"truncated":false}
← {"type":"output","start":0,"end":42,"data":"<strict base64>"}   # the replay, in chunks
← {"type":"replay_end","seq":42,"truncated":false}
← {"type":"output","start":42,"end":57,"data":"<strict base64>"}   # live output
← {"type":"exit","code":0}                          # the shell ended
→ {"type":"input","data":"<strict base64>"}        # at most 64 KiB decoded
→ {"type":"resize","cols":120,"rows":40}
→ {"type":"ping"}  ← {"type":"pong"}
```

The rules a client has to hold to:

- **Offsets are absolute byte counts**, not indices: `[start, end)` is the half-open range the `data` covers, and `seq` is where the stream has reached. The client's own cursor advances only over the bytes the server actually sent — `ready.seq` is a snapshot, not a command to skip ahead.
- **`truncated` means the bytes before `replay_start` are gone** (the ring holds 256 KiB). The client resets its renderer and replays from `replay_start`; it must not patch a gap. A live read that fell behind the ring is refused: the socket closes with `4413` and the client reconnects and replays.
- **One controller per session.** The first attachment holds it; a second connection needs `"takeover": true` and is otherwise closed with `4409`, and a takeover displaces the old attachment with a `4409` of its own.
- **A frame the protocol does not describe** — an unknown type, a missing or extra key, a bad base64 payload, an input over 64 KiB — is answered with `{"type":"error","reason":"bad_frame"}` and a `1002` close. Nothing is kept per frame.
- **A refusal the manager makes about the frame** (a resize out of the window's bounds, a full input backlog) is `{"type":"error","reason":"invalid_size"|"capacity"}` and the socket stays open.
- **A disconnect detaches; it never ends.** The shell keeps running and the session stays recoverable for its detached lifetime. Only `DELETE /api/terminal/sessions/{session_id}` kills a shell.

```bash
# The stream is a WebSocket: the same jar's cookies, the same Origin, and
# the session id the HTTP half handed out.
websocat -H="Origin: http://localhost:${PWA_PORT:-8443}" \
  -H="Cookie: ciao_session=$SESSION_COOKIE; ciao_terminal=$TERMINAL_COOKIE" \
  "ws://localhost:${PWA_PORT:-8443/ws/terminal/$SESSION_ID"
```

**Agent assets**

Subagents, commands and skills belong to ONE workspace, named by the `workspace`
field (or `?workspace=` on a bodyless request). A write that omits it, or names a
workspace that is not registered, is a 400 — it is never redirected to the
install root, so an asset cannot land somewhere you did not ask for. A read with
no workspace (or an unknown one) falls back to the whole install.

```bash
# Inspect one workspace's subagents, commands, and the install-wide health block.
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/agent-assets?workspace=personal"

# Inspect workspace/vault health only.
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/workspace-health"

# Create a workspace-owned subagent.
# Writes subagents/<name>.md, mirrors a vault note under memory-vault/Workspace/Subagents/,
# then syncs the subagent into .claude/agents/.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/agent-assets/subagents" \
  -H 'content-type: application/json' \
  -d '{"workspace":"personal","name":"pr-reviewer","description":"Review pull-request diffs for regressions.","prompt":"Inspect the changed files, identify concrete risks, and report findings first."}'

# Update or delete a custom subagent. Installed/system subagents are read-only.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/agent-assets/subagents/pr-reviewer" \
  -H 'content-type: application/json' \
  -d '{"workspace":"personal","description":"Review pull-request diffs for regressions.","content":"# Pr Reviewer\n\nInspect changed files, identify concrete risks, and report findings first."}'
curl -sS -b /tmp/ciao.jar -X DELETE "http://localhost:${PWA_PORT:-8443}/api/agent-assets/subagents/pr-reviewer?workspace=personal"

# Create a workspace-owned slash command.
# Writes commands/<name>.md, mirrors a vault note under memory-vault/Workspace/Commands/,
# then syncs it into the provider-native command locations.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/agent-assets/commands" \
  -H 'content-type: application/json' \
  -d '{"workspace":"personal","name":"decision-record","description":"Turn notes into a decision record.","argument_hint":"<notes>","prompt":"Convert $ARGUMENTS into a concise decision record with context, decision, and consequences."}'

# Update or delete a custom slash command. Installed/system commands are read-only.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/agent-assets/commands/decision-record" \
  -H 'content-type: application/json' \
  -d '{"workspace":"personal","description":"Turn notes into a decision record.","argument_hint":"<notes>","content":"# Decision Record: $ARGUMENTS\n\nConvert $ARGUMENTS into a concise decision record with context, decision, and consequences."}'
curl -sS -b /tmp/ciao.jar -X DELETE "http://localhost:${PWA_PORT:-8443}/api/agent-assets/commands/decision-record?workspace=personal"
```

**Housekeeping (operator-action strip)**

```bash
# List the home-screen operator actions. Each carries run_label, chat_label,
# and chat_prompt; the browser renders the buttons and seeds the chat itself.
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/housekeeping"

# Run one action's mechanical work. The response re-runs detection and returns
# the fresh action list so the client cannot render a stale strip.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/housekeeping/vault-vocabulary/run"

# Record a "not now" for an ask-style action (e.g. the GitHub star nudge). The
# response re-runs detection and returns the fresh action list.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/housekeeping/github-star/dismiss"

# Record a "not now" for the Mac app switch: hides it on every device for 30 days.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/housekeeping/mac-app-switch/dismiss"

# Hide the "Update OpenCode" tile until a release is tested with a newer version.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/housekeeping/provider-update:opencode/dismiss"
```

**Projects**

```bash
# Create — returns the project dict with `project_id`. `workspace` is any configured workspace name.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/projects" \
  -H 'content-type: application/json' \
  -d '{"name":"Home reno","workspace":"personal","context":""}'

# Update — any subset of: name, context, vault_folder, repo_path ("" unlinks). The running server owns
# `.runtime/web_projects.json`; for renames, use PATCH here (not a hand-edit of
# the file), or the next request will race with the server and create a duplicate.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/projects/$PID" \
  -H 'content-type: application/json' \
  -d '{"context":"Track the kitchen rebuild"}'

# Link a local git checkout (must be the checkout's top level; 400 with the reason otherwise).
# The app's MCP review passes require_canonical_repo: true. If resolving the
# path changes it, PATCH returns 409 with canonical_repo_path and changes nothing.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/projects/$PID" \
  -H 'content-type: application/json' \
  -d '{"repo_path":"/Users/me/repos/myapp"}'

# Candidate checkouts for the picker (read-only).
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/repos/candidates"

# Reorder — `order` is the new top-to-bottom sequence of the workspace's
# reorderable projects and must be an exact permutation of them (400
# `project_order_invalid` for a missing, unknown, foreign, pinned or duplicate
# id). General and auto-managed projects are not in the list. `expected_order`
# is the sequence you last saw; when it is stale the call fails with 409
# `project_order_conflict` and the current `order`, and nothing changes.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/projects/reorder" \
  -H 'content-type: application/json' \
  -d '{"workspace":"personal","order":["proj-b","proj-a"],"expected_order":["proj-a","proj-b"]}'

# Complete (vault-backed only) — moves the vault folder to projects/completed/ and deletes the PWA project.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/projects/$PID/complete"

# List completed projects (read-only scan of projects/completed/). Optional ?workspace=<name>.
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/projects/completed?workspace=work"

# Restore a completed project — moves its folder back to active/, flips status to active.
# Body keys: workspace (configured name) and stem (the completed folder name).
# Auto-discovery recreates the PWA project; the original chats stay archived.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/projects/completed/restore" \
  -H 'Content-Type: application/json' -d '{"workspace":"work","stem":"maf-onsite"}'

# Delete — returns {"ok": true|false, "vault_entry_removed": bool, "removed_notes": int,
# "removed_files": int, "edited_backlinks": [str]}. A vault-backed project is refused
# without the flag; with it, the folder under projects/active/<folder>/ goes and the
# inbound links to its notes are stripped first.
curl -sS -b /tmp/ciao.jar -X DELETE "http://localhost:${PWA_PORT:-8443}/api/projects/$PID"

# Delete a vault-backed project with its vault entry.
curl -sS -b /tmp/ciao.jar -X DELETE "http://localhost:${PWA_PORT:-8443}/api/projects/$PID?delete_vault=1"
```

**Task board**

Every call names a *workspace*, never a directory: the server resolves the name
to that workspace's own vault. `workspace` is required on every route, and an
unknown name is a 400 rather than a fallback to the install root. Every task is
one Markdown file at `<workspace vault>/Workspace/Tasks/<32-hex id>.md`, and
every write presents the `revision` it read — the SHA-256 of that file's exact
bytes, returned by the list and create calls and by any successful edit. A stale
revision is a **409** and writes nothing, so re-read rather than resending it.
Completion is the user's own decision and works over this session cookie; from
the managed `task` tool (`complete` with a `reason`) it needs the user's
reason and is otherwise refused with `task_completion_requires_user`.

```bash
# List one workspace's board. Every row carries the `revision` a later edit has
# to pass back; a file that is not a readable task comes back as a row carrying
# `code` instead of task fields, so a malformed file never reads as an empty
# board.
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/tasks?workspace=personal"

# Read one task, description included. The list rows above carry no `body`,
# so an editor that shows the prose and writes it back reads it from here.
curl -sS -b /tmp/ciao.jar \
  "http://localhost:${PWA_PORT:-8443}/api/tasks/9f2c4a1b7e3d4f6a8b5c2d1e0f3a4b6c?workspace=personal"

# File a task. `project_id` accepts an id or a name and must belong to this
# workspace; `due` is a calendar date (YYYY-MM-DD). Answers 201 with the record
# as stored — take its `id` and `revision` from there.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/tasks" \
  -H 'content-type: application/json' \
  -d '{"workspace":"personal","title":"Draft the migration runbook","body":"Steps, links, acceptance criteria.","project_id":"Home","due":"2026-10-20"}'

# Edit. Only the fields sent change; `body` replaces the description wholesale.
TID=9f2c4a1b7e3d4f6a8b5c2d1e0f3a4b6c
TREV=$(curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/tasks?workspace=personal" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["tasks"][0]["revision"])')
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/tasks/$TID" \
  -H 'content-type: application/json' \
  -d "{\"workspace\":\"personal\",\"expected_revision\":\"$TREV\",\"title\":\"Draft the rollback runbook\"}"

# Complete — the user's own session, at the revision it read. A task with a live
# delegation is refused: detach it first (below).
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/tasks/$TID/complete" \
  -H 'content-type: application/json' \
  -d "{\"workspace\":\"personal\",\"expected_revision\":\"$TREV\",\"resolution\":\"Checked the export by hand\",\"reason\":\"good as is\"}"
# reason is optional; omit it for the old behaviour. It is recorded only when the task's
# attempt is ready for review (an approval); on any other completion it is a 400.

# Progress note. `send` is optional and only works while an attempt is live.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/tasks/$TID/updates" \
  -H 'content-type: application/json' \
  -d "{\"workspace\":\"personal\",\"expected_revision\":\"$TREV\",\"text\":\"Schema is in, waiting on credentials.\",\"send\":false}"

# Reword that note. UID is the id the append answered with.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/tasks/$TID/updates/$UID" \
  -H 'content-type: application/json' \
  -d "{\"workspace\":\"personal\",\"expected_revision\":\"$TREV\",\"text\":\"Schema is in. Credentials arrive Tuesday.\"}"

# Assign this task to CHAT from the chat list. This watches the current or next
# turn without sending anything. Detach the returned attempt to release it.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/tasks/$TID/chats" \
  -H 'content-type: application/json' \
  -d "{\"workspace\":\"personal\",\"expected_revision\":\"$TREV\",\"chat_id\":\"$CHAT\"}"

# Remove the record. The file is the user's own Markdown and this unlinks it:
# there is no trash, so pass the revision you read.
curl -sS -b /tmp/ciao.jar -X DELETE "http://localhost:${PWA_PORT:-8443}/api/tasks/$TID" \
  -H 'content-type: application/json' \
  -d "{\"workspace\":\"personal\",\"expected_revision\":\"$TREV\",\"reason\":\"not mine\"}"
# reason is optional; omit it for the old behaviour.
```

**Delegation** hands a task to the agent as one ordinary chat, with no attendance
bypass and no request-supplied prompt. Delegating twice returns the attempt that
already exists (`created: false`) rather than starting a second turn, and a
finished turn settles the attempt `ready_for_review` — never `done`, which stays
the user's own gesture.

```bash
# Delegate. `project_id` is optional (id or name, this workspace): omit it and the
# chat goes to the task's own project, or to General. Take the attempt id and the
# new revision from the answer — the task moved to in_progress and is now linked,
# so the next write presents *that* revision.
DREV=$(curl -sS -b /tmp/ciao.jar -X POST \
  "http://localhost:${PWA_PORT:-8443}/api/tasks/$TID/delegate" \
  -H 'content-type: application/json' \
  -d "{\"workspace\":\"personal\",\"expected_revision\":\"$TREV\"}")
AID=$(printf '%s' "$DREV" | python3 -c 'import json,sys; print(json.load(sys.stdin)["attempt"]["attempt_id"])')
DREV=$(printf '%s' "$DREV" | python3 -c 'import json,sys; print(json.load(sys.stdin)["task"]["revision"])')

# The board row now carries the attempt facts a card draws: `attempt_state` (the
# badge) and `live_attempt_id` (non-empty while an attempt holds the task).
curl -sS -b /tmp/ciao.jar \
  "http://localhost:${PWA_PORT:-8443}/api/tasks/$TID?workspace=personal"

# The whole history, live attempt first. A retry adds a row rather than rewriting
# the last, so "what did we try" stays answerable.
curl -sS -b /tmp/ciao.jar \
  "http://localhost:${PWA_PORT:-8443}/api/tasks/$TID/attempts?workspace=personal"

# Stop the running turn. Irreversible, and the task keeps its linkage — so it stays
# uncompletable until it is detached.
curl -sS -b /tmp/ciao.jar -X POST \
  "http://localhost:${PWA_PORT:-8443}/api/tasks/$TID/attempt/$AID/stop" \
  -H 'content-type: application/json' -d '{"workspace":"personal"}'

# Resume continues the SAME chat under the SAME attempt; retry starts a NEW one in a
# new chat. Only an attempt that did not finish is resumable — a `ready_for_review`
# result is waiting for the user's decision.
curl -sS -b /tmp/ciao.jar -X POST \
  "http://localhost:${PWA_PORT:-8443}/api/tasks/$TID/attempt/$AID/resume" \
  -H 'content-type: application/json' -d '{"workspace":"personal"}'
curl -sS -b /tmp/ciao.jar -X POST \
  "http://localhost:${PWA_PORT:-8443}/api/tasks/$TID/attempt/$AID/retry" \
  -H 'content-type: application/json' -d '{"workspace":"personal"}'

# Detach releases the task: the turn is stopped if running, the linkage is cleared,
# and the attempt stays as history. This is what makes completion possible again.
# Releasing a result that is ready for review is the "reject" decision, and it takes
# an optional reason; reason is optional, omit it for the old behaviour.
curl -sS -b /tmp/ciao.jar -X POST \
  "http://localhost:${PWA_PORT:-8443}/api/tasks/$TID/attempt/$AID/detach" \
  -H 'content-type: application/json' -d '{"workspace":"personal","reason":"not mine"}'
```

Project and chat uploads are limited to 50 MB per file, 100 files per request,
and 512 MB total. Project-file list responses use workspace-relative viewer
paths when the vault is nested under the workspace and absolute viewer paths
when `CIAO_VAULT_ROOT` points elsewhere. The project upload response exposes
only a bounded relative `path` plus metadata; chat attachment and native-drop
`import` responses expose bounded `file_refs` (`ciao-drop:drop_<32 hex>`), never an
absolute path. The loopback-only `in_place` response instead includes validated
absolute paths, including when Home has no chat. Each uploaded document yields one reference to the original file
in the project. Native drops in `import` mode likewise copy documents byte for
byte; neither route generates a Markdown copy. The server expands a reference only while building the provider
prompt, so the browser never needs the host path. Saved-page `.mht`/`.mhtml`
files are accepted as binary project attachments and served as downloads rather
than executable inline content.

Chat image uploads answer one entry per file: `{ref, mime_type, filename}` for
a stored image, `{filename, error}` for a refused one. A HEIC/HEIF photo
(detected by extension in any case, or by its `ftyp` bytes under another name)
is converted to JPEG on a macOS host, so its `ref` names the JPEG and
`mime_type` is `image/jpeg`; the original stays beside it. When the host cannot
convert it, or the photo is over the 10 MB image limit (a HEIC is read up to
the 50 MB attachment limit), the entry is `{filename, file_ref: {ref, name},
notice}`: the original is kept and attached as a file, and `notice` is the
sentence to show the user. A native drop reports the same case in a `notices` list
(`{filename, message}`) next to `errors`, with the dropped file in
`file_refs`.

HTTP `/api/*` requests have a 1 MiB default body limit. Exact route/method
exceptions preserve supported upload and write contracts: project files and
chat attachments allow 512 MiB of files plus at most 1 MiB multipart overhead;
chat image uploads allow a 1,001 MiB aggregate (the 100-file × 10 MiB supported
batch size plus 1 MiB overhead);
`POST /api/skills/import` remains capped at 10 MiB; workspace file writes
allow a 13 MiB JSON body so a 2 MiB UTF-8 text value can be escaped in JSON
with bounded metadata; and the read-only `POST /api/chats/{chat_id}/file-paths/resolve`
batch is capped at 32 KiB (`request_limits.FILE_MENTION_BODY_LIMIT`), with its
JSON depth checked by the same middleware. Over-cap bodies get 413 from the
middleware, and a body nested past 64 levels gets 400 `bad json`, both without
`Cache-Control: no-store`; the handler's own responses carry it. Declared and received bytes are both checked. Admitted
bodies use bounded-memory spooling and are replayed to handlers. Other `/api`
routes, including public bootstrap/status endpoints, remain bounded by the
default. WebSockets, webhook ingress and `/share-target` are outside this HTTP
API limit; their own policies remain authoritative.

**Chats**

`GET /api/chats/{chat_id}/worktree-changes` takes no query or body inputs and
returns one uncached snapshot on demand. Ready responses have
`{state:"ready",source:"worktree"|"linked_checkout",staged,unstaged,untracked,truncated}`;
patches are UTF-8 text and `untracked` contains filenames only. The combined
Git capture is capped at 256 KiB and the filename list at 200 entries. Unsupported
checkout state returns `{state:"unavailable",reason:"unsupported_checkout"}`;
Git read failures return 503 with a fixed error, and an unknown chat returns 404.

```bash
# Create — title/model/mode/provider all optional. The proposal Review UI also
# sends validated `helper` lifecycle metadata; ordinary clients should omit it.
# provider is any id from the registry (`claude`, `opencode`); see
# GET /api/models -> providers[] for the live list and per-provider
# '' = auto from the project's configured workspace bucket. Legacy
# configured names. Unknown buckets are rejected unless a workspace config
# defines them.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/projects/$PID/chats" \
  -H 'content-type: application/json' \
  -d '{"title":"Tile layout"}'

# Update — title, model, provider, mode, project_id (to move
# between projects), thinking_level. thinking_level is provider-native
# ('' = provider default, allowed values per provider in GET /api/models →
# thinking_levels) and is safe to change mid-chat; it resets to '' on
# handover. Changing provider
# on a started chat returns 400; use handover instead.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/chats/$CID" \
  -H 'content-type: application/json' -d '{"thinking_level":"high"}'

# Handover — switch model/backend inside the same visible chat.
# Body keys: provider = claude|opencode|codex|agy, model. The engine carries the
# chat's whole history from its own transcript; the next provider turn starts
# a fresh session seeded with a bounded excerpt of it.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/chats/$CID/handover" \
  -H 'content-type: application/json' \
  -d '{"provider":"claude","model":"sonnet"}'

# Fork — create a new independent chat in the same project continuing from a completed turn.
# Body keys: messages (visible rows up to and including the target assistant answer),
# turn_index (zero-based count of user messages). Allocates a root-relative title number.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/chats/$CID/fork" \
  -H 'content-type: application/json' \
  -d '{"turn_index":0,"messages":[{"role":"user","content":"Question"},{"role":"assistant","content":"Answer"}]}'

# Archive — finalises the chat and writes a Markdown transcript. Returns
# {ok, archived_to, postprocess}; a `chat_archived` event is emitted too.
# `postprocess` is the post-archive pipeline's opening state, returned in the
# response as well as published, so the client that archived cannot miss it.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/chats/$CID/archive"

# Mark read — returns {ok, last_read_at}.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/chats/$CID/read"

# Mark unread on purpose ("come back to this") — clears the read stamp so the
# chat is unread again on every device; returns {ok, last_read_at}.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/chats/$CID/unread"

# Mark all read.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/chats/read-all"

# Read mutations also cancel the delayed push and emit a cross-device clear
# control. Connected PWAs close the matching service-worker notification tag.

# Deferred retry after provider/session quota errors. action ∈ {set, continue_recovery,
# continue_recovery_now, resend_failed, confirm_replay, recovery_status, issue_recovery_request, recovery_request_status, stop_recovery, try_now, stop}.
# `set` needs the user prompt to replay; automatic quota handling fills this itself.
# To create a literal retry only if the persisted retry slot is empty, send
# {"action":"set","prompt":"...","require_empty":true}; a pending retry or
# concurrent lifecycle operation returns 409 without replacing it. Omitting
# require_empty keeps the legacy replacement behavior.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/chats/$CID/retry" \
  -H 'content-type: application/json' \
  -d '{"action":"set","prompt":"retry this turn"}'
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/chats/$CID/retry" \
  -H 'content-type: application/json' -d '{"action":"try_now"}'
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/chats/$CID/retry" \
  -H 'content-type: application/json' -d '{"action":"stop"}'

# Structured Claude quota errors use their rejected bucket reset when its UTC
# timestamp is valid, future, and no more than 31 days away. Other recognized
# quota errors use the existing hourly cadence, up to a week of attempts.
# `retry` on chat responses and `chat_retry` events include `kind` alongside
# `next_at`, `last_error`, `attempts`, and `interval_seconds`. A network retry
# left by an automated run adds `failed_at` and, for a loop, its `loop_run` number.
# A failed turn carries `last_error` (one-line snippet, "" when the last turn
# succeeded or a new turn started) on the chat object, and the
# `chat_streaming_done` event repeats it as `last_error`.
# A chat exposes `failure_id` (an opaque identity, empty without a current
# failure), `recovery_eligible`, and `retry.mode` ("continue_recovery" or
# "literal"). `chat_streaming_done` includes the current failure_id too.
# Explicitly opt in to hourly recovery with:
# {"action":"continue_recovery","failure_id":"<current failure_id>"}
# Or send a one-shot continue immediately (or fire an existing hourly recovery) with:
# {"action":"continue_recovery_now","failure_id":"<current failure_id>"}
# Both accept an optional server-issued `request_id`. First POST
# {"action":"issue_recovery_request"} to this chat's retry endpoint; it returns
# {"request_id":"...","expires":<Unix seconds>}. Use that ID for one intent; with a
# request ID, `failure_id` is limited to 128 characters. With it,
# the response is {"request_id":"...","status":"completed",
# "result":{"http_status":200}}; inspect http_status and then recovery_status.
# Duplicate admitted requests return 202/in_progress or the completed receipt;
# reusing an ID for another chat or intent returns 409. An uncertain write or
# execution returns 503 {"request_id":"...","status":"unknown"}. A handler
# that finishes with a server error records a terminal unknown outcome until
# expiry; this does not mean that it had no effects.
# POST {"action":"recovery_request_status","request_id":"..."} reconciles:
# it returns in_progress, completed (with result), cancelled, or 503/unknown. For an issued
# but unsubmitted ID it durably records cancelled, so any delayed submission gets
# 409 rather than starting later. In_progress/unknown must not be cleared or
# treated as absent, including after restart. Completed means the handler
# returned, not that a provider turn completed; query recovery_status for the
# current recovery. Cancelled refers only to this request, not other schedules.
# Receipts expire 15 minutes after issuance; expired, unissued and reclaimed IDs
# return 503/unknown, never permission to assume no execution occurred. Terminal receipts are reclaimed after expiry, while
# live in-progress receipts are retained. Capacity is 4096 receipts and 8 MiB;
# when full, new IDs fail closed with 503/unknown; existing records remain usable.
# Status for a missing chat is 404/unknown and writes nothing.
# Each admitted handler holds an OS-backed lock through admission and completion,
# even if its caller is cancelled. Other engine processes probe bounded, rotating
# lock slots: a released lock makes an unfinished receipt unknown (never replayable),
# and expiry reclaims its capacity. Lock files are reused, never unlinked.
# Legacy calls without request_id keep their prior
# response and behavior.
# A new one-shot does not opt in to hourly retries. No prompt or images are accepted. A stale failure, missing session, busy chat
# or conflicting pending retry returns 409; an invalid request returns 400.
# A failed turn whose prompt never reached the agent (the session could not be
# opened, the agent did not start, the network was down) has
# `resend_eligible: true` and `recovery_eligible: false`: there is nothing to
# continue. Re-send the original request, with its images, as a Retry turn with
# {"action":"resend_failed","failure_id":"<current failure_id>"}. A stale
# failure, busy chat or pending retry returns 409; an invalid request returns 400.
# `continue_recovery`/`continue_recovery_now` on such a failure return 409 with
# `code: "resend_required"`.
# `replay_eligible: true` means there is no session and the request may have run.
# Only after the person confirms possible duplicate actions, send
# {"action":"confirm_replay","failure_id":"<current failure_id>"}.
# The engine reuses the saved prompt and attachments. Wrong mode, stale failure,
# busy chat or pending retry returns 409. Never schedule this action automatically.
# A handover after a failure keeps `failure_id`. The old session is gone, so a
# failure that was `recovery_eligible` becomes `replay_eligible`, and an unsent
# request stays `resend_eligible`. Both run on the new provider.
# When an unsent failure was caused by the network, the engine arms a retry itself:
# an unattended run (schedule, webhook) gets the `network` retry kind (10, 20,
# then 40 minutes, three attempts; its schedule row reads "retrying" until the
# replay settles it), a person's turn gets the `connection` kind.
# `stop` cancels a literal retry. Generic `try_now` may send a literal retry:
# clients offering recovery must use `continue_recovery_now` instead. Recovery
# sends only "continue" without images. The provider may have lost the session,
# and repeated continues can have effects; this is not exactly-once execution.
# An unrelated admitted turn stops a pending recovery, but not a literal retry.
# After an activation error and failed readback, the API returns 503 with
# `code: "recovery_outcome_unknown"`: the record may already be active. Do not
# assume it was not scheduled or submit another opt-in blindly. When storage is
# readable again, POST {"action":"recovery_status"} to read the registry under
# lock. It returns {"status":"pending","mode":"continue_recovery",
# "recovery_state":"prepared"|"active"|"in_flight","recovery_id":"...",
# "next_at":"..."}; other modes and
# statuses are possible. `prepared` is non-runnable and remains blocked until
# stopped; `active` means persisted, not proof a timer is running or that no
# provider action occurred. To stop exactly the recovery observed, POST
# {"action":"stop_recovery","recovery_id":"<observed recovery_id>"}; a
# replacement or an in-flight claim returns 409. While claimed, unrelated turn
# admission also returns a conflict; a claim whose owner process is confirmed
# dead is stopped at restart. An unknown or reused PID is treated as live. This
# coordination is not exactly-once execution.

# Stop an in-flight turn — {stopped: bool}. Same effect as the websocket
# `stop` message; use this when driving a chat over plain HTTP or when a
# socket may not be connected.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/chats/$CID/stop"

# Start a new provider session inside an existing chat (resets context).
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/chats/$CID/new"

# Delete.
curl -sS -b /tmp/ciao.jar -X DELETE "http://localhost:${PWA_PORT:-8443}/api/chats/$CID"

# Create Provider Sub-chat.
# Body keys: parent_turn_index, owner (object with provider, model, label), participant (object), task_prompt (optional), user_authorized (optional).
  -H 'content-type: application/json' \
  -d '{"parent_turn_index":0,"owner":{"provider":"claude","model":"opus","label":"Claude"},"participant":{"provider":"opencode","model":"provider/model","label":"opencode"},"task_prompt":"Analyze this issue"}'

# Read Sub-chat Events.

# Send Message/Prompt to Sub-chat.
# Body keys: message, user_authorized (optional).
  -H 'content-type: application/json' \
  -d '{"message":"Next instruction"}'

# Close Sub-chat.

# Cancel Sub-chat.

# Extend Sub-chat limits.
# Body keys: user_authorized (required).
  -H 'content-type: application/json' \
  -d '{"user_authorized":true}'

# Resolve Permission Request in Sub-chat.
# Body keys: request_id, approved, reason (optional).
  -H 'content-type: application/json' \
  -d '{"request_id":"req-1","approved":true}'

# Resolve Structured Question in Sub-chat.
# Body keys: request_id, answers (dict).
  -H 'content-type: application/json' \
  -d '{"request_id":"req-2","answers":{"choice":["option-a"]}}'
```

**Workspaces**

```bash
# List — returns {workspaces, active, primary, provider_options,
# claude_trim_options}. provider_options rows are {value, label, short_label}:
# short_label is the CLI's short name ("Claude Code") that chips show. Each workspace also reports shared_brains
# ([{name, path, identity, kind, enabled, project_ids, purpose, audience, include_topics, exclude_topics, git_push}],
# always present, [] when none): the Git checkouts or ordinary folders it links as
# shared brains. A save that omits kind keeps the linked row's kind; new rows
# default to local-only `folder`. A new `kind: "git"` row explicitly opts into
# updates at the checkout's current exact origin. The Settings picker includes
# `sync_approval` from the reviewed origin so a changed checkout path or origin
# cannot be approved by a stale form. The persisted exact destination is checked
# before each fetch. A private temporary Git repository fetches the tracked
# branch with no checkout config, HTTPS redirects, user Git rewrites or SSH
# aliases. It only downloads history if the branch tip changed. The offline
# import rechecks the same checkout and Git directory before each write. A
# fast-forward leaves colliding ignored files intact and refuses the merge.
# Other remote-tracking branches are not refreshed.
# `enabled` (boolean, default true;
# a save that omits it on a retained row keeps its value) turns the brain off for
# chats and the memory pass without removing it. Ciaobot never claims that cloud sync finished.
# Operator-only: set it with the same PATCH and a whole-list body such as
# {"shared_brains": [{"path": "<absolute path>", "name": "<optional name>", "kind": "folder"}]}.
# [] removes all. The Settings PATCH sends the opaque `revision` from
# `GET /api/workspaces/{name}/shared-brains` as `shared_brains_if`.
# Browser-only review: `GET /api/workspaces/{name}/shared-brains?review=<id>`
# returns the proposed workspace, action, brain, path, enabled flag, project_ids,
# private audience, shared purpose, conventions and examples,
# and a one-use confirmation value. Opening the page makes no file or link
# changes. On explicit confirmation the browser sends only `brain_review` (id)
# and `confirmation` to the workspace PATCH. The server derives the exact rows
# from the proposal and requires its original revision. Request a fresh review
# after expiry (15 minutes), restart, replay, or any registration conflict.
# That GET includes the same private settings on each state row. To edit any
# of the following fields, PATCH /api/workspaces/{name} with that revision:
# {"shared_brains_if":"<revision>","shared_brains":[{"path":"/absolute/team",
#   "project_ids":["proj-12345678"],"purpose":"Release decisions","audience":"Engineering",
#   "include_topics":"Compatibility","exclude_topics":"Customer details","git_push":false}]}
# Include every link to keep. Omitted fields on retained links keep their values.
# project_ids defaults to [] (whole workspace); supply at most 100 distinct IDs
# (1–128 letters, digits, underscores or dashes). Newly selected projects must
# belong to this workspace. Changing the set invalidates prior linked Care receipts,
# even if a later edit restores the original set. The four text fields default to "", trim surrounding
# whitespace and accept up to 1,000 characters each. These settings stay out of
# the linked folder. git_push is a boolean, default false. A new Git link needs
# the preview's sync_approval to opt in; a retained link needs its existing
# approval. Only GET /api/workspaces/{name}/shared-brains returns `push_origin`,
# the reviewed destination without credentials, for an eligible Git checkout
# even before push is enabled. The live state reports git_push=false and omits
# push_origin if the directory pin or exact origin
# no longer matches, or a push URL differs. Saving that link clears the stale
# opt-in; explicitly requesting true then returns 400. Relinking and restoring
# do not carry push permission forward. Saving a preference never runs git push.
# A stale workspace or link revision returns 409 without creating a workspace
# or changing the registry. At most 5; Git paths must be checkouts with an origin remote;
# folder paths must be accessible ordinary directories. Paths are used exactly:
# leading and trailing spaces are not trimmed because they can name a different
# folder. Duplicate roots within a workspace and nested roots across all
# workspaces are refused. Both sides of a legacy overlap report `nested_brain`.
# A bad row is a 400 that
# saves nothing. A save that omits the key keeps them. Removing one row deletes
# only that link; the folder and the vault are untouched. Each newly added Git path
# gets one update right away; then a background loop fast-forwards each clean
# checkout every 30 minutes. Archive restore keeps the registration but does not
# authorize Git updates; relink to approve them. Folder links are never passed to
# Git. Each workspace also reports provider_overrides
# ({provider: {model, thinking, permission_mode, insights_model}}, sparse,
# {} when none): this workspace's overrides of the Settings -> Providers
# defaults for new chats and schedule runs on that provider. Empty or missing
# means the engine default. Each workspace also reports claude_trim (sparse
# map of Claude trim-option key -> true/false, {} = catalog defaults), and the
# top level carries claude_trim_options: the catalog (key, kind, name, label,
# reason, group, default_trimmed) the Settings trim card renders.
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/workspaces"

# Upsert — body keys: name, default_provider, provider_overrides, color (pink|cyan|amber|emerald|violet|blue|teal|lime|fuchsia; default
# pink — PWA accent only), disallowed_tools (extra tools added to the trim
# defaults, CSV or list; null/none = no extras), claude_trim (object of trim
# option key -> true/false; sparse, replaces the stored map, {} resets to
# defaults; an unknown key or a non-boolean is a
# 400, while keys retired from the catalog (the cron/wakeup tools and the loop skill, `RETIRED_KEYS`) are ignored so a stale tab still saves; the routine triggers are trimmed by default and can be un-trimmed).
# `setting:claude_ai_connectors` (group Connectors, default not trimmed) hides
# the Claude account's connectors: a trimmed workspace's Claude chats start
# with ENABLE_CLAUDEAI_MCP_SERVERS=false. Memory passes never load them. A
# workspace file that still has claude_ai_connectors set to false, and whose
# trim map does not already name that key, is read once as trimmed; the next
# save drops the old field. True, a missing field, and any other value add
# nothing, and a request body that still sends the old field is ignored. POST
# creates `<CIAO_VAULT_ROOT>/<name>` and PATCH /api/workspaces/{name} updates
# metadata in place. `vault_root` in a request body is ignored: locations are
# read-only here so a routine settings save cannot relocate a workspace.
# Setup and migration may still persist an external/legacy root in the registry.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/workspaces" \
  -H 'content-type: application/json' \
  -d '{"name":"client-a","disallowed_tools":"mcp__n8n_mcp"}'

# Update metadata on an existing workspace.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/workspaces/personal" \
  -H 'content-type: application/json' \
  -d '{"disallowed_tools":"mcp__n8n_mcp"}'

# Reorder. The order is the registry's list order and drives the switcher, the
# 1-9 shortcuts and every workspace list. List every active workspace exactly
# once (400 otherwise). When no workspace is named `personal`, the first one is
# the main workspace and must stay first (409 otherwise). A restored workspace
# is appended last.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/workspaces/reorder" \
  -H 'content-type: application/json' \
  -d '{"order":["work","personal"]}'

# Override provider defaults for one workspace. provider_overrides maps a
# provider id to {model, thinking, permission_mode (manual|auto|bypass),
# insights_model}. An unknown provider, key or value is a 400 and nothing is
# saved; model and insights_model must be a tier alias or Claude model id
# (opencode takes any id), and thinking one of the provider's levels. The map
# replaces the stored one, a save that omits the key keeps it, and {} clears it;
# an empty value means "engine default". The override applies to new chats,
# schedule runs, webhook and task chats and memory passes in that workspace on
# that provider; an explicit model or mode still wins. A chat, a delegated
# task (or its retry), and a webhook that an agent creates, edits or enables
# over MCP never exceed that agent's own permission mode, whatever the override
# says; an agent below the workspace default gets webhook_requires_operator when
# it enables a trigger, rewrites a trigger's instructions or rotates a live
# trigger's secret (renaming and disabling stay open). A schedule stores no
# permission mode at all: its runs take the workspace's default, and a request
# that names a `mode` is refused with 400. Operator-only: no agent verb, CLI,
# MCP tool or env var writes a permission mode for a schedule.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/workspaces/personal" \
  -H 'content-type: application/json' \
  -d '{"provider_overrides":{"claude":{"model":"sonnet","permission_mode":"manual"}}}'

# Archive. Nothing is deleted or merged into another workspace: the folder
# moves intact to <install>/.archived-workspaces/<name>-<YYYYMMDD-HHMMSS>/
# beside an archive.json, its chats are archived, its user schedules leave with
# it, and search and INDEX.md stop seeing its notes. The primary and the last
# workspace are refused.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/workspaces/client-a/archive"

# List archived workspaces, then restore one by id (refused if the name is taken).
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/workspaces/archived"
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/workspaces/archived/restore" \
  -H 'content-type: application/json' \
  -d '{"id":"client-a-20260923-101500"}'
```

**Schedules and ops**

```bash
# Create a routine with archive behavior. archive_policy ∈ manual|auto.
# `auto` runs a post-run classifier and archives only when the user does not need to see it.
# GET /api/schedules enriches each entry with its resolved `workspace`,
# `effective_provider`, `effective_model`, `next_run` (next fire, ISO or null),
# `last_expected_run` (most recent due fire, ISO or null), and `missed` (true when a
# due fire was never recorded or its run failed — surfaced in the Schedules overview),
# and `missed_reason` (`not_run`, `failed`, or null when not missed). Empty persisted
# model/provider values inherit the selected workspace on every dispatch. At server
# startup, only the latest missed occurrence is dispatched; no backlog is replayed.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/schedules" \
  -H 'content-type: application/json' \
  -d '{"time":"01:00","timezone":"Europe/Zurich","frequency":"daily","prompt":"Memory curation","web_project_id":"proj-...","workspace":"personal","archive_policy":"auto"}'

# Update a routine's local clock and IANA timezone. For packaged system
# routines, PATCH may also change enabled/workspace/model/provider/archive_policy
# and time/timezone; prompt/title/command/frequency/target are package-owned and
# rejected. System timing is persisted on the existing routine ID, not as a
# duplicate user schedule. `time` is local HH:MM in `timezone`, including DST.
# Untouched packaged fan-out rows retain their staggered defaults.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/schedules/$SID" \
  -H 'content-type: application/json' \
  -d '{"time":"21:30","timezone":"Europe/Zurich"}'

# Run a schedule on demand. Auto-archived routines can return archived_to.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/schedule-run/$SID"

# Create an interval automation bound to one existing chat: re-sends the prompt
# every N minutes, keeping that conversation going. Pass no model — each run
# inherits the chat's own model and mode. `time` and `timezone` are ignored:
# cadence is measured from the last dispatch, not a wall-clock slot.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/schedules" \
  -H 'content-type: application/json' \
  -d '{"prompt":"Check my PRs for review changes; reply \"no changes\" if nothing new.","frequency":"interval","interval_minutes":10,"web_chat_id":"chat-..."}'

# Same cadence, fresh chat per run: pass web_project_id instead of web_chat_id
# (and a model/provider if you want an override rather than the workspace default).
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/schedules" \
  -H 'content-type: application/json' \
  -d '{"prompt":"Sweep the inbox and report anything urgent.","frequency":"interval","interval_minutes":30,"web_project_id":"proj-..."}'

# Pause / resume it. One flag: a paused entry neither runs now nor resumes on
# the next boot. "Run now" still works while paused.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/schedules/$SID" \
  -H 'content-type: application/json' -d '{"enabled":false}'

# Deploy: snapshot, pull, build, restart. Don't call from inside the live PWA session
# (AGENTS.md "Never restart the ciao service yourself"); ask the operator to hit Deploy.
# Steps run against the source checkout setting (Settings → Server → Developer → Source checkout)
# when set, else the directory holding the running
# ciao package; a non-checkout returns 400 with a "locate checkout" step. An
# installer-managed engine is refused up front: re-run install.sh to update it.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/admin/deploy"
```

**Routine settings (Settings → Providers and Settings → Server → Developer)**

```bash
# Read internal-routine settings: the per-provider default model / mode /
# thinking / Session insights maps. provider_insights_models is keyed by the chat's provider; a missing
# entry means that provider's default chat model reads the session.
# Also the server settings that used to be .env variables, as stored ("" =
# default): app_repo (source checkout).
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/settings/routines"

# PATCH accepts provider_default_models, provider_default_modes,
# provider_default_thinking, provider_insights_models and app_repo.
# The retired insights_enabled and verify_vault_answers keys are still accepted but
# ignored; any other key (including response-only fields) returns 400. Updates
# are persisted in .runtime/app_settings.json and applied to the
# live config immediately (no restart). Empty string clears an override back
# to the env default. A stored "apple"/"apfel" Session insights model (from the
# retired on-device option) reads as Automatic rather than reaching a provider
# as a literal model id. Per-provider defaults use the nested maps:
# provider_default_models, provider_default_thinking, provider_insights_models.
# app_repo must be an absolute path; anything else is a 400.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/settings/routines" \
  -H 'content-type: application/json' \
  -d '{"provider_insights_models":{"claude":"haiku"},"provider_default_models":{"opencode":"provider/model"}}'
```

**Keyboard settings (Settings → Keyboard shortcuts)**

```bash
# Read engine-shared shortcut overrides and send mode.
# Missing shortcut keys use the PWA's built-in binding; "disabled" turns one
# off. Bindings use physical KeyboardEvent codes and the Ctrl/Mod/Alt/Shift
# modifiers. On Apple, Mod is Command and Ctrl is Control; elsewhere both are Ctrl.
# The send mode is "modifier" (Cmd/Ctrl+Enter) or "enter". The same fields ride in the /ws/events snapshot and in `keyboard_settings_changed`,
# and are part of `revision`.
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/settings/keyboard"

# PATCH accepts revision plus any subset of keyboard_shortcuts and
# keyboard_send_mode; unrelated keys return 400.
# Include the revision returned by GET. A stale revision receives 409 instead
# of overwriting another device's change. Updates persist to
# .runtime/app_settings.json and broadcast through /ws/events.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/settings/keyboard" \
  -H 'content-type: application/json' \
  -d '{"revision":"<revision-from-GET>","keyboard_shortcuts":{"archiveChat":"Mod+KeyK","workspace2":"disabled"},"keyboard_send_mode":"enter"}'
```

**Appearance settings (Settings → Appearance & language)**

```bash
# Read the engine-shared appearance: `theme` ("dark", "light" or "system"; `null` until a browser first stores one,
# and "system" still resolves per device from its OS), `color_theme` (a named
# palette: "default", "solarized", "gruvbox", "dracula", "nord", "catppuccin",
# "tokyo-night", "rose-pine", "one", "matrix", "amber", "synthwave",
# "cyberpunk", "hot-dog-stand" or "eight-bit"; each has a dark and a light
# side, so it combines with `theme`; or the id of one of `custom_themes`),
# `custom_themes` (the person's own themes, `{}` or `{"custom-my-theme":
# {"label": "...", "dark": {...}, "light": {...}, "font": "serif", "contrast": "soft"}}`), `font_scale` (0.8 to 1.5
# in steps of 0.05; `null` means the PWA's shipped default, 1.15, and stays
# `null` until someone changes the size) and `revision`.
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/settings/appearance"

# Include the revision returned by GET; a stale revision gets 409. Engine-shared,
# so every device agrees; also in the /ws/events snapshot as `appearance` and in
# `appearance_settings_changed`.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/settings/appearance" \
  -H 'content-type: application/json' \
  -d '{"revision":"<revision-from-GET>","theme":"dark","font_scale":1.25}'

# Colour theme: an unknown name is 400 and "default" returns to Ciaobot's own
# palette.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/settings/appearance" \
  -H 'content-type: application/json' \
  -d '{"revision":"<revision-from-GET>","color_theme":"tokyo-night"}'

# Your own themes: `custom_themes` replaces the whole map (`{}` or `null`
# deletes them all), so send the themes you want to keep as well. At most 24.
# An id looks like `custom-my-theme` (lowercase letters, digits and single
# hyphens, 48 characters at most); `label` is 1 to 40 printable characters.
# Each side needs `bg` and `fg` and may add one colour per kind of
# information: `heading`, `emphasis`, `code`, `link`, `project`, `workspace`.
# A theme may also set `font` ("serif" or "mono", the body font; code stays
# monospace) and `contrast` ("soft" dims body text a little).
# All colours are `#rrggbb`; anything else is 400. A kind left out
# keeps the app's automatic colour. The PWA owns readability: it derives the surfaces from `bg` and `fg`, paints
# nothing for a side whose text is below 4.5:1, and moves an unreadable ink
# toward the text colour. The same request may name the new theme in
# `color_theme`; deleting the theme in use returns `color_theme` to "default".
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/settings/appearance" \
  -H 'content-type: application/json' \
  -d '{"revision":"<revision-from-GET>","color_theme":"custom-night-shift","custom_themes":{"custom-night-shift":{"label":"Night shift","dark":{"bg":"#000000","fg":"#f0f0f0","heading":"#00ff88","link":"#66ccff"},"light":{"bg":"#fdf6e3","fg":"#2b2b2b","heading":"#006644","link":"#005599"}}}}'
```

**MCP servers**

Ciaobot keeps no MCP inventory or status route. MCP is managed in each CLI (`claude mcp`, `opencode mcp`) from the workspace folder, and the managed `chat {action:'reload'}` tool loads a change into a running chat.

**Workspace git sync**

Ciaobot never creates or switches local branches: it works on whatever branch the workspace
checkout is currently on. Handback commits pending work, pulls from origin (merge-based), and
pushes the branch: a clean pull is pushed directly (response: `{merged:true,
deploy_needed:false, pushed}`); a conflicting pull is left in the tree and opens an interactive
chat (`{merged:false, conflict:true, merge:{chat_id,...}}`) that resolves it, asking you
(push-notified) when ambiguous. After that chat lands the branch, resync merges
`origin/<branch>` back into the checkout. A failing step returns `{ok:false, step, error}` with
status 400, where `step` names the stage that failed: `branch` (no branch / detached HEAD),
`preflight` (a git operation you started outside Ciaobot still holds this repository — a
preexisting `.git/index.lock` or an in-progress merge/rebase, which is left untouched for you
to finish or abort), `add`, `status`, `commit`, `fetch` (nothing is pulled or pushed after a
failed commit or fetch), or `push`. Resync reports the same failures as `{ok:false, detail}`.
One sync is one serialized mutation, so a concurrent Ciaobot mutation of the same repository
waits rather than interleaving. Non-git workspaces (or detached HEAD) get
`{ok:false, error}` with status 400. Workspace sync never deploys app code; app updates happen
through the package install/upgrade path.

```bash
# Current workspace git state: {git_repo, branch (null when not a repo / detached), dirty, restart_only}.
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/local/status"

# Sync with remote — commit pending work, pull from origin, push the current branch.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/local/handback"
```

**Unattended memory backup**

Routes: `GET /api/local/backup`, `PATCH /api/local/backup`, `POST /api/local/backup/run`,
`GET /api/local/backup/setup-prompt`, `POST /api/local/backup/setup-chat`.

The engine commits the durable-data scope (`memory-vault/`, `skills/`, `subagents/`,
`commands/`, the `AGENTS.md` guide and archived workspaces — never credentials, runtime
state, caches, the transcript archive or application source) and pushes it every five
minutes. This is a different path from "Sync with Remote" above: it is unattended, it
commits only what the scope allows, and it never creates a commit or a push when there is
nothing pending.

`GET` is read-only and always 200 — a repository with no remote is a state it reports, not
a failure of the endpoint. `state` is one of:

| `state` | meaning |
| --- | --- |
| `ready` | committed and pushed; `reason` says what the last run did |
| `pending` | a scoped change to commit, or a commit that never reached origin |
| `running` | a run is in flight right now |
| `paused` | this boot will not run one: `enabled:false`, `paused:true`, or not the host |
| `offline` | the commit is safe locally and origin did not answer; retried on the slow cadence |
| `needs_attention` | only the owner can fix it: a credential in the scope, a repository another git operation holds, a branch that diverged from origin (the commit is on a per-commit backup ref) |
| `not_configured` | the data root is not a repository, is on a detached HEAD, or has no `origin` — re-checked every tick, so adding a remote needs no restart |

`last_success_commit` is a commit known to exist on the remote: it is written only by a push
that landed, never by a local commit. A failed push keeps the local commit untouched — no
reset, no force-push — and the remote URL is always reported with any credential removed.
`remote` is read fresh on every call and is empty whenever this boot is paused or the
repository is unconfigured; `last_remote` is the record of where the last run pushed, so it
is still the answer when `remote` is not. `coverage_gap` is the number of tracked paths git
already has that the backup scope refuses to commit — the whole count, not a sample — so a
repository that is also a checkout is reported as a coverage fact beside whatever `state` is.
It is not a state: a run that committed and pushed through a gap is `ready` and is recorded
as a success. `reason` is prose for a human and may be reworded; read `coverage_gap` for the
number. `POST /api/local/backup/run` is the manual trigger;
it takes the same lock as the scheduled tick, so the two can never interleave. 200 when the
run left the repository in a state that needs nothing from you, 400 when it could not do its
job (no repository, no remote, refused credentials, unreachable remote) — the body is the
same status object either way.

```bash
# What the backup service knows: {state, scope, branch, remote, last_remote, enabled,
# interval_s, last_attempt_at, last_success_at, last_success_commit, pending_changes,
# pending_commits, coverage_gap, reason}.
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/local/backup"

# Pause backups, or turn them off entirely. Both survive a restart.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/local/backup" \
  -H 'content-type: application/json' -d '{"paused":true}'
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/local/backup" \
  -H 'content-type: application/json' -d '{"enabled":false}'

# Back up now, through the same serialized path the five-minute loop uses.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/local/backup/run"

# The one canonical setup prompt, and the trusted context behind it. Copy this
# text to hand to an agent on another machine...
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/local/backup/setup-prompt"

# ...or have a chat here do it. The prompt is SENT, not drafted, and a second
# click re-enters the same chat instead of starting a second agent.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/local/backup/setup-chat"
```

**Engine start at sign-in**

`GET /api/service/login` and `PATCH /api/service/login` report and change one
thing: whether the *engine service that serves this request* starts when this
user signs in. They are the next-sign-in state, not the running state — an
engine stopped right now can still be set to start at the next sign-in, and a
running engine can be set not to.

Both are ordinary `/api/*` routes: signed session cookie required, and the PATCH
also needs a same-origin `Origin`/`Referer`. Neither is in the public or
loopback-only allowlist, so a local process without a session is refused.

The body is exactly one key: `{"enabled": true}` or `{"enabled": false}`. A
string, a number, `null`, an extra key, an empty object, or unparseable JSON is
a 400, and the request never reaches the service layer.

```bash
# Read the verified state: {platform, supported, installed, enabled, can_change,
# reason, setup_command}.
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/service/login"

# Turn it on / off. The response is the re-read state, not the request echoed.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/service/login" \
  -H 'content-type: application/json' -d '{"enabled":true}'
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/service/login" \
  -H 'content-type: application/json' -d '{"enabled":false}'
```

`installed` and `enabled` are tri-state, and `null` means *the machine did not
say*. A definition that does not parse, a `launchctl print-disabled` listing
that cannot be read, a definition that names no workspace, a definition that
serves a different workspace, a hand-written LaunchAgent with neither
`RunAtLoad` nor `KeepAlive`: each reports `null` with the reason in
`reason` and `can_change: false`. Do not render a switch position out of a
`null`; render the reason. `can_change` is the only field that licenses a
write, and it is true only where the enabled bit is proven to be what decides.

`platform` is `macos`, `linux`, or `other`. On Linux, and on a
platform with no service backend, `supported` is false and `reason` points at
`docs/LINUX.md` (a systemd unit an administrator enables by hand).

The engine identity is fixed and never taken from a request: the
`com.ciao.server` LaunchAgent in the real per-user LaunchAgents directory on
macOS. `installed: false` (macOS, no plist) carries a `setup_command` to run instead;
`setup_command` is always a fixed, non-executing hint. **These routes never
create, register, start, stop, restart, bootstrap, or repoint a service, and
never write a plist.** A service belonging to another workspace is
reported and left alone.

Status codes on PATCH: 200 with the re-read status; 409 with `error` plus the
same status fields when the change is not this engine's to make (no service,
another workspace's service, a definition that does not start at sign-in, an
unanswerable query); 503 when the OS refused the change or the re-read did not
confirm it. A change only counts as done when the machine's re-read says what
was asked for — the 503 is the honest answer when it does not, and it is never
papered over with the requested value.

**Connecting a data folder to a private remote**

`GET /api/local/backup/setup-prompt` is the setup path for a user who has no Git
knowledge: it renders one prompt from trusted configuration and returns it beside
the `context` it was built from, so a Settings surface can show the folder and
scope without parsing prose.

`context` is `{folder, scope, scope_paths, excluded, tracked_excluded, branch,
has_repo, repo_root, parent_repo, has_remote, remote, interval_s}`. `folder` is
the absolute data root with its spaces intact; `parent_repo` is true when that
folder sits inside a larger checkout, which is the case where a remote added
here would carry more than the notes. The `remote` is credential-free on the way
out, and the prompt carries no token, key, or password.

The same text serves both actions — a copy button and `POST
/api/local/backup/setup-chat` — because both call one `render_setup_prompt`. That
route opens a chat titled "Set up memory backup" in the host workspace and sends
the prompt; a repeated click, a retry, or a reload re-enters that chat
(`reused: true`) rather than putting a second agent on the same repository, and
the prompt is never re-sent into a chat that already has it. Only a chat the
owner archived is replaced. 500 when no General project exists in any workspace
to host it.

Readiness is not decided by either route. The chat does the work, the service
re-reads the repository's real state on every tick and on every status call, and
`GET /api/local/backup` reports what it finds — which is also how an external
agent's setup is detected, with no restart. A guided setup that verifies turns
the backup on, unless the owner has paused it: the pause is a hold they lift
themselves, and a pause taken *during* a setup is the one that counts.

**Memory**

Managed Queue question rows are `{id,revision,question,choices:[{id,label}],sources:[{path,label}],item_id,status,answer}`.
Sources use vault-relative paths; `item_id` is an Unsure exact-line ID or null.
Bound rows also have `binding_current`, true only while the exact unticked line
exists. There is one question per bound line ID in a workspace lifetime.
Managed Queue GETs wait briefly for a busy workspace registry, then return
503 if it remains busy. A changed registration returns 409. The server
does not retry POSTs.

`GET /api/memory/managed-queue?workspace=<name>&summary=1` replaces the capture
and proposal arrays with `actionable_proposals`: pending items plus approved,
unapplied items outside external Care. Each batch checks up to 256 receipts in
ID order. Continue with `&after=<next_after>` even for a zero count until a
match or the end. A positive count with a cursor is a lower bound. Questions
retain their independent page and `questions_after` cursor. The default list
and exact question lookups are unchanged.
Add `&actionable=1` without `summary` to list only receipts holding one of
those proposals, in the default page shape. It checks up to 256 receipts per
page, so an empty page can still carry `next_after`: continue until a row or the
end.

`GET /api/memory/managed-queue?workspace=<name>&question_id=<id>` looks up one
question regardless of its page or either cursor. It returns the same page
shape with just that question, empty `captures` and `proposals`, and both
cursors null. An unknown question or workspace returns `404`; malformed IDs
return `400`.
`GET /api/memory/managed-queue?workspace=<name>&question_item_id=<line-id>`
uses the same shape and ignores both cursors. It returns the current question
for that exact unticked Unsure line in the selected workspace, or `questions:[]`
if there is no current binding. Pass only one question selector. An invalid line
ID returns `400`; an unreadable binding returns `503`.
`POST /api/memory/managed-queue` with `{action:"answer_question",question_id,revision,choice,comment}`
records one answer and returns the updated row. Use a listed choice ID or supply a
nonempty comment (up to 2,000 characters); a comment-only answer has `choice:""`.
The first answer changes `open` to `answered`, increments the revision, and sets
`answer:{choice,comment}`. An identical retry returns the saved row; a stale
revision or different answer returns `409` with the current row in `question`.
If a bound line changed or was checked or removed before a first answer, the
request returns `409` with `code:"unsure_line_changed"`. The question remains
available with `binding_current:false`.
An answer neither stages a proposal nor edits a vault file.
Legacy Unsure `tick` and `remove` refuse an exact attached line with `409`
`question_pending` or `question_answered`; use the linked card. If the question
receipt cannot be checked, these operations return `503` `question_unavailable`.

For `kind:"external_care"`, the Managed Queue list's `evidence` is a review
notice. An explicit signed-session `POST /api/memory/managed-queue` with
`{action:"read_linked",capture_id}` returns `{id,excerpt}` with
`Cache-Control: no-store` after verifying the private source proof and exact
current revision. The URL and response never include the locator. Linked
evidence cannot open a chat draft. Staging removes the private locator; the
opaque proposal records review only and refuses `create_note`.

Managed Queue creation (`POST /api/memory/managed-queue`, `action:"create_note"`)
requires a signed session on the device running Ciaobot. Remote callers receive
403; GET exposes `note_creation_on_host` for the PWA. An I/O interruption may
return 503. Refresh the Queue and use **Check publication** to retry the saved
operation without minting a replacement note. An applied managed note is an
ordinary vault note; the Queue has no Undo action.

For ordinary agent memory writes outside the Managed Queue, the agent writes
directly and Git records the change and can undo it. Unresolved items from
that flow go on `Workspace/Unsure.md`.

```bash
# The vault's category list. `?workspace=` is required, and it resolves the AGENT
# vault root - the one that owns entity-types.yaml, INDEX.md and VOCABULARY.md -
# not the workspace's notes root. Every effective row comes back,
# disabled ones included, each with `builtin` and a `note_count`.
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/memory/entity-types?workspace=personal"

# Save the desired list. NOT a diff: the body is the whole list, and a row is a
# partial override of the shipped category with that id, so
#   {"types": [{"id": "person", "label": "Human"}]}
# relabels a person and leaves its folder, aliases and staleness alone, and a
# client that sends the GET's rows back unchanged writes nothing at all. Only
# rows that differ from the shipped default reach the file, so an upgrade to a
# default still lands; omitting a stock id is not deleting it (send
# "enabled": false to turn one off), while omitting a CUSTOM id deletes it and is
# refused with 400 while any note still carries that type. The reply is the same
# body as the GET, and the write regenerates VOCABULARY.md's Categories section.
curl -sS -b /tmp/ciao.jar -X PATCH \
  -H 'Content-Type: application/json' \
  -d "{\"types\": [{\"id\": \"person\", \"label\": \"Human\"}]}" \
  "http://localhost:${PWA_PORT:-8443}/api/memory/entity-types?workspace=personal"
```


When adding a new state-changing route (`POST/PATCH/DELETE /api/...`), add an entry here or add the path to `BROWSER_OR_INTERNAL_ROUTES` in `tests/test_pwa_api_docs.py` with a one-line reason. The doc-sync test enforces this.

**Suggested replies**

Chat list and detail responses expose `reply_suggestions` as `null` or
`{revision:string, items:({reply:string}|{command:string,description:string})[]}`.
The managed `chat` action `suggest_replies` accepts 1–3 distinct items, each
`{reply}` (exact, printable, single-line text up to 120 characters) or
`{command}` (a slash picker name without `/` or arguments). The server resolves
descriptions in the chat's workspace, project and provider. Commands without a
printable description of 1–256 characters are unavailable. Suggestions appear
only after that interactive turn succeeds. Refresh metadata on `chat_streaming_done`.

Send a selection as an ordinary `/ws/chat/{chat_id}` run, with both
`reply_suggestion_revision` (string) and `reply_suggestion_index` (zero-based
integer) in `forwardedProps.ciao`. The last user message must contain exactly
`reply` or `/` followed by `command`, without images or a retry origin.
The server rechecks command availability and description. A stale, repeated or
mismatched selection returns `RUN_ERROR`; refresh instead of resending as free
text. Any accepted new message clears the whole set. Omit both fields for
ordinary typed messages.

Text-only composer sends can include `interaction_source: "typed" | "edited"`
in `forwardedProps.ciao`. This is an optional analytics hint, never authority.
The engine checks picker membership before retaining a slash name. A selection
is identified by its validated revision and index. Retries, background turns,
queues and generated messages do not supply spontaneous learning examples.

The managed `chat` action `interaction` accepts `workflow` (current request)
and/or `situation` (state reached before a possible next reply), each 2–5
generic lowercase English words joined by hyphens, at most 56 characters.
The server checks each word against `interaction_learning.CATEGORIES` and
returns the allowed vocabulary on a validation error.
Do not include quotes, names, personal facts or identifiers. With `situation`,
`candidates` may list up to three distinct, currently appropriate picker names
without slashes. An eligible independent history can stage a single suggestion.
`annotation_pending` means the category is staged for successful completion;
`suggestion_pending` means a reply is staged, not that it was selected.
Missing attributed input returns `recorded:false`. No action runs on prediction.

**Archive review**

Chat list and detail reads include `archive_eligible`, `archive_suggested` and
`archive_suggestion_dismissed` booleans. Eligibility requires a current
suggestion or at least 30 days of inactivity, a successful interactive chat,
and no work or attachments at risk. `archive_suggested` identifies a suggestion
from the latest successful turn and clears on new activity. A client may
present either review only while eligible. On confirmation, echo the exact
`last_activity_at` ISO string to the archive route. On 409 refresh the list;
never retry without the guard.

`PATCH /api/chats/{chat_id}` with only `{"archive_suggestion_dismissed":true}`
permanently opts that chat out of both reviews and returns its updated metadata.
This is idempotent. Add `"temporary":true` to hide only the current review
until the chat's next activity, preserving the permanent preference.
Declining the latest offer in chat or explicitly asking
never to be asked again sets the same preference. A temporary request to
keep the chat open leaves the preference unchanged. A later explicit manual
archive remains available. If task or schedule ownership cannot be verified,
both review surfaces are suppressed and guarded confirmation returns 409.

**Chat pins (#1118)**

A chat's pinned file (the file panel beside the conversation) is engine state,
not browser state: it lives on `ChatInfo` in the existing
`.runtime/web_projects.json` chat registry, so it survives a browser change of
device and an engine restart. There is no new route and no auth exception — pins
are written through the existing signed-session, origin-gated
`PATCH /api/chats/{chat_id}`.

- **Set/close**: `PATCH /api/chats/{chat_id}` with body
  `{"pin": {"path": "<canonical absolute POSIX path>", "expected_revision": N}}`.
  An empty path closes the pin and dismisses the path the server currently has
  selected, so the next agent surface of that exact file does not reopen it; a
  nonempty path selects it and clears only that path's own dismissal.
- **Validation**: the body must be `{"pin": {...}}` and nothing else — a pin
  cannot be combined with `title`/`model`/`provider`/`mode`/`project_id`/
  `thinking_level` (400), because the pin can conflict and a combined write
  would leave the other fields applied. `pin.path` must be a string with no
  control characters (Unicode category Cc, NUL included); `expected_revision` is required and must be a non-negative JSON
  integer (`true`/`false` are rejected even though Python would read them as
  `1`/`0`); unknown keys inside `pin` are rejected. `expected_revision` is
  compared before anything is mutated.
- **Resolution**: a nonempty path not ending in `/` goes through the same exact resolver as the
  file viewer (`_allowed_roots` + `_resolve_workspace_path(allow_fuzzy=False)`),
  so pins have the viewer's existing permissions and no wider access, accept
  existing viewer-servable files, reject a directory (404) and a non-text type
  (415). What is stored is the resolved canonical absolute POSIX path — no
  fuzzy matching, since a pin is an identity key matched exactly against later
  dismissals and agent surfaces. An **empty path never touches the filesystem**,
  which is what lets a user close a pin whose file has since been deleted.
  A nonempty path ending in `/` pins a **folder**, resolved like `GET /api/workspace-dir?chat_id=`
  against the chat's agent root, workspace vault and linked repo, with symlinks resolved before
  containment. It is stored as the canonical absolute POSIX path with exactly one trailing `/`,
  which is how a client tells a folder pin from a file pin. A folder outside those roots is 403
  `outside_roots`; a file is 400 `not_a_directory`; a missing folder is 404. On POSIX a trailing
  `\` is part of a filename, so it resolves to nothing (404). Agent surfacing stays files-only.
- **Responses**: success returns the ordinary full `ChatInfo` payload (which
  carries `pinned_file_path`, `dismissed_pin_paths`, `pin_revision`). A stale
  `expected_revision` is **409** `{"error": "pin_revision_conflict", "pin":
  {"path", "dismissed_paths", "revision"}}`, where `pin` is the current
  authoritative state — a device that raced a newer selection cannot silently
  replace it. Unknown chat is 404 **before** any filesystem probing. Ordinary
  PATCH behavior is unchanged.
- **Read**: every chat payload (`GET /api/chats`, `GET /api/chats/{id}`) carries
  the three fields. Records written before this feature have none of them and
  start unpinned at revision 0; nothing is imported from any browser.
- **Cross-device**: a real change emits `chat_pin_changed` with
  `{chat_id, path, dismissed_paths, revision}` (the complete pin payload
  flattened into the event) and bumps the per-chat revision. A no-op write
  neither bumps the revision nor publishes. The `/ws/events` connect `snapshot`
  carries `chat_pins`, a map of chat id → the same payload for **every**
  persisted chat, including unpinned and archived ones, so a reconnecting client
  can close stale state rather than keep showing a pin the engine dropped.
- **Agent surfacing**: the `file_surface` MCP tool records the intent itself
  (`ProjectChatManager.surface_chat_file`) once its scoped existence/type checks
  pass, even with zero viewers. Managed MCP calls require an active attended
  execution, including in plan mode; operator CLI behavior is unchanged. The
  result contains `{path, pinned, dismissed}` and reports server-side pin state,
  not whether a browser rendered the panel. The tool respects dismissal for the
  exact path. A principal with no chat ID can only validate the path. Ordinary
  file touches never pin. Archiving a chat does not clear its pin; a fork or
  new chat starts without one.

**Chat actions (needs-you cards)**

A chat's `actions` field (on every chat payload) lists its transient needs-you cards, each as `{id, kind, origin, state, params, error, created_at}`. `kind` is one of `command`, `permission_mode`, `device_code`, `system_setting`, `restart` or `limit`; `state` is one of `open`, `working`, `waiting`, `done` or `failed`; `origin` is `engine` or `agent`. There is no MCP sign-in card: an MCP server signs in through its CLI's own MCP command, and a request for the retired `mcp_auth` kind is refused `invalid_kind`.

A `command` card's `params.command` is model-written text the user reviews before running. It is normalized (CRLF and a bare CR become line feeds, outer whitespace is stripped) and bounded at 4096 UTF-8 bytes before and after normalization. Text that is not a string, has no UTF-8 form, is empty, or holds a control character (ESC included), a DEL, or an invisible or direction-changing character is refused with the reason `invalid_type`, `invalid_encoding`, `empty`, `too_long` or `invalid_characters`, and the refusal never echoes the text.

Cards live in memory only. Archive, a new session and a handover clear them, and a restart starts without any. A dismissal remembers the card's key in that chat. Raising a card with the same key and params is a no-op; a different param value replaces the card with a new id.

The engine polls a started sign-in every 2 seconds until it finishes (the card becomes `done`) or fails. After 10 minutes the card is `failed` with "Timed out waiting for sign-in". Continue on a `done` card wakes the chat once.

A `system_setting` card (`params.setting`, one of the ten macOS privacy panes, plus optional `note`) opens that System Settings pane on the engine's own Mac when started and becomes `done`. Start is refused 400 `not_local` for a caller that is not a loopback peer (`is_loopback_client`), and the card is left unchanged; on a non-macOS host it becomes `failed`.

Agents may raise a card with `request_action`, but they never start, dismiss or continue one; those are the card's own buttons, on a signed session.

**WebSocket events**

Global `/ws/events` payloads the PWA reacts to:

- `chat_streaming_started` / `chat_streaming_done` / `chat_result_ready`: lifecycle of the main chat turn. `chat_result_ready` carries `memory_pass` (boolean, false when absent): true for the app-owned memory pass, which the native Mac notifier must not announce.
- `chat_runs_reported`: emitted on a chat once a wake turn for finished background CLI tasks (the `cli_task_wake` origin) has been delivered into it. Fields: `{chat_id, project_id, count, delivery}`, where `delivery` is `"queued"` (the chat was mid-turn, so the wake was appended as a follow-up) or `"started"` (the chat was idle, so a new turn began). Completions inside a 5s window coalesce into one event.
- `chat_pin_changed`: the chat's pinned file changed (a manual pin write or an agent `file_surface`), on this or another device. Fields: `{chat_id, path, dismissed_paths, revision}`, where `path` is the canonical POSIX path or `""` for closed and `revision` is the per-chat counter a later pin PATCH must quote. The connect `snapshot` carries the same payloads for every chat under `chat_pins`, so a client that missed this event still converges.
- `chat_actions_changed`: a chat's needs-you cards changed. Fields: `{chat_id, actions}`, the complete list (`[]` clears it). The connect `snapshot` carries the same lists under `chat_actions`, a sparse and complete map that replaces the client's cache.
- `chat_stalled`: a running turn went silent, or spoke again. Fields: `{chat_id, project_id, stalled}`; `stalled` is `{since, step_open, disk}` (`disk`: `full` now, `was_full` when the turn went quiet, or empty) or `null`. A turn is silent after 10 minutes with nothing from the agent, or 30 minutes while a tool or subagent is open; a turn waiting for the person never is. The `snapshot` frame carries the current ones as `stalled`, a sparse and complete map. Clients also drop the mark at `chat_streaming_done`. Nothing is stopped automatically.
- `chat_shells`: the number of background shells the chat's live agent session runs changed. Fields: `{chat_id, project_id, running_shells}`; `0` means none. The count is read from the live session, never stored: it drops to 0 when a shell ends, Stop or a closed session drops the shells, the chat's provider is released, or the agent process exits (checked once a second). Ordering: `/ws/events` attaches the subscription before it reads the snapshot and publishes every change in order, so an event queued before the snapshot is always followed by the later value; the one gap is an agent process that died just before the snapshot, whose earlier count can be re-applied for up to about a second until its exit is published. The connect `snapshot` carries `running_shells`, a sparse and complete map of chat id to count that replaces the client's cache, so after an engine restart (no live sessions) it is empty.
- `chat_agents`: the number of tracked native child rounds in a chat's live provider session changed. Fields: `{chat_id, project_id, running_agents}`; `0` means none. Nested children count individually and transcript tool calls do not increase the count. `snapshot.running_agents` is sparse and complete and replaces the client's cache on reconnect. A Claude subagent counts from its launch until its child session ends, and again for each resumed run. Background Stop, session close, and adapter exit clear the tracked count.
- `chat_result_pending`: `{chat_id, pending}` keeps a chat in Working while the engine awaits a final answer, including the gap between a child finishing and its parent resuming. The connect `snapshot.result_pending` array replaces the client's set of pending chat IDs. Independent background shells alone do not hold a result.
- `chat_read`: another client/device marked the chat read.
- `chat_unread`: another client/device marked the chat unread on purpose ("come back to this"). Fields: `{chat_id, last_read_at}` (empty string). The PWA clears the local read stamp so the dot and OS badge rise again.
- `chat_title`: auto-title finished.
- `chat_created`: a new chat was created (fresh or fork). Fields: `{chat: ChatInfo}`. The acting tab already pushes optimistically; this event is what makes other tabs/devices, or the acting tab after a racing `syncLatest` clobber, render the chat without waiting for the 15s poll. Without it a fork (which starts no streaming turn, so no `chat_result_ready` refetch) stayed invisible until a manual reload.
- `chat_moved` / `chat_archived` / `chat_deleted`: project changes.
- `chat_postprocess`: the memory pass queued by archiving a chat reporting on that chat. Fields: `{chat_id, project_id, postprocess}`, where `postprocess` is `{steps: {memory_pass: {status: "queued"|"running"|"ok"|"attention", extra: {chat_id}}}, updated_at}` and `extra.chat_id` is the pass's own chat. The same object is persisted on the archived chat and returned as `ChatInfo.postprocess`, so it can still link to its memory pass after a reload.
- `workspaces_changed`: the workspace registry changed (any tab or device). Clients refetch `GET /api/workspaces` and `GET /api/projects`. A rename includes `from` and `to`; shared-brain registration changes include `workspace` so the affected Memory Map can invalidate its scan immediately.
- `schedules_changed`: an automation was created, edited, paused, resumed, or deleted (REST route, Automations page, or the `schedule` or `loop` MCP tool mid-turn), or a chat-owned loop ended with its chat. No payload; the client refetches `GET /api/schedules`, which is where the computed `next_run` / `missed` / `context_available` fields are assembled. Without it an automation created by the model stayed invisible (no chat banner, no sidebar `↻` marker) until a manual reload. The deprecated `loops_changed` alias was removed with the old standalone loops (#441); existing clients listen for `schedules_changed`.
- `server_health_alert`: `{event_id, time, title, body}`. A server-wide incident with a lowercase 32-character hex identifier and UTC timestamp. Open `/settings/advanced` for that server. Never update a chat badge. `GET /api/server/alerts` returns the current incident after reconnect.
- `server_restarting`: restart drain began (`{message}`). The connect `snapshot` also carries `restarting: true` when drain is already in progress so late clients show the overlay without waiting for a turn rejection.

### Chat wire format (AG-UI 1.0)

Update the PWA and engine together. Ciaobot uses its own WebSocket transport
for [AG-UI](https://docs.ag-ui.com/spec/1.0) JSON events. `/ws/events` remains
the installation-wide notification channel.

`GET /api/chats/{chat_id}/messages` returns a chronological array of events.
With `offset` or `limit` it returns `{events, total, offset, limit, hasMore,
nextOffset}` plus `send_receipts` when requested. Count back from the newest
end by **snapshot messages and runs**, not by the length of `events`. A run
occupies one position even if it spans many deltas. A `MESSAGES_SNAPSHOT`
contains migrated messages for that page, with extra row fields in `ciao`.
`/messages/part` expands a lazy migrated row by its absolute index. Replay
is for display only: never execute tools or answer permission prompts from
history.

Paginated clients can request `activity=summary`. Completed runs keep the
prompt, reply text and boundaries, terminal metadata, errors, output paths
and card references. A `RUN_STARTED.ciao.activity_revision` marks deferred
detail; grouped foreground tools carry `ciao.activity_count`. Expand via
`GET /api/chats/{chat_id}/messages?activity_slot=<absolute slot>&revision=<activity_revision>`
to receive `{events, revision}` for just that run. The revision binds the
workspace lifetime, chat generation, slot and run contents. A missing slot
returns 404; changed content returns 409. Refresh history through the affected
slot before retrying a stale revision, including older pages when needed.
Live runs and migrated snapshots are never summarized. A live run, or one whose
subagent was launched by an earlier run, keeps its tool detail but omits the
subagent's own prose and joins adjacent text deltas.

Replay keeps a completed compaction as `ciao.status` with just the message
`Compacted context`. Discard earlier context readings at this boundary.
A silent `RUN_FINISHED` can supply fresh usage without an assistant message.
Billing totals alone do not measure how full the context window is.

Replay retains the handover marker (`CUSTOM` with `name: "ciao.handover"`)
and omits the context sent to the next agent. Tool arguments and display
text can be redacted. Do not use the replay log as a source of raw provider
input, authorization decisions, or credentials.

To send a prompt, write a `RunAgentInput` object **without** a `type` field:

```json
{
  "protocolVersion": "1.0",
  "threadId": "<chat_id>",
  "runId": "<unique-send-id>",
  "messages": [{"id": "<message-id>", "role": "user", "content": "Hello"}],
  "state": {}, "tools": [], "context": [],
  "forwardedProps": {"ciao": {}}
}
```

The engine takes the last user text and owns the conversation context.
`threadId` must match the socket path. `runId` defaults the send ID.
Below, `message` means this input and its options under `forwardedProps.ciao`.
Commands such as `stop` and `permission_response` still use `type`.

The following descriptions use logical names. On the wire, `text_delta` and
`thinking` are `TEXT_MESSAGE_CONTENT` and `REASONING_MESSAGE_CONTENT` with
`delta`, bracketed by their start and end events. `tool_use` is a
`TOOL_CALL_START` / `TOOL_CALL_ARGS` / `TOOL_CALL_END` sequence;
`tool_result` uses `TOOL_CALL_RESULT.content`. Correlate with `toolCallId`
and nested activity with `subagentRunId`. Additional display metadata is
under `ciao`. `result` is `RUN_FINISHED.result`, `error` is `RUN_ERROR`.
Other Ciaobot notifications use `{"type":"CUSTOM","name":"ciao.<name>","value":{...}}`.

Per-chat `/ws/chat/{chat_id}` events include text/thinking deltas, `tool_use` (with optional `file_touch` and provider-native `request_id`), `tool_result`, `permission_request`, `permission_state`, `model_capability_question`, `tool_denied`, `result`, `user_echo`, `wake_notice`, `queued`, `queue_state`, `prompt_cancelled`, `status`, `error`, and `server_restarting`. Permission and native-form cards stay visible until the provider acknowledges the reply: the server emits `permission_response_result` / `question_response_result` for the requesting client and ephemeral `permission_resolved` / `question_resolved` controls to other attached subscribers. `permission_state` (`{requests, pending_permission}`) carries every approval the engine still waits for, with the full prompts, plus the persisted slot. Each socket gets it on connect and within half a second of a change, during a turn or between turns, and the client replaces its cards with it. `question_response_result` carries `delivered_as_message: true` when the form was dead (see `ChatInfo.pending_question`) and the reply was sent as an ordinary turn. It carries `already_resolved: true` when another reply or cancel (another tab, or a V2 409) had already settled the form; this reply changed nothing, `state` still names this reply's own action, and the client just clears its card. `permission_response_result` carries `expired: true` when the permission was dead (see `ChatInfo.pending_permission`) and the reply only cleared it. It carries `already_resolved: true` when another reply (another tab, or a V2 409) had already settled the request; the reply changed nothing and the client just clears its card. Results are correlated by `request_id` and optional `session_id`; the PWA keeps the complete response frame in memory and retries it after a closed socket, while the persisted `pending_permission` / `pending_question` snapshot reconciles tabs that missed the live control.

The server starts or queues an accepted `message` before writing its acknowledgement. A socket that disconnects after sending doesn't undo admission. The turn's `user_echo` is buffered on the stream, and persisted pending entries are available in the chat snapshot. A new turn rejected during restart drain receives `server_restarting`. If the previous turn has closed admission but still owns the chat, a new send receives `error {message, retryable:true, send_id?}`; the sender can retry with the same ID after the turn ends. Client messages include `message`, `stop`, `permission_response`, `question_response`, and `capability_response`; structured questions use `question_response {request_id, session_id?, action: "reply"|"cancel", answers: {question_id: string[]}}`. `permission_response.approved` must be a JSON boolean.

**Image-capability pre-flight**: when a turn carries images and the chat's live agent stated at its handshake that it does not accept image input (`promptCapabilities.image` false), the server pauses before dispatch and emits `model_capability_question {request_id, missing: "image_input", current_model, candidates: [{id, label, disabled}], timeout_s: 30}`. `candidates` holds only the current model, disabled: the refusal covers the whole agent session, so no alternative model is offered. A chat whose agent states true or nothing, or that has no live connection yet, is never questioned; the adapter answers if a model rejects the image. The client answers with `capability_response {request_id, action, model_id?}`: `cancel` (or the 30s timeout) closes the turn with a `status` bubble telling the user the images were not sent, and a `switch` to a model that was not offered is refused the same way. The `picker` action is retained only for old clients. The question is skipped entirely for text-only turns and for unattended (automation) turns, which close with the bubble instead of waiting.

**Dictation edits.** An ordinary `message` with a valid `send_id` may include `voice_corrections: [{"heard":"Moonbin","intended":"Moonbeam"}]`. Send at most eight single-word spelling variants (2–24 characters each), with the intended spelling present in `text` and the replaced word absent. Omit dates, times, numbers, audio, keystrokes and earlier drafts. The server ignores unrelated replacements and invalid evidence without rejecting the message. These pairs are never echoed, logged or sent with the provider prompt. Workspace Care keeps them in an owner-only cache and never publishes a pair or misheard word to the provider-loaded workspace guide; an intended spelling appears there only when independently known from a project, a person or repeated human text. A duplicate frame or `origin: "retry"` adds no evidence.

**Spoken messages.** An ordinary `message` with a `send_id` may include `voice: true` when voice mode sent it and will read the reply aloud. The turn's context then asks the model to say briefly what it is about to do before using tools and to answer in short plain sentences. It changes no permission and is never echoed or shown in the transcript.

**Queue management**: follow-up `message` frames queue during a turn and normally flush as separate user turns when it finishes. Ordinary follow-ups also queue while the agent's own late reply settles and while a host wake takes its turn. Background shells and subagents that are still running never hold a message: with no foreground turn, it starts one at once. A `delivery` key is ignored. `queued {id, text, images, waiting}` acknowledges the entry. A `message` sent while the client saw no turn can also be answered with `queued` (a turn raced it, or the agent's own late reply holds it); its `send_id` names the send, and the client replaces that send's optimistic bubble and Thinking state with the queue chip. When a queued turn starts, its `user_echo` includes `entry_id` so the client removes only the flushed item and keeps later queue entries visible. The client can also send `queue_reorder {entry_id, before_id}` (move `entry_id` before `before_id`, or to the end when `before_id` is null), `queue_edit {entry_id, text, images?}`, `queue_remove {entry_id}` and `queue_send_now {entry_ids}`. `queue_send_now` carries 1 to 100 entry ids of at most 128 characters, and a malformed frame is ignored. With no live foreground turn it starts a turn from those waiting entries (texts joined with `"\n\n"`, images in list order). During a turn it moves those waiting entries into the live queue, ahead of later entries, so they run after the current turn. Send now waits only for the agent's own late reply to settle, never for background shells or subagents. A turn can own at most 100 send IDs; when a combined batch would exceed that cap, overflow entries stay waiting and the server publishes `queue_state`, so they can be sent as later turns without losing retry deduplication. The server confirms with `queue_state {queue: [{id, text, images?, waiting}]}`. `waiting: true` marks an entry persisted on the chat (parked by a settling late reply, Stop, an error or a question pause); `waiting: false` marks an entry of the running turn's own queue. Waiting entries come first.

An internal `background_run` completion notice skips `queued`, `queue_state.queue` and `ChatInfo.pending_queue` while the engine owns delivery, including while a native reply settles. Notices that arrive during a refused prompt wait in order and resume automatically in the same session. Each notice gets a transcript card when it runs. A manually parked notice still appears with `waiting: true` in `queue_state.queue` so the user can resume or remove it.

Editing a queued message uses `queue_take {entry_id, request_id}`. The server replies `queue_take_result {request_id, entry_id, ok, text, images}` only after taking it; a missing entry returns `ok: false` with empty content. `ChatInfo.pending_takes` lists outstanding `{entry_id, text, images}` receipts for reload recovery, bounded and expiring after one hour; `queue_take_ack {entry_id}` clears a receipt idempotently.

`prompt_cancelled {turn_index}`: Stop arrived while a Claude turn's prompt was still queued behind a background follow-up, so the CLI never ran it. It is also sent, for any provider, when Stop lands before the turn started, for example while the previous background run is still stopping. The turn is rolled back (its index is reused by the next turn, and its timing, image and unattended records are dropped), the client removes that user bubble, and the prompt reappears as a waiting entry in the next `queue_state`. The stream buffers it after the turn's `user_echo`, so a reconnecting client replays both in order.

**Idempotent sends.** A `message` frame may carry a `send_id`: the client mints one per logical send and reuses it when it retries the same send. The engine records the id per user turn (`ChatInfo.user_turn_send_ids`, keyed by turn index) and echoes it on that turn's `user_echo`. A frame whose `send_id` already owns a turn or a live/parked queue entry starts no second turn: the server answers with `user_echo {duplicate: true, text, images, send_id, turn_index?, sent_at?}` and logs the suppression. Combined send-now turns retain every constituent id in the same bounded turn-history slot; cancellation, parking, adoption, and normal flush transfer that ownership without changing the existing single-send echo. The retained send-id history covers the newest 64 turns. `/messages` user rows never carry IDs: they mark the client's own optimistic bubble, and including IDs in history would make a history row indistinguishable from that copy. A deliberate repeat of the same text carries a fresh id and is never suppressed. A frame without a `send_id` behaves as before (every frame starts a turn).

**Stop holds the whole queue.** After a user Stop nothing queued is sent until the person's next turn: queued messages are parked on the chat with their chips (`queue_state`). Send now (`queue_send_now`) with nothing running sends those entries now as a new turn: texts joined with a blank line, all images, list order, through the normal start path (prefix, capsule and `@file` refs apply). The new turn carries `origin` only when every sent entry carries the same one. They leave the waiting queue; the other waiting entries follow that turn in order.

**Parked entries follow the next reply.** A queue parked on the chat (after an error, a question pause or a retry) runs in order, one turn each, once a foreground turn ends normally. Each entry stays persisted until its own turn starts. They run ahead of messages queued during that turn. An entry carries `held: true` in `queue_state` and `ChatInfo.pending_queue` when it does not run on its own: after a Stop, until the person's next turn (a loop, wake or other automated turn does not lift the hold), and while an agent's entry sits in a chat raised above its sender's mode. A client may still send `queue_send_now` for a waiting entry during a turn, which moves it into the running turn's queue. Send now with nothing to send (blank text and no image that still resolves) returns without changes and leaves the entries waiting. During a restart drain the frame is answered with `server_restarting`.

**Stop & send now** is the same `queue_send_now` frame with `interrupt: true` and exactly one queued entry ID. The engine checks that the entry is still in this chat, stops the current reply, then sends that entry through the normal path. Other entries follow its reply. This also works while an automatic recovery is running: Stop ends that recovery. If the chat is already idle, it sends the selected entry without stopping anything. Invalid interrupt frames are ignored. A missing entry, overlapping Stop or new turn during the handoff, or changed chat/workspace prevents dispatch. The action cannot bypass managed background settlement.

**Automatic holds.** `queued`, `queue_state.queue[]` and `ChatInfo.pending_queue[]` may also carry `settling: true` on an entry waiting for the agent's own reply to settle. The engine owns automatic delivery. Unlike a hold after Stop, this entry can leave without user action. If a send request races that hold and is declined, the requesting socket receives the current `queue_state` instead of an error. The PWA hides send actions involving that entry while the signal is fresh. After 30 seconds without confirmation it offers manual retry; the engine still checks readiness.

Other `queue_send_now` failures return `queue_send_error {message, entry_ids?}` on the requesting socket. Validated requests echo the selected IDs so the client can retire the error when those entries leave the queue and ignore late rejections. Oversized requests return only the message. This is an action failure and does not end an active reply. A missing image in a selected entry leaves the selection queued, so it can be edited and retried. An automatic batch parked in the queue does not block a separate explicit send.

**Auto tier-fallback status events**: when the primary model returns a capability error (image input, tool use, context length, etc.), the server emits a `status` event with a "retrying on &lt;model&gt;" message, then runs the retry and emits the normal `result` for the new model. The terminal `result.effective_model` is the retry target's id. Rate limits, auth errors, content filters, and 5xx do NOT trigger this path; only Claude chats pinned to a bare tier alias participate.

**Message timings**

`ChatInfo.user_turn_timings` stores timing metadata by turn index. The existing `sent_at`, `completed_at` and `duration_ms` fields remain available independently of the optional `turn_timing` breakdown.

- `GET /api/chats/{chat_id}/messages`: user entries include `sent_at`; the last assistant entry per turn includes `sent_at` (= `completed_at`) and `duration_ms`. Overlay is applied to provider history. Pre-feature chats with no recorded timings get no extra fields. With an `offset` and/or `limit` query param the endpoint returns a `{items, total, offset, limit, hasMore, nextOffset}` envelope instead of a flat array; `offset=0` is the newest tail. Envelope rows carry `i` (absolute index) and long `_thinking` rows are truncated head+tail with `lazy: true`; the full row is fetchable from `GET /api/chats/{chat_id}/messages/part?i=<index>`. Without params the legacy flat array is returned unchanged.
- WS `/ws/chat/{chat_id}` `user_echo` event: adds optional `sent_at`.
- WS `/ws/chat/{chat_id}` `result` event: adds optional `sent_at`, `completed_at`, `duration_ms` and `turn_timing`. The last assistant entry in message history can carry the same `turn_timing` object.

`turn_timing` contains elapsed milliseconds only. Fields are optional; a missing measurement is unknown. On the AG-UI wire, look under `RUN_FINISHED.result` or `RUN_ERROR.ciao`. The browser's rendering estimate stays on that client.

| Field | What the engine measures |
| --- | --- |
| `total_ms` | Turn start to result or forced stop, equal to `duration_ms`. |
| `context_ms` | Preparing the request, including any measured memory work. |
| `memory_ms` | Transcript recall and Queue draft evidence reads during preparation, when applicable. |
| `provider_init_ms` | Provider lookup plus the interval from starting execution to the prompt write callback. |
| `first_text_ms` | Turn start to the first nonblank parent assistant text delta, including progress text. |
| `stream_ms` | Prompt write to result or stop, including reasoning, tool calls and waits. |
| `tools_ms` | Time covered by matching tool start/result pairs. Concurrent intervals count once. Unfinished calls are excluded. |

Intervals overlap. Use `total_ms` for elapsed time instead of summing the fields.
WebSocket `TEXT_MESSAGE_CONTENT` frames replayed on attachment carry
`ciao.buffered: true` so a new tab skips the first-frame estimate for old text.
This delivery flag stays out of the stored event log.

**Unattended turns (automation ticks)**

An automation fires its prompt as an ordinary user turn, so without a marker it is indistinguishable from something the user typed — the model read its own recurring prompt as a live message and replied "even though you're actively messaging me".

- WS `user_echo` gains `unattended: true` on such turns; `GET /api/chats/{chat_id}/messages` sets the same flag on the user entry, read back from `ChatInfo.user_turn_unattended` (keyed by turn index). The SDK session file records no sender, so the flag has to come from our own per-turn record. Absent = interactive, so old chats are unaffected.
- The PWA renders a `↻ auto` marker in the bubble footer.
- The model gets a matching line inside the injected-context block (stripped from rendered history) telling it the turn is unattended, that nobody is watching, and not to ask questions or wait for approvals.
- Permission mode for these turns is the chat's own mode, the same as on every other turn. An approval request stays pending as a card until the user answers it. An automation that must finish without anyone answering therefore needs a chat, or a workspace default, in `bypass`. Workspace care runs in `bypass` where the default is `auto`, and keeps a `manual` default. Deny rules still apply.

**Injected turns (origin)**

Turns the engine writes into a chat, and a retry (a user-requested one, or one the engine's deferred retry runs), carry an origin tag persisted in `ChatInfo.user_turn_origin` (`{"<turn_index>": origin}`) and rolled back with the other per-turn records when Stop cancels an unrun prompt. Values: `background_run`, `cli_task_wake`, `loop_stop` (the engine's note that it stopped a loop after failed runs; drawn as a notice, not a background-run wake), `restart_resume`, `retry`, `schedule`, `task_delegation`, `task_resume`, `webhook`, `update_task`. `restart_resume` is the one turn the engine sends at startup for an eligible chat interrupted by a restart or crash. The chat must still belong to its original project and workspace. The previous opt-out setting is no longer used.

A client `message` frame may set only the exact optional `origin: "retry"`; other origin values have no effect. It is display metadata, not a capability or permission change. A deliberate retry is a new logical send with a fresh `send_id`; recovering that same send reuses its id and origin. Duplicate owned-turn `user_echo` responses additionally carry the **recorded** `origin` when present, never the duplicate frame's requested tag. Pending duplicates have no recorded turn yet and keep the existing response shape. The frontend's collapsed retry-notice rendering is a separate consumer of this durable field.
- WS `user_echo` carries optional `origin` (also on a queued wake when it flushes as its own turn, and on a send-now of waiting entries that all share one); `GET /api/chats/{chat_id}/messages` sets `origin` on the user entry. Absent = typed by the person (or a mix). `unattended` is unchanged and independent.
- WS `wake_notice {text, origin}`: a provider's own continuation answers background work that finished (the notice it claimed). It opens the continuation's stream, before the reply. History serves the same notice as a `system` row with that `origin` and no `turn_index`, so a client draws it as that row, not as a user bubble.
- The PWA draws these turns as a collapsed notice card instead of a user bubble. Background-run and lost-CLI-task wakes recorded before this field existed are recognised by their fixed `[Ciaobot] …` first line.

**Automation banner**

The PWA shows a banner at the top of a chat when an automation is bound to it. A project-bound automation is 1:many (it spawns a new chat each run), so the chat carries a durable backlink: `ChatInfo.schedule_id` and `ChatInfo.schedule_title`, stamped in `prepare_schedule_chat` for both the project (new chat) and fixed-chat (`web_chat_id`) branches and included in every chat object via `to_dict()`. The banner filters `GET /api/schedules` where `s.schedule_id === chat.schedule_id` OR `s.web_chat_id === chat.chat_id` (the second arm covers every fixed-chat automation, including the interval entries that replaced loops). Each row links to `/schedules/<id>` (Manage) and offers Pause/Resume (`PATCH {"enabled": bool}`) and Run now (`POST /api/schedule-run/{schedule_id}`). Existing chats predating the field stay empty-string and render no banner.

**File-touch cards**

Write/Edit/MultiEdit/NotebookEdit tool calls flow through both transports tagged with `file_touch`. The PWA renders each card chronologically inside expanded `Activity`, plus a deduplicated `Outputs` chip below the final answer. If a turn is interrupted before producing a final answer, the chip remains inside `Activity` so the touched file is not hidden.

- WS `/ws/chat/{chat_id}` `tool_use` event: adds optional `file_touch: {file_path, action}` when the tool mutates a file on disk. Detection lives in `extract_file_touch` (`ciao/web/chat_broker.py`); `action` is `written | edited`.
- WS `/ws/chat/{chat_id}` `tool_result` event: `{tool_name, tool_use_id?, is_error?, detail?, parent_tool_use_id?, workflow_tool_use_id?, session_id?, background?, subagent_status?}`. `background: true` marks a subagent's launch acknowledgement (the subagent is still running, so the line stays open); `subagent_status` (`completed`, `failed`, `interrupted`) is the subagent's terminal child status, sent on the subagent call's own `tool_use_id`. OpenCode emits one after every tool call, as its own frame rather than a second `tool_use` (#1416). The PWA marks the call's existing Activity line failed when `is_error` is set and never paints a second line.
- Claude Workflow children use `tool_use` (`tool_name: "Agent"`) and `tool_result` with a distinct `tool_use_id` per child. `workflow_tool_use_id` links both events to the wrapper; it also appears on the wrapper and child history rows. Late batches update those cards without starting a new reply. The wrapper's script is omitted.
A shell call (ACP `execute` kind) adds `shell_id?`, `shell_pid?`, `output_path?`, `exit_code?` (the foreground exit code, absent when the agent sends none) and `output_tail?` (the last 40 lines, at most 4096 characters, ANSI and control characters removed). Each key is sent only when set. `output_path` is recorded only when it lies in the shell output directory, and Ciaobot never reads that file. The `tool_use` for a shell call adds `shell: true` and, when started in the background, `shell_background: true`.
- `GET /api/chats/{chat_id}/messages`: file-mutating tool calls become standalone `{role: "system", tool_name: "_filecard", file_path, action, tool, content: file_path}` entries instead of folding into `_activity`. Both provider readers honour this.
- `GET /api/chats/{chat_id}/messages`: a subagent call becomes one `{role: "system", tool_name: "_subagent", content: "Subagent: <description>", tool_use_id, subagent: {tool_use_id, agent_type, description, state, step_count, steps}}` row, where `state` is `running`, `done` or `failed`. `steps` holds at most 50 of the call's nested rows, `{kind: "activity", line}` or `{kind: "file", file_path, action, tool}`, and `step_count` is the full count. Child text and thinking never reach the parent reply.
A shell call becomes one `{role: "system", tool_name: "_shell", content: <command>, tool_use_id, shell: {tool_use_id, command, background, state, exit_code, output_tail}}` row, with the same `state` values. Its `background` is true for a backgrounded shell, which stays `running` until a later result for the call arrives. Journals written before shell cards keep their one-line activity rows.
A managed `schedule` call (MCP `create` or `update`) whose result saved a schedule adds `schedule: {id, action, title}` to its live `tool_result` frame (`action` is `create` or `update`; `title` is the saved title or `""`). A preview, a `schedule {action:'draft'}`, a refusal (`ok: false`) or an error never carries it. In history it becomes one `{role: "system", tool_name: "_schedule", content: <title or "Schedule">, tool_use_id, schedule: {id, action, title}}` row after the call's activity line. The PWA renders it as a schedule card and reads the live title, cadence, next run and paused state from `GET /api/schedules`.
- Refused or failed calls get no card. `file_touch` is attached when a call is *requested*, so a denied `Write` used to paint an Outputs chip for a file that was never created. Live: the server publishes `tool_denied {tool_use_id}` on a deny and strips the touch from the replay buffer (the permission gate keys requests by `tool_use_id`, which is the same id the `tool_use` event carries). On reload: `/messages` and the subagent renderer skip the card when that call's `tool_result` came back `is_error`. The activity row stays either way, so the attempt is still visible.
- Chat card/link clicks first resolve `/api/chats/{chat_id}/file-path?path=...`, then open the canonical absolute path through `/api/workspace-file` (text/code), `/api/workspace-image`, or the binary/HTML viewer. GET `/file-path` anchors relative paths to that chat's agent root and may fuzzy-match a name inside the chat's agent and vault roots. The batch `POST /api/chats/{chat_id}/file-paths/resolve` (below) is the exact one; it does not fuzzy-match. A missing chat/file returns 404; a disallowed extension returns 415. The signed-session API boundary is unchanged. Standalone viewer requests still anchor relative paths to `workspace_root`; absolute paths retain the intentional unrestricted host-path policy and extension/size guards. A failed manual or automatic pin leaves the viewer open.

`POST /api/chats/{chat_id}/file-paths/resolve` (#2118) is browser-only and has no agent recipe. Body: `{"paths": ["README.md", "docs/guide.md:17", "missing.md"]}`, exactly one key, at most 50 strings (counted before deduplication), each nonempty, at most 4096 characters, free of control characters, and strict UTF-8 with no lone surrogates. Anything else gets 400 with no-store, and nothing is looked up. The response is `{"results": [{"input": ..., "path": ...}]}`, one row per input in order, with duplicates kept. `path` is the canonical absolute `Path.as_posix()` without the `:line` suffix, or `null`. A null is the same for every reason: unavailable, forbidden, missing, ambiguous, unsupported, oversized, or a metadata error. A response never carries content, reasons, stat data, roots or possible matches. An unknown chat is 404, and a deleted chat is 404 even mid-lookup. A layout, membership, repo or root change during the lookup nulls every row. Signed session and same-origin checks apply, with no loopback or public exemption.

Membership is the registered workspace of the chat's project, and nothing else. A missing project, an empty or unregistered workspace, or an invalid root never falls back to the primary workspace or the install root. The workspace's agent root and nested vault are searched, never the install root, so legacy install-relative spellings such as `memory-vault/work/README.md` are not discovered; use the vault-relative path or an absolute path. A vault that equals or contains the install root, a root shared by two workspaces, or a root that contains another workspace's vault fails closed. Legacy installs with `vault_root="."` therefore get all-null rows by design.

Matching is exact: no fuzzy, basename, stem, recursive or case-insensitive search, and no environment or percent expansion. Relative inputs resolve against each root and must stay inside it. Absolute paths and `~/` paths are accepted anywhere on the engine's computer, including another workspace. Outside the roots, a path through a hidden (`.`) folder, a file in the runtime folder and a path below the `/net` and `/Network` automounts are null, and so is every path when the chat has no usable root. `~otheruser`, UNC, device, network-share and foreign drive forms are null. A single final `:line` (1 through 2147483647) is stripped, and a malformed, zero or overflowing suffix is null. Only regular files with the viewers' extensions and caps are returned: HTML 10 MiB, other text 50 MiB with **Display anyway** above 10 MiB, image 15 MiB, binary 50 MiB. Excluded: `.env`, `.example`, extensionless files, directories and special files. A file is never read or converted. A repo is searched only in code mode, never for a memory-pass chat, and a recorded worktree that is gone or belongs to another repo is unavailable, with no main-checkout substitute. Nothing about the repo is published. The viewers still serve allowlisted absolute host paths by design.

**Folder listing (`GET /api/workspace-dir`)**

`path` and `chat_id` are both optional. An empty `path` lists the first root. A relative `path` is tried against each root in order, and the first root where it exists wins (otherwise 404). An absolute `path` is used as given. A trailing `:<digits>` is stripped and trailing slashes are normalised, so a folder literally named `foo:12` is not reachable, and on a case-insensitive filesystem an absolute path must use the on-disk case of the root. Without `chat_id` the roots are the workspace root and the vault root; with `chat_id` they are the chat's agent root, its workspace vault and the project's linked repository when set. A root that is missing or not a directory, or that sits inside an earlier root, is dropped. The 200 body is `{path, root:{name,path}, roots:[{name,path}], parent, entries, truncated}`, with absolute POSIX paths and `parent` null at the root. Each entry is `{name, path, type:"dir"|"file", size, mtime, ext}`: `mtime` is integer epoch seconds, `ext` is lowercase without a dot (`""` for directories), `size` is null for directories, and `type` follows symlinks. Names starting with `.` are hidden, and broken symlinks or entries that cannot be stat'ed are omitted. Order is directories first, then `name.casefold()`, then `name`. At most 2000 entries are returned, applied after the hidden filter and sort, and `truncated` is true when entries were cut. Errors: 400 `{"error":"bad path"}` for control or NUL characters; 400 `{"error":"not_a_directory","kind":"file","path":<abs>}` when the path is a file, inside or outside the roots; 403 `{"error":"outside_roots"}` for an existing directory outside every root; 403 `{"error":"unreadable"}` when the directory cannot be listed; 404 `{"error":"not found"}` for a missing path or no usable root; 404 `{"error":"chat not found"}` for an unknown `chat_id`. Unlike the file viewers, the listing is confined to its roots, and symlinks are resolved before the containment check.

**Saved artifacts**

Use `?workspace=` on every library route. Creation also accepts `workspace`
in the JSON body. POST a `title`, optional source `path` (HTML inside the
workspace or vault), optional `origin_chat_id`, `project_id` and `saved`.
An import copies the source; the original chat and file retain their identity.
For new HTML imports with an active, local, ordinary source chat in the same
workspace and matching any specified project, `chat_id` starts as `origin_chat_id`.
Several imports can share that chat. Opening via `/chat` rechecks eligibility
and leaves the source pin unchanged. After import and on reopen, select the
returned `path` with `PATCH /api/chats/{chat_id}` using
`{"pin":{"path":"…","expected_revision":N}}` if the pin differs. Respect a
409 conflict without overwriting the newer selection. Existing dedicated
discussions stay dedicated. A missing or ineligible source, a project relink,
or creation without a source file uses a dedicated discussion, initially
pinned on creation. Renaming, archiving or deleting an artifact never renames,
archives or deletes its ordinary source conversation.

The list envelope is `{"artifacts":[…]}`. Each item includes its folder,
relative files, current revision, change summary, discussion ID and linked
schedules. PATCH `title`, `saved` or `project_id` (empty unlinks); pause
active schedules before relinking. PATCH `{"archived":true}` separately
to archive the artifact and its update discussions, clear its Home pin and
pause linked schedules. PATCH `{"archived":false}`
to restore, adding `resume_schedules:true` to opt into resumption. Permanent
DELETE requires an archived artifact with no linked schedules and
`confirm=<artifact_id>` in the query. Archive is the normal removal flow.

An automation can target `artifact_id` in its workspace in place of a chat
or project. A refresh should read the latest revision, gather data and use
the managed `artifact` tool to publish against that revision. The rendered
page can read the JSON in `document.getElementById('artifact-data').textContent`.
No network permission is added to the frame.

**HTML artifacts (`GET` and `HEAD /api/workspace-html`)**

Registered `Artifacts/{active,archived}/<id>/index.html` pins use exact paths.
Preview loads the managed revision with embedded JSON and local images under
the same sandbox and comment bridge. Code shows the original HTML. A managed
read conflict returns a frameable 409. Missing pins never search for another
artifact with the same filename.

Managed previews include `X-Artifact-Template`, the SHA-256 hex digest of
the rendered document before bridge injection with only the embedded JSON
contents removed. The viewer compares this to the subscribed template on
refresh. A match lets it send the new JSON through the document's message
port. A changed layout or image, missing header or failed read reloads the
frame. This identifier is for change detection, never authorization.

`window.ciao.send(message, context?)` and `window.ciao.setContext(context)`
propose an editable message in the active chat's preview. The viewer checks
the frame source, accepts bounded JSON and chooses the chat itself. Only
the host's Send or Queue button dispatches the reviewed text through the
normal chat socket. `onProgress` receives status strings, and `onUpdate`
receives saved artifact data. No chat text or session access crosses back.

The host offers the current chat or a new chat in the same project.
`answer(actionId, revision, answers)` proposes field values for review;
`choices(actionId, revision)` requests host-rendered buttons for an open
single-choice question. Both use the existing chat action answer route.
`saveState(value)` and `onState(callback)` opt into local selection storage;
pass `null` to clear. Links require a separate click in the host preview.
None of these messages authorizes an app action by itself.

`.html` is in the `/api/workspace-file` text allowlist, so it already served as `text/plain` for the panel's Code view. `workspace-html` is the Preview side: the same file as `text/html`, under its own policy so the PWA can embed model-authored markup in a frame.

- Query `?path=` (workspace-relative or absolute, fuzzy-resolved like its siblings), `.html`/`.htm` only (415 otherwise). Ordinary files preview through 10 MiB inclusive. HTML source, editing and snapshots retain their separate 2 MiB limit.
- HEAD uses the same session, path, type and size checks without reading the HTML or rendering a managed revision. GET and HEAD return 413 above the ordinary preview limit with `X-Ciao-File-Size` (decimal bytes) and `X-Ciao-Display-Path` (percent-encoded resolved absolute path). Use the encoded value as `path` in `/api/workspace-binary?download=1&path=…` to download the exact original, even above 50 MiB.
- Errors (400/403/404/413/415) keep their status but return a small static HTML page under its own CSP (`default-src 'none'`, `sandbox`, `frame-ancestors 'self'`) with `X-Frame-Options: SAMEORIGIN`, so the Preview frame shows a readable reason instead of the browser's "refused to connect" page. The 413 page names the file size and points to Download.
- Response headers: `_ARTIFACT_CSP` (`default-src 'none'`, `script-src 'unsafe-inline'`, `style-src 'unsafe-inline'`, `img-src data:`, `media-src data:`, `font-src data:`, `connect-src 'none'`, `form-action 'none'`, `base-uri 'none'`, `frame-ancestors 'self'`, `sandbox allow-scripts`), plus `X-Frame-Options: SAMEORIGIN` and `Cache-Control: no-cache`.
- Self-contained audio and video may use `data:` URLs. Network media and `blob:` URLs remain blocked, so artifacts do not need relative asset paths or access to workspace APIs.
- `script-src 'unsafe-inline'` is load-bearing: an artifact inlines its own script, so removing it breaks every artifact rather than hardening anything. Containment is `sandbox allow-scripts` without `allow-same-origin` (opaque origin: no session cookie, no `localStorage`, no parent access) plus `connect-src 'none'` and a `data:`-only `img-src`. An artifact cannot reach `/api/*` despite being same-host.
- `X-Frame-Options` must stay explicit: `SecurityHeadersMiddleware` sets `DENY` via `setdefault`, so an unconditional assignment there would break the frame. `tests/test_workspace_html.py` guards this.
- Client: `HtmlArtifactViewer.vue` (shared by `PinnedFilePanel` and `FileViewerModal`) frames it with `sandbox="allow-scripts"`, matching the CSP directive — the effective sandbox is the intersection of attribute and header. Source for Code view is a separate lazy fetch, because `error` blanks the viewer body and an oversized-source failure must not hide a page that renders.
- **Comments**: the response body carries an injected bridge script (`ciao/web/artifact_bridge.py`, inserted after `<head>` when present). Inside the frame it floats a Comment pill on text selection, supports Alt+Click to comment on a whole element, and sends the anchor — CSS selector plus character offsets into the element's text, plus the verbatim quote — to the panel over `postMessage`, the only channel an opaque-origin frame has. `HtmlArtifactViewer` relays those to `PinnedFilePanel`/`FileViewerModal`, which stage them as the same pending file comments as the markdown viewer (chips above the composer, `<user-comment-reference>` blocks with an `(element <tag>)` locator instead of line numbers). The panel also pushes the durable comment list back into the frame so past comments re-draw as `<mark>` highlights after each revision reload. Frame messages are untrusted (model-authored script could forge them); the worst case is a note in the user's own composer, reviewed before sending. The selector is not migration-proof across artifact revisions — the quote is the durable anchor the model reads.
- Manual checks live in `tests/fixtures/html_artifacts/` (inline script runs, external requests blocked, API/session unreachable). Header tests pass on a blank frame, so those fixtures are the real verification.

**Edit-in-place**

- `POST /api/workspace-file` body `{path, content, expected_content?}` writes user-edited content back (FileViewerModal edit mode) and returns `{ok: true}`. It has the same intentional unrestricted host-path behavior and extension/size guards as the GET.

**Vault**

```bash
# Permanently delete one vault note. Unlike workspace-file, this is scoped to
# config.vault_root — the path must be the Entry.path string form from
# /api/vault/graph, e.g. "memory-vault/work/People/Mo.md". Every other note
# that links to it (frontmatter related:/relatedTo: or a body [[wikilink]])
# is rewritten first so no dangling link is left behind. No undo.
curl -sS -b /tmp/ciao.jar -X DELETE "http://localhost:${PWA_PORT:-8443}/api/vault/note?path=memory-vault/work/People/Mo.md"
```

### Manage a webhook trigger

Two different people touch this feature, and this recipe is only about the first:
the operator (or an in-chat agent acting for them) configuring the triggers an
external sender will call. The sender's own call is
[below](#send-a-webhook-event) and shares nothing with it but the secret.

Every route here takes the ordinary session cookie — there is no separate
authentication for managing triggers — and every write is revision-checked, so
read the trigger first and send back the `revision` it reported. An agent in a
managed chat has the same five verbs as `webhook` with action `list`, `create`, `update`, `rotate` or `delete`;
use those rather than curl when you are in one.

```bash
# Configure a trigger. The launched turn runs in the new-chat default permission
# mode (Settings → Providers); a sender can never change it.
# The reply carries the secret, ONCE — only its SHA-256 is stored, so copy it
# into the sender's configuration now. There is no way to read it back.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/webhooks" \
  -H 'content-type: application/json' \
  -d '{"workspace":"default","name":"Nightly build","instructions":"File the failure as an intake note and tell nobody","project_id":null}'

# Public records only: no secret is in a list, and `project_id: null` means this
# workspace's General project. `revision` is what the next call has to send back.
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/webhooks?workspace=default"

# A new trigger is stored DISABLED and cannot authenticate until you say so.
# Only `name`, `instructions` and `enabled` are editable: the target is not,
# because retargeting a trigger somebody holds a secret for is a
# trust change rather than an edit. A stale `expected_revision` is a 409 and
# writes nothing.
curl -sS -b /tmp/ciao.jar -X PATCH "http://localhost:${PWA_PORT:-8443}/api/webhooks/$TRIGGER" \
  -H 'content-type: application/json' \
  -d '{"expected_revision":1,"enabled":true}'

# Replace the secret. This REVOKES ON ROTATE: the previous secret stops
# authorizing this trigger immediately, so whoever held it needs the new one.
# `enabled` is preserved in both directions — rotating a disabled trigger does
# not enable it, because a secret is not consent to run anything. The reply
# carries the new secret once, exactly like create.
curl -sS -b /tmp/ciao.jar -X POST "http://localhost:${PWA_PORT:-8443}/api/webhooks/$TRIGGER/rotate" \
  -H 'content-type: application/json' \
  -d '{"expected_revision":2}'

# Delete the trigger and destroy its verifier. Irreversible: the id cannot be
# made to authenticate again, so the sender needs a new trigger. Receipts
# already recorded for past events are kept, and stay readable on the workspace
# read below.
curl -sS -b /tmp/ciao.jar -X DELETE "http://localhost:${PWA_PORT:-8443}/api/webhooks/$TRIGGER?expected_revision=3"

# What this trigger has received, newest first, at most `limit` (50) rows. One
# row per accepted event, not per journal line: a row carries the receipt's
# *current* state, so an event that walked accepted → launching → launched
# appears once, as `launched`, with the chat it became.
# 200 {"trigger_id":"…","trigger_name":"…","limit":50,"receipts":[
#        {"receipt_id":"wbrcpt_…","trigger_id":"…","trigger_name":"…",
#         "status":"launched","chat_id":"…","event_text":"…",
#         "created_at":"…","updated_at":"…","detail":"chat …"}]}
curl -sS -b /tmp/ciao.jar "http://localhost:${PWA_PORT:-8443}/api/webhooks/$TRIGGER/receipts?workspace=default"

# Archiving the workspace (POST /api/workspaces/<name>/archive) also disables
# every trigger in it and destroys its verifiers, so restoring the name later
# cannot reactivate an old secret: that trigger has to be rotated first.
```

What an accepted event does with it is invisible here. The receiver records a
durable receipt, and dispatch launches the event as an ordinary chat in the
trigger's own project with the operator's new-chat default mode and model — so
an approval card raised in that turn is an ordinary card in Needs-you. The
trigger's `instructions` come first and the sender's text follows as data; a
sender cannot choose the chat, the project, the workspace, the model or the
permission mode. See `docs/WEBHOOK_TRIGGER_STORE.md`.

### Read a trigger's receipt history

`GET /api/webhooks/{trigger_id}/receipts?workspace=` is the answer to "what has
this trigger actually received, and which chat did each event become" — including
the one left `interrupted`, which nothing else reports and which is never replayed
on its own.

- **`status` is the receipt's current state, not a log line.** `accepted` and
  `launching` mean the event is still in flight (recorded, or its launch
  allocated and not yet reported); `launched` is the **success** outcome and
  `chat_id` names the ordinary chat the event became; `failed` means the launch
  did not complete and `detail` says why; `interrupted` means a process died
  inside the launch window, so nobody can tell whether the turn ran — review it,
  do not assume it did not.
- **The read is bounded and capped at `limit` (50), newest first.** Older rows
  are still in the journal; they are just not what a history view reads. The
  journal is trimmed in its own right (4 MiB / 4000 settled rows), so this is a
  cap on what a page draws rather than on what is kept.
- **Retention.** The seven-day window is the *dedupe* window and nothing more: it
  decides whether a sender reusing an `Idempotency-Key` collapses onto an earlier
  receipt or starts a new generation of the id. A settled receipt stays readable
  past it; what ages out is the key, never the record of what happened.
- **Workspace-scoped, like the management routes.** An unregistered
  `?workspace=` is a 400, and a trigger belonging to another workspace is the same
  404 as an unknown id.
- **No credential is in a row.** The projection
  (`WebhookReceipt.to_public_dict`) carries no verifier, no `idempotency_key` and
  no `body_digest`.

### Send a webhook event

The other person: a trusted external system (a CI provider, a monitoring agent,
a home-automation box) calling one trigger's URL. It is a **machine surface** —
no session cookie, no dashboard password, one trigger's own bearer secret — and
its refusal statuses are the ones to program against:

```bash
# One event. The body is exactly {"text": "..."} — any other key, including one
# naming a workspace, project, model, mode or path, is a 400. The key is the
# sender's own idempotency key: the same key with the same body returns the same
# receipt, and the same key with a DIFFERENT body is a 409 rather than a choice
# about which of the two events to run.
curl -sS -X POST "http://localhost:${PWA_PORT:-8443}/hooks/v1/$TRIGGER" \
  -H "Authorization: Bearer $WEBHOOK_SECRET" \
  -H "Idempotency-Key: build-4821" \
  -H 'content-type: application/json' \
  -d '{"text":"the nightly build failed on main"}'
# 202 {"receipt_id":"wbrcpt_…","trigger_id":"…","status":"accepted"}
```

**`202 accepted` means the event is recorded, not dispatched.** It is a durable
receipt in `.runtime/webhook-receipts.jsonl` and the whole answer to "did you
get it": the launch happens afterwards in the background, off the response path,
and the sender is not told about it — so no recipe, skill or capability may read
`202` as "a turn ran" or "your work was done". The chat the event becomes is an
ordinary one the operator opens like any other, and its outcome is recorded in
that same journal (`launched`, `failed`, or `interrupted` if the engine died
inside the launch window — which is never replayed automatically). A sender still
has no way to read that outcome back; the *operator* can, through
[the receipt-history read](#read-a-triggers-receipt-history).

| Status | Meaning | Retry? |
|---|---|---|
| 202 | The event is recorded. `status` in the body is `accepted` for a new event, or the receipt's current state for a collapsed retry | — |
| 400 | Body is not exactly `{"text": …}` with bounded non-empty text, or the `Idempotency-Key` is missing, empty, over 200 characters or holds a control character | no |
| 401 | No valid secret for this trigger. Missing, disabled, revoked and wrong are one answer, so never retry a 401 with the same secret | no |
| 403 | A foreign or `null` `Origin` — a browser page, not a sender | no |
| 405 | Any method but `POST`, with `Allow: POST` | no |
| 409 | This `(trigger, key)` was recorded with a different body; the recorded event is untouched | no — use a new key |
| 413 | Body over 65536 bytes | no |
| 429 | Over 10 attempts a minute for this trigger, with `Retry-After` | yes, after one window |
| 503 | The trigger already has 20 receipts still awaiting launch, or the journal could not be written (the event was **not** recorded) | yes |

With the default `0.0.0.0` bind this route is reachable from the LAN, so the secret is
the credential: give each trigger its own, keep it out of shell history and
source control, and rotate it (`POST /api/webhooks/{trigger_id}/rotate`) the
moment it is exposed.

## State

- Project and chat state: `.runtime/web_projects.json`. `.runtime/server.lock` prevents two backend processes from owning this registry, and `.runtime/web_projects.audit.jsonl` records append-only mutation IDs/revisions for repair without storing chat content. On-disk shape mirrors the `ProjectInfo` and `ChatInfo` dataclasses in `ciao/web/project_chats.py`; `to_dict()` on each defines the JSON fields. `ChatInfo.user_turn_timings` holds per-turn `{sent_at, completed_at, duration_ms}` keyed by user-turn index (as str); the matching `_turn_perf_started` map on `ProjectChatManager` is in-memory only.
- `ChatInfo.pending_question` (string, in `to_dict()` so it rides every chat list / chat object): raw AskUserQuestion JSON (`{"questions": [...], "request_id": ..., "session_id": ...}`) set when the model paused the chat on a question. Native V2 forms persist this field until the server acknowledges the matching `question_response` (including an explicit cancel); transport loss or a terminal stream frame is not an acknowledgement. The PWA reads it on chat open to rebuild the interactive question picker after a reload. A native form persisted across an engine restart carries `"stale": true`. A form with no provider and no running turn is "dead": `question_response` cancel clears it, reply clears it and starts a normal turn whose prompt carries the answer (`question_response_result.delivered_as_message: true`), and an ordinary `message` supersedes it. A form held by a live provider still blocks new turns. Empty string when no question is pending.
- `ChatInfo.pending_permission` (string): the same durable acknowledgement boundary for a native permission, with `{request_id, session_id, tool_name, message, tool_input}`. It is cleared only by a successful/authoritatively stale response, not merely because the SSE turn ended or the browser disconnected. A permission with no provider and no running turn is dead: an allow or deny clears it and reports ok with `expired: true` (an allow is not applied), and an ordinary `message` supersedes it.
- `ChatInfo.schedule_id` / `ChatInfo.schedule_title` (strings, in `to_dict()`): backlink to the schedule that created or drives the chat. Stamped in `prepare_schedule_chat` for both schedule branches (project-schedule new chat, fixed-chat reuse). Drives the automation banner in ChatPanel. Empty for interactive chats and for chats created before the field existed. See "Automation banner" above.
- Schedule state: `.runtime/schedules.json`. Shape and field semantics in `ciao/schedules.py` (`ScheduleEntry`); the `schedule` MCP tool describes the fields for `create` and `update`.
- Automation state: `.runtime/schedules.json` (`ciao/schedules.py`, `ScheduleEntry`), every cadence in one store. A legacy `.runtime/loops.json` is imported once on startup as `frequency: "interval"` entries — the `loop-…` id is kept as the `schedule_id` so deep links still resolve — and renamed `loops.json.migrated`. Interval entries additionally carry `interval_minutes`; their `missed` is always false, since relative cadence has no expected slot to have missed. A chat-owned loop that watches a pull request also carries `watch` (its URL) and the scheduler's `watch_state`, `watch_checked_at`, `watch_errors` and `watch_note`; no route sets them. `last_status` (`""` | `running` | `ok` | `error` | `busy` | `missing-chat` | `skipped`) is carried by every cadence: it is stamped `running` at dispatch and replaced by the run's outcome, which is what lets a wall-clock slot tell a completed run apart from one whose turn died mid-flight. A wall-clock entry whose run for the expected slot ended in `error` reports `missed: true` so it can be re-run from the UI (issue #486). `last_status` describes one dispatch, not the entry's whole history: `last_dispatch_id` (`<slot-day>#<token>`) names the dispatch it belongs to, so a run superseded by an overlapping one — a manual "Run now" started just before the cron slot — no longer writes its result over the current run's, while `last_completed_on` records the occurrence a completed run served so an already-done slot is never replayed because a later run for it failed (issue #490). A chat-owned loop also carries `owner_chat_id`, `expires_at`, `max_runs` and `run_count`: its lifetime is fixed at creation, and an ended loop is deleted, so it is never listed as ended. Its engine-internal failure streak (`fail_streak`, consecutive runs that ended `error`) is stored but not in the payload: no PWA surface reads it.
- Uploaded media: under the configured runtime/media directory

## Naming

See `README.md` "Project naming convention" for folder layout, frontmatter, and the auto-created `General` project.
Onboarding mutations return the full receipt. Revisions are global: a successful change increments once; repeating the current step at the current revision is a no-write success; any other stale mutation returns `409 onboarding_revision_conflict`. Completed targets replay successfully even with an old revision; exempt targets remain closed. Errors use `{error, code}` (`400 invalid_onboarding_request`, `404 onboarding_target_not_found`, `409 onboarding_target_closed` / `onboarding_finish_required`, `503 onboarding_not_initialized`, `500 onboarding_state_unavailable`). Completion records journey progress only: it does not verify provider connection, model readiness, backup or folder state. Deferred provider setup does not block it.
# Schedule drafts

- `GET /api/schedule-drafts/{draft_id}` returns the inactive draft's workspace
  and fields, or a created receipt with its `/schedules/{id}` href. Unavailable
  or expired drafts return 404. Responses are `Cache-Control: no-store`.
  A pending draft is unavailable if its source chat leaves its original project,
  even when both projects belong to the same workspace; older records without a
  source project also fail closed.
  A prompt proposal for an existing user schedule returns `state: "prompt_edit"`,
  its `schedule_id`, `title`, `workspace`, `revision`, `current_prompt`, and
  proposed `prompt`. A changed target revision returns 409. The signed browser
  saves only the prompt, with that revision, through `PATCH /api/schedules/{schedule_id}`;
  the draft's create endpoint does not accept prompt proposals.
- `POST /api/schedule-drafts/{draft_id}/create` accepts the ordinary browser
  schedule-create body and explicitly commits the proposal. It returns
  `{schedule, href}`; retries return the original schedule, regardless of the
  submitted body. Only a signed-in browser operator can commit; opening or
  dismissing a draft does not create or dispatch a schedule.
  Wall-clock cadences require a timezone; manual and interval drafts may omit it
  and use the ordinary scheduler's timezone default.
  A command proposed for a project is returned in `fields.command` alone. The
  operator may change or clear it; any command sent with that draft needs
  `approve_command: true`, or the commit returns 400.
  A proposed host command is returned in `fields.command` with the source
  `fields.chat_id`. Committing it requires `approve_command: true`, the same
  command, and the original workspace and `web_chat_id`. The saved approval
  covers the command, chosen prompt and timing, and original chat and workspace
  lifetime. Changed inputs or a missing original target prevent the command
  from running. A signed-in operator's `PATCH /api/schedules/{schedule_id}`
  that changes those inputs re-stamps the approval for the edited row (the
  operator's own edit is the approval); one that would move it off a live chat
  in its workspace returns 400 with an `error` the Automations editor shows.
  Agents cannot make these edits (`command_requires_operator`).
