# Ciaobot control plane and operator CLI

Managed Claude, Codex and OpenCode chats use Ciaobot's scoped MCP server for
application operations. The retained CLI serves operators and existing
scripts. Both transports share an operation registry, scoped bearer
authentication, plan-mode gates, result envelopes and telemetry. External
MCP servers are configured separately through the provider.

There is no CLI/direct-file fallback and no per-chat surface switch: a chat
whose control plane is unavailable fails the turn with a visible error rather
than running an agent that cannot reach Ciaobot.

## Process and trust model

```mermaid
flowchart LR
    PWA["PWA chat"] --> PCM["ProjectChatManager"]
    PCM --> PROVIDER["Managed provider with scoped MCP grant"]
    PROVIDER --> MCP["/agent/mcp"]
    CLI["Retained CLI with a CLI-audience bearer"] --> R["POST /agent/v1/{op}"]
    MCP --> CP["AgentDispatcher -> CiaoControlPlane"]
    R --> CP
    CP --> MANAGERS["PWA domain managers and stores"]
```

- **Delivery.** Ciaobot attaches an MCP-audience grant to the managed
  provider's MCP connection. The managed chat shell does not receive
  `CIAO_AGENT_TOKEN` or `CIAO_AGENT_URL`; those variables remain the inputs
  to the retained CLI transport where a CLI-audience grant already exists.
- **Transport.** The retained CLI posts to `POST /agent/v1/{op}` with
  `Authorization: Bearer <token>`. `AgentDispatcher` verifies the token with
  `AgentSessionRegistry` (formerly `McpSessionRegistry`), resolves the operation
  from the shared table in `ciao/mcp_server.py`, and runs it through the same
  auth context — so every control-plane guard, the `{ok,data}` envelope,
  argument validation and telemetry are shared. Identity never comes from
  arguments: `--chat` and friends are ordinary parameters authorised by the
  control plane against the token's principal.
- **What the scope enforces, precisely.** The authorization checks are
  *workspace* confinement plus *chat attribution* — not chat isolation. Every
  ownership test terminates in `CiaoControlPlane._workspace`, which compares
  against `principal.workspace`, and `_chat_scope` authorizes any chat through
  the workspace of the project that owns it. So a chat's token can read,
  message, retitle, archive and delete **other chats in the same workspace**; it
  cannot touch another workspace. The chat half of the principal drives the
  plan-mode gate, the child-mode ceiling, revocation
  granularity, and per-chat telemetry — and it lets an operation recognise its
  own chat so it does not tear down its own caller.
- The scope is also not a containment boundary against the model itself. The
  same process holds native Read/Bash/Edit over its workspace root, so the
  control plane is the *convenient* path to Ciaobot state, not the only one.
  Ciaobot does not restrict the native file tools by path on any provider:
  `.env` (which holds `PWA_AUTH_TOKEN`), `.runtime/` and `secrets/` are as
  readable as any other file in the workspace.
- A chat whose control plane is unavailable fails the turn:
  `build_agent_request` raises `AgentSurfaceUnavailableError`, which is
  published as a normal failed turn with a logged ERROR. The
  `GET /api/agent/status` endpoint (Settings → Agent CLI) and server logs show
  the cause.
- Plan-mode chats cannot call mutating operations. Results use stable
  `{ok,data}` / `{ok:false,error}` envelopes, and inputs are validated again by
  the domain manager.
- An operation cannot stop its own active turn. Operations that would disconnect
  the caller — current-chat session reset/handover/archive/delete, restart, or
  package update — are queued until that chat is idle.
- On managed MCP, `chat_archive` queues only the calling chat on a person's
  typed turn. A queued receipt is provisional: the turn must finish
  successfully, with no Stop, newer send, or queued or background work.
- Operation telemetry is appended to `.runtime/mcp_tool_calls.jsonl` with
  `surface: "mcp"` or `surface: "cli"`; provider tool selection is appended to
  `.runtime/agent_tool_calls.jsonl`. Neither file records arguments. A provider
  row carries `control_surface: "cli"` when a shell call's command starts with
  `ciao ` (after whitespace, `cd <dir> &&` hops or `NAME=value` assignments), and
  `"mcp"` for `mcp__ciaobot__*`; other rows omit the key. The archive's per-turn
  `### Tools` section lists each call's input size and error flag, not its input.
- `mcp_tool_calls.jsonl` is size-capped like the job-run log: past ~2 MB it is
  trimmed to the newest 2000 records. Detailed records therefore cover only that
  retained window, but the per-tool counters of everything dropped are rolled
  into `.runtime/mcp_tool_calls_totals.json` first, so the Settings usage table
  keeps reporting lifetime totals. `GET /api/mcp/usage` states the split rather
  than leaving it implied. Telemetry is best-effort in both directions.

## Permission model

There is **no argv auto-approval** in `auto` mode. A `ciao …` shell command is
just another Bash invocation, so `auto` keeps a card on every shell command —
Claude routes it through its classifier and opencode keeps its generic
`bash: ask`. This is deliberate: an argv prefix allow-rule is a security hazard,
because a prompt-injected model could start a Bash input with an allowlisted
prefix (`ciao help >/dev/null; <cmd>`) and the shell suffix would run without a
card. There is no `AGENT_CLI_ALLOW_PATTERNS` / `AGENT_CLI_ASK_PATTERNS` and no
`Bash(ciao …)` allow-list on any provider.

Users who want no cards switch to `bypass`, which grants the full `allow`
wildcard. The server-side floor (mode gates, `unattended_forbidden`, workspace
confinement) remains the real security boundary, independent of the harness
permission rows.

## Managed provider configuration

`ProjectChatManager.build_agent_request` supplies the managed MCP attachment
for the provider. The chat discovers its available operations through MCP;
users do not maintain a static `.mcp.json` for Ciaobot's own control plane.

Separately, Claude Code and OpenCode own their external MCP server configuration
and authentication. Ciaobot keeps no MCP inventory or status and does not read or write that
configuration or any credential; Settings → Extensions → MCP servers only opens the CLI's own MCP command. Add servers,
and authenticate them for new sessions, through the provider CLI from the workspace directory
(`claude mcp add` / `claude mcp login`, or OpenCode V2's `opencode mcp add` / `opencode mcp auth`).
Every server declared for the workspace loads; `mcp__<name>` in its `disallowed_tools` blocks one.

Chat tokens are live capabilities. Local maintenance commands run in a
terminal without a chat token.

## Operation registry

`OPERATIONS` in `ciao/mcp_server.py` defines operation names and schemas.
Managed MCP discovery lists the tools available to the calling chat.
`GET /api/agent/status` reports registered operations. Browser-session
administration, login/OAuth secrets, and raw server deploy endpoints remain
PWA/operator-only.

`tests/test_agent_surface.py` checks that every retained parser leaf for an
operation resolves to a CLI-exposed registry entry and that every such entry
is reachable. `tests/test_cli_docs_drift.py` checks the operator syntax against
the parsers. Make changes to managed operations in the registry and its
focused MCP tests.

Memory is written directly, and what the agent is unsure of goes on `Workspace/Unsure.md`. A skill edit, a guide edit, an upstream issue or a note retirement is a proposal file under `Workspace/Proposals/` that the agent writes and checks with `ciao proposal-check FILE [--json]` (required front matter, per-type target, evidence, body, credential-shaped text; it prints every problem and never edits the file); a person files the issue or applies the edit from the file.

Managed chats can save a structured memory clarification with the MCP-only
`memory_queue_question_ask`. It accepts question text, optional choices and
vault note references, and an optional exact Unsure line ID. Share the returned
`href` so the person can answer in the signed-in Memory Queue. In a later
person-typed attended turn, `memory_queue_question_get` reads the question and
its answer by ID from the same workspace lifetime. Answering does not start a
chat turn or authorize a memory edit.

## Loops in the retained CLI

`ciao loop start|list|stop` is the one way a chat asks for an interval that
wakes it again. It is a chat-owned interval schedule, not a `ciao schedule`
entry: the chat is the bearer token's principal, so there is no `--chat` flag
and no argument can aim a loop at another chat. The engine enforces the bounds
(one-minute floor, 24-hour duration, 288 runs, three per chat, twenty engine-wide),
ends the loop when either bound is reached, and deletes its row.

Loops exist as a separate door because an unattended `ciao schedule create
--frequency interval` would escape any bound and run with nobody watching. That
path is refused from an unattended turn (`unattended_forbidden`). A wake-up is
unattended and not person-typed, so it cannot start a loop, which stops a loop
from spawning another. `loop list` and `loop stop` stay available from a
wake-up, because stopping is the point.

## Requests for the user in the retained CLI

`ciao chat needs-action KIND [flags]` puts a request in front of the user in
the calling chat: a card the user acts on. The kinds are the engine's
`AGENT_ACTION_KINDS` in `ciao/chat_actions.py`: `command`, `permission_mode`, `device_code`, `system_setting` and `restart`.
`limit` is the engine's own and is never agent-raisable.

```
ciao chat needs-action command --command-file FILE [--note TEXT]
ciao chat needs-action permission_mode --mode MODE [--note TEXT]
ciao chat needs-action device_code --tool gh|az
ciao chat needs-action system_setting --setting NAME [--note TEXT]
ciao chat needs-action restart --reason config|update [--note TEXT]
```

The CLI routes each flag to the one kind that takes it; a flag that does not
apply to the chosen kind is a usage error (exit 2) before any request is made.

Five properties decide the shape of the surface.

- **No target.** The operation takes a kind and its params, and nothing that
  names a chat: there is no `--chat`, no label and no path. The request
  belongs to the chat that asked for it, and an argument that could aim it
  elsewhere is the one thing that would put a card on a screen the user did
  not ask for. The chat is the token's principal's own, resolved by its
  **exact** id, not by a title, which is a name the caller chose.
- **Request, not mutation.** The operation is classified `_READ`, like
  `file surface`, so a plan-mode chat may still raise a request: only the
  user acts on it. An unattended turn (a schedule) is refused with
  `unattended_forbidden`, since nobody is in front of the screen to review
  it. An archived chat is refused with `chat_archived`.
- **Untrusted values.** The CLI only routes flags; it never validates a
  value. The engine validates through `validate_params` in
  `ciao/chat_actions.py`. For `command`, that means printable text only,
  bounded at 4096 UTF-8 bytes and normalized, with the text read from a file
  (never a shell argument, never from a credential-adjacent path, and never
  from anything that is not an ordinary file, since a FIFO or a device would
  block the read). A refusal is `invalid_action` with a closed reason and
  never quotes the rejected value, because an error string ends up in a log
  line and in a telemetry field. The argument is a plain string so that no
  schema *constraint* on the text can put a rejected value inside a
  validation error. A malformed *type* is the schema's refusal, and the raw
  tool error does carry the submitted value: what keeps it out of the
  engine's HTTP envelope, its log and its telemetry is the dispatcher, which
  answers with the error's first line only.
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

## Operator help and managed guidance

`ciao --help` lists local operator utilities, including `ciao proposal-check`,
`ciao vault-index` and `ciao vault-lint`. Bare `ciao help` prints the full
[operator reference](../ciao/stock/operator_help/index.md); a topic prints
the shared entry and one grouped reference, bounded to 16,000 UTF-8 bytes.
Topics are `memory`, `vault`, `queues` (memory and
review); `note`, `file`, `chat`, `project` (workspace operations); `task`;
`schedule`, `loop`, `webhook`, `context`, `stats`, `workspace`, `repo`
(automation and status); and `examples`. Use topic help for detailed lookups;
`ciao <noun> --help` gives group syntax. Agent-surface commands use JSON envelopes; the top-level review-queue
commands have their own documented output conventions.

Managed chats get safety boundaries, recall and write-authorization rules in
the core prompt and discover schemas via MCP. Durable writes must read the
engine-packaged guide path named in the Ciaobot system instructions for destinations, frontmatter,
verification stamps and consolidation. Integration and provider mechanics stay
in their relevant skills or CLI help. The core requires the managed interface
and forbids routing around its checks or refusals; it does not blacklist HTTP
clients or forbid ordinary authorized note-content edits.

## Historical validation

The S0.5 MCP-versus-CLI spike recorded 86%/100% completion per provider
across both transports, with zero fallbacks. It informed D-11 name
resolution, D-12 command guidance, and the retained CLI permission posture.
