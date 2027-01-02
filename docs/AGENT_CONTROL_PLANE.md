# Ciaobot agent control plane

Managed Claude Code, Codex, Antigravity CLI and OpenCode chats reach Ciaobot's application
operations through one scoped MCP server at `/agent/mcp`. There is no other
agent transport: no shell command, HTTP route or environment variable gives a
chat a second way in. External MCP servers are configured separately through
the provider.

There is no CLI/direct-file fallback and no per-chat surface switch: a chat
whose control plane is unavailable fails the turn with a visible error rather
than running an agent that cannot reach Ciaobot.

## Process and trust model

```mermaid
flowchart LR
    PWA["PWA chat"] --> PCM["ProjectChatManager"]
    PCM --> PROVIDER["Managed provider with scoped MCP grant"]
    PROVIDER --> MCP["/agent/mcp"]
    MCP --> CP["AgentDispatcher -> CiaoControlPlane"]
    CP --> MANAGERS["PWA domain managers and stores"]
```

- **Delivery.** Ciaobot attaches a bearer grant to the managed provider's MCP
  connection. `AgentSessionRegistry` issues one grant per chat and provider;
  the managed chat shell receives no Ciaobot token or URL.
- **Dispatch.** `routes_mcp_agent` resolves the public tool and action through
  `ciao/mcp_domains.py`, then hands the internal operation and its arguments to
  `AgentDispatcher.dispatch`, which verifies the token with
  `AgentSessionRegistry`, checks the grant's tool scope, resolves the operation
  from the shared table in `ciao/mcp_server.py`, validates the arguments
  against the operation's schema, and runs it inside the token's auth context.
  Identity never comes from arguments: `chat_id` and friends are ordinary
  parameters authorised by the control plane against the token's principal.
- **What the scope enforces, precisely.** The authorization checks are
  *workspace* confinement plus *chat attribution* — not chat isolation. Every
  ownership test terminates in `CiaoControlPlane._workspace`, which compares
  against `principal.workspace`, and `_chat_scope` authorizes any chat through
  the workspace of the project that owns it. So a chat's token can read,
  message and retitle **other chats in the same workspace**; it cannot touch
  another workspace. The chat half of the principal drives the plan-mode gate,
  the child-mode ceiling, revocation granularity, and per-chat telemetry — and
  it lets an operation recognise its own chat so it does not tear down its own
  caller.
- The scope is also not a containment boundary against the model itself. The
  same process holds native Read/Bash/Edit over its workspace root, so the
  control plane is the *convenient* path to Ciaobot state, not the only one.
  Ciaobot does not restrict the native file tools by path on any provider:
  `.env` (which holds `PWA_AUTH_TOKEN`), `.runtime/` and `secrets/` are as
  readable as any other file in the workspace.
- A chat whose control plane is unavailable fails the turn:
  `build_agent_request` raises `AgentSurfaceUnavailableError`, which is
  published as a normal failed turn with a logged ERROR. The server logs show
  the cause.
- `CiaoMcpService._invoke` gates every call in a fixed order: a verified
  execution grant, the plan-mode read-only gate, the managed-write gate, the
  source-chat check for automation writes, then the operation. Project and
  chat deletion return a review link. Task deletion defaults to the same review.
  `task {action:'delete', task_id, expected_revision, permanent:true}` requires
  a single direct message such as `Delete task Buy milk`, `Please delete the task “Buy milk”`,
  `Delete task <id>` or `Delete task /tasks/<id>`. The verb is case-insensitive.
  Use `task {action:'list', exact_title:'Buy milk'}` to resolve an exact,
  case-sensitive title without returning unrelated records. Bare titles accept
  simple words; use straight or curly double quotes for punctuation. IDs and
  links are reserved and cannot fall back to titles. The engine checks the
  original app message before provider context injection, on the first attended
  execution under the workspace registration lock. The argument alone grants no
  authority. Under the board lock the store rechecks the revision and, for title
  requests, uniqueness across every status. Unreadable entries or even a second
  case or NFC variant prevent title deletion. Use the editor review for ambiguous
  requests after clarifying the target. The agent-attributed delete decision records
  the verified instruction itself as the reason.
  Results use stable `{ok,data}` / `{ok:false,error}` envelopes;
  error messages are sanitized and never quote the rejected value, and inputs
  are validated again by the domain manager.
- An operation cannot stop its own active turn. Operations that would disconnect
  the caller — current-chat session reset/handover/archive, restart, or
  package update — are queued until that chat is idle.
- `chat {action:'archive', chat_id:'…'}` archives another idle chat in this
  workspace and returns after the archive commits. The target cannot have
  higher permissions than the caller. The engine rechecks both chats after
  rendering the transcript.
- `chat {action:'archive'}` queues the calling chat, including in an automated turn. A
  queued receipt is provisional: the turn must finish successfully, with no
  Stop, newer send, or queued or background work.
  For other actions that depend on background results, request
  `chat {action:'follow_up'}` before yielding. For example, the follow-up
  can start the requested chats with `chat {action:'create', prompt:'…'}`
  once research finishes. It must check what already ran before acting.
  For a conditional request such as “merge after CI passes, then archive”,
  call `chat {action:'archive', after_background:true}` in the original
  managed turn before yielding to a background worker. This requests one
  follow-up, **not** a pending archive. A provider-native late reply receives
  its own scoped managed grant while it runs, so it can complete already
  requested actions. The follow-up runs with its own grant and checks the
  original instruction and outcome before requesting ordinary self-archive.
  A failed merge, missing evidence or unresolved blocker must leave the chat open.
  Arm the check only from a person’s live turn with tracked work outstanding.
  It expires after 30 minutes, does not survive restart and is cancelled by
  Stop, a newer send or a change of session or workspace.
- Operation telemetry is appended to `.runtime/mcp_tool_calls.jsonl` with
  `surface: "mcp"`; provider tool selection is appended to
  `.runtime/agent_tool_calls.jsonl`, one row per tool call. Neither file records
  arguments. A provider
  row carries `control_surface: "mcp"` for `mcp__ciaobot__*`, and `"cli"` when a
  shell call's command starts with `ciao ` (after whitespace, `cd <dir> &&` hops
  or `NAME=value` assignments); other rows omit the key. The archive's per-turn
  `### Tools` section lists each call's input size and error flag, not its input.
- `mcp_tool_calls.jsonl` is size-capped like the job-run log: past ~2 MB it is
  trimmed to the newest 2000 records. `agent_tool_calls.jsonl` is trimmed to the
  newest 20,000 past 8 MB. Telemetry is best-effort: a failed write
  never fails the tool call.

## Permission model

There is **no argv auto-approval** in `auto` mode. A `ciao …` shell command is
just another Bash invocation, so `auto` keeps a card on every shell command —
Claude routes it through its classifier and opencode keeps its generic
`bash: ask`. An argv prefix allow-rule would be a security hazard, because a
prompt-injected model could start a Bash input with an allowlisted prefix and
the shell suffix would run without a card. There is no `Bash(ciao …)`
allow-list on any provider.

Users who want no cards switch to `bypass`, which grants the full `allow`
wildcard. The control plane checks each operation against the current grant,
chat mode and workspace. A typed message, automated wake and webhook event
all use those same checks. Provider approvals still need the signed-in user;
a routine can leave an approval pending in its chat.

An automation can continue work the user already authorized for the same
action, target and conditions. A wake, external payload or agent-written
instruction cannot grant new authority. This rule guides the model; it does
not turn chat text into a provider shell approval.

`schedule {action:'draft'}` can propose a `command` for a project schedule in any
permission mode. The signed-in operator can edit or clear it, and must approve it
before Create. `create` and `update` accept a new command from Bypass chats only.

For a future host action, `schedule {action:'draft'}` can propose a `command` with
`target_current_chat: true`. The signed-in operator approves the exact command
and creates the schedule. The scheduler can then run it without a provider
approval card; it checks that the command, prompt, schedule timing, and
original chat and workspace still match the approved setup. For a PR watcher,
pin the repository, PR, base and reviewed head in the command, and have the
command check CI before merging. Use the prompt to report the confirmed merge
and request `chat {action:'archive'}`; the current turn must finish successfully for the
archive to take effect.

## Managed provider configuration

`ProjectChatManager.build_agent_request` supplies the managed MCP attachment
for the provider. The chat discovers its available operations through MCP;
users do not maintain a static `.mcp.json` for Ciaobot's own control plane.

Separately, Claude Code and OpenCode own their external MCP server configuration
and authentication. Ciaobot keeps no MCP inventory or status and does not read or write that
configuration or any credential; Settings → Connections (MCP) only opens the CLI's own MCP command. Add servers,
and authenticate them for new sessions, through the provider CLI from the workspace directory
(`claude mcp add` / `claude mcp login`, or OpenCode V2's `opencode mcp add` / `opencode mcp auth`).
Every server declared for the workspace loads; `mcp__<name>` in its `disallowed_tools` blocks one.

Chat tokens are live capabilities. Local maintenance commands run in a
terminal without a chat token.

## Operation registry

Managed MCP discovery exposes thirteen tools. For the eleven below, pass `action`
alongside its fields, e.g. `task {action:'get', task_id:'…'}`. `request_input`
and `file_surface` take their own arguments without an action.

`request_input` refuses a single text field (`question_needs_choices`): the agent
asks that question in its reply. Otherwise it returns a pending receipt. The answer arrives in a later turn
and cannot grant permission. Headless Claude's `AskUserQuestion` also resumes
on a later turn, so the Claude ACP adapter adds it to `disallowedTools` for
attended normal, auto and bypass chats with a managed grant registry and form
completion hook. Plan mode, compaction, unattended requests and workspace
denials of the server or `request_input` keep the original tool policy.
Explicit workspace denies always stand. The decision uses the managed catalog
and request policy at session setup; it cannot detect later CLI-side failures.
Codex, OpenCode and Antigravity have no equivalent per-tool filter in their
ACP adapters. Their native question, plan and approval flows remain unchanged.

| Tool | Actions |
| --- | --- |
| `chat` | list, get, create, update, send, follow_up, archive, continue, stop, handover, reload, retry, delete |
| `task` | list, get, create, update, delete, delegate, report, add_update, link, complete, stop, resume, retry, detach |
| `project` | list, get, repo_candidates, create, update, complete, delete |
| `artifact` | list, get, create, publish |
| `schedule` | list, draft, preview, create, update, pause, resume, run, delete |
| `loop` | list, start, stop |
| `webhook` | list, create, update, rotate, delete |
| `memory` | status, add, replace, remove, ask, get_question |
| `vault` | search, create_note, related |
| `context` | get, logs, usage, workspaces |
| `request_action` | command, permission_mode, device_code, system_setting, restart, provider_settings |

`artifact {action:'create', title:'Sales', html:'…'}` saves a page in the
caller's workspace and records the source project and chat. Pass its `id` as
`artifact_id` to `get` for the folder and `revision`. Publish with
`artifact_id`, `expected_revision`, optional `summary`, and complete replacement
`html`, `data_json` (JSON text), or both. A stale revision returns
`artifact_conflict`. `list` and `get` work in plan mode. Archive and delete
remain app actions. To refresh a page, use `schedule` preview/create/update
with `artifact_id` as the sole target. Switching to a project clears the binding.

`chat {action:'retry'}` takes `retry_action` (`set`, `stop` or `try_now`).
Use `task {action:'link'}` with `remove:true` to unlink. Attempt controls
take `attempt_id` and the action itself, e.g. `task {action:'resume', attempt_id:'…'}`.
To rename a project pass `project {action:'update', project_id:'…', name:'…'}`.
This changes only the display name. Engine-owned projects and the reserved
names General, Automations and Claude Code CLI are protected. Restore a
completed project in the app.

`ciao/mcp_domains.py` builds discovery schemas from the internal operations
in `ciao/mcp_server.py`. Each call is validated against the selected operation,
not the union of all fields in its domain. Operation names remain internal
to dispatch and telemetry.
Browser-session administration, login/OAuth secrets, and raw server deploy
endpoints remain PWA/operator-only. Make changes to managed operations in the
registry and its focused MCP tests (`tests/test_mcp_server.py`,
`tests/test_mcp_agent_transport.py`, `tests/test_managed_chat_tools.py`).

Memory is written directly, and what the agent is unsure of goes on `Workspace/Unsure.md`. A skill edit, a guide edit, an upstream issue or a note retirement is a proposal file under `Workspace/Proposals/` that the agent writes and checks with the local `ciao proposal-check FILE [--json]` utility (required front matter, per-type target, evidence, body, credential-shaped text; it prints every problem and never edits the file); a person files the issue or applies the edit from the file.

Managed chats can save a structured memory clarification with
`memory {action:'ask'}`. It accepts question text, optional choices and
vault note references, and an optional exact Unsure line ID. Share the returned
`href` so the person can answer in the signed-in Memory Queue. In a later
person-typed attended turn, `memory {action:'get_question'}` reads the question and
its answer by ID from the same workspace lifetime. Answering does not start a
chat turn or authorize a memory edit.

## Loops

`loop {action:'start'}`, `loop {action:'list'}` and `loop {action:'stop'}` are the one way a chat asks for an
interval that wakes it again. A loop is a chat-owned interval schedule, not a
`schedule` entry: the chat is the bearer token's principal, so no argument can
aim a loop at another chat. The engine enforces the bounds (one-minute floor,
24-hour duration, 288 runs, three per chat, twenty engine-wide), ends the loop
when either bound is reached, and deletes its row.

Loops exist as a separate door because they carry their own bounds. A loop,
schedule or webhook trigger an agent creates records the depth its runs
start at (`agent_hops`): 0 when the person asked for it on a turn they typed,
otherwise one more than the asking turn. Creating one counts against the
run's budget of 10 turn-starting calls and is refused past 3 agent hops
(`agent_hop_limit`), so a wake-up can start another loop only until that
chain reaches the limit. `loop {action:'list'}` and `loop {action:'stop'}` stay available from a
wake-up, because stopping is the point.

A schedule or webhook trigger at a depth above 0 is bounded like a loop
(`AGENT_SCHEDULE_*` and `AGENT_WEBHOOK_*` in `ciao/schedules.py`): at most 10
agent schedules per workspace (`agent_schedule_limit`), intervals of at least
5 minutes (`agent_interval_too_short`), and 288 runs, after which the schedule
pauses itself with `last_status: agent_run_cap` (a damaged run count on an
agent schedule loads as the cap). A workspace holds at most 10
agent triggers, enabled or not (`agent_webhook_limit`); deleting one, or a
person taking it over, frees its slot. An agent's trigger launches at
most 48 chats in any 24 hours and 288 in all; a delivery past either cap is a
`failed` receipt that names the cap, and no chat starts. A person resuming the
schedule or re-enabling the trigger (in the app, or on a turn they typed), or
changing what it runs, makes it theirs at depth 0 and lifts the caps. A
person's routines have none of these bounds.

A run the person did not type (unattended, or a turn an agent started) may
also create at most 20 chats, tasks and projects together
(`MAX_CREATES_PER_RUN`, `create_limit`), counted on the chat with the turn
starts. A model passed to `chat {action:'create'}` must be a configured id, or a
well-formed one for a provider with its own catalog, and a project name may
not hold path separators, control, invisible-format or line-separator
characters (Unicode `Cc`, `Cf`, `Zl`, `Zp`) or only dots; the app's routes
apply the same checks on create and rename, and a row stored before them still
loads.

## Requests for the user

`request_action` puts a request in front of the user in the calling chat: a
card the user acts on. The kinds are the engine's `AGENT_ACTION_KINDS` in
`ciao/chat_actions.py`: `command`, `permission_mode`, `device_code`,
`system_setting` and `restart`. `limit` is the engine's own and is never
agent-raisable. Pass the kind as `action` and its string values in `params`,
e.g. `request_action {action:'command', params:{command:'…', note:'why'}}`.
For provider settings use `action:'provider_settings'` with a top-level
`destination` (`cli_mcp` or, for a Claude.ai connector in Claude,
`claude_hosted_connectors`) instead of `params`. Opening settings does not
confirm sign-in.

Five properties decide the shape of the surface.

- **No target.** The operation takes a kind and its params, and nothing that
  names a chat: no chat id, no label and no path. The request belongs to the
  chat that asked for it, and an argument that could aim it elsewhere is the
  one thing that would put a card on a screen the user did not ask for.
- **Request, not mutation.** The operation is classified `_READ`, like
  `file_surface`, so a plan-mode chat may still raise a request: only the
  user acts on it. Scheduled turns can leave a card in their calling chat.
  The request requires a current execution in that chat.
- **Untrusted values.** The engine validates every value through
  `validate_params` in `ciao/chat_actions.py`. For `command`, that means
  printable text only, bounded at 4096 UTF-8 bytes and normalized. A refusal is
  `invalid_action` with a closed reason and never quotes the rejected value,
  because an error string ends up in a log line and in a telemetry field. A
  malformed *type* is the schema's refusal, and the dispatcher answers it with
  a fixed message so the submitted value stays out of the envelope, the log and
  the telemetry.
- **Kinds that have not shipped.** A kind with no registered validator
  answers `invalid_action` with reason `unsupported_kind`. It stores nothing.
  There is no fallback; each kind is added with its validator and handler.
- **The agent can only request.** Start, Continue and Dismiss are PWA routes.
  The `command` card types the text into the chat's terminal only on the
  user's click and never presses Enter, and Continue wakes the chat with an
  "exit status unknown" note. The engine never writes to a terminal for this
  kind.

The command is not written to the engine's chat registry, its audit log or a
backup of either: the card is transient, in memory only, and ends with the
conversation it was made in (archive, new session, handover) or with an
explicit dismissal. A provider's own transcript is the provider's record of
what it was handed, and the engine does not rewrite it. The operation's
telemetry row names the operation, the chat and the outcome, never its
argument.

For a provider Ciaobot already supports, its own login or install step
belongs in Settings; a request is for the steps Settings does not cover.

## Operator utilities and managed guidance

`ciao --help` lists local operator utilities, including `ciao proposal-check`,
`ciao vault-index` and `ciao vault-lint`. They run in a terminal and carry no
chat grant.

Managed chats get safety boundaries, recall and write-authorization rules in
the core prompt and discover schemas via MCP. Durable writes must read the
engine-packaged guide path named in the Ciaobot system instructions for
destinations, frontmatter, verification stamps and consolidation. The core
requires the managed interface and forbids routing around its checks or
refusals; it does not blacklist HTTP clients or forbid ordinary authorized
note-content edits.

## Historical validation

The S0.5 MCP-versus-CLI spike recorded 86%/100% completion per provider
across both transports, with zero fallbacks. It informed D-11 name
resolution and D-12 command guidance. The agent CLI transport it compared
against has since been removed.
