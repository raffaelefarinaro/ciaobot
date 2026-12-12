# Spec delta: Automation permissions in chat

Status: proposed

## Objective

Give managed chats the same automation actions available to the retained operator
CLI. A typed chat, a scheduled run, a loop wake, and a webhook-started chat use
their actual permission mode and workspace. Their origin does not decide whether
they can use automation tools.

## Current behavior

`ciao/mcp_server.py` requires an attended input grant for most writes and has a
second managed-write allowlist. Several automation handlers in
`ciao/control_plane.py` also require a person-typed turn. Thus the same
schedule, loop, or webhook operation can succeed from the CLI and fail from
managed MCP even when both callers otherwise have the same authority.

## New behavior

| Surface | Supported behavior through managed MCP |
| --- | --- |
| Schedules | Preview, create, update, pause, resume, run, and delete supported user schedules. A prompt-only edit changes the prompt and does not dispatch a run. |
| Loops | Start, list, and stop bounded chat-owned loops, including self-stop when a loop wakes its own chat. |
| Webhooks | Create, edit, enable, disable, rotate, and delete same-workspace triggers using their existing revision and secret-handling rules. |

Use one active-execution check for these writes. Remove source-based denials and
special-case grants that become redundant for these operations. Reuse the
current MCP operations and control-plane validators. Update the tool and core
instructions so an explicit automation request uses the appropriate direct
operation. Keep `schedule {action:'draft'}` available when the caller requests a proposal
or the change is incomplete.

## Boundaries

- Keep workspace isolation, same-origin browser authentication, scoped and
  revocable MCP grants, Plan mode's read-only behavior, and the existing guard
  against causing a stronger execution mode than the calling chat can use.
- Keep conditional revision writes, protected system schedule fields, loop
  expiry and run caps, and existing webhook token redaction and rotation.
- This change covers automations. It does not change the explicit confirmation
  for permanent task deletion, delegated **Approve Done**, separate approval
  for durable Queue saves, or the editable unsent mail handoff.
- Update help and documentation to describe the same permissions the handlers
  enforce. No CLI fallback, runtime-store edits, or live routine replay.

## Acceptance and verification

- For each automation write, exercise the normal managed MCP entry point with
  the same workspace and mode in a typed and a background turn. Confirm the
  same authorization outcome and persisted effect.
- The example prompt-only update increments its revision without changing
  routing, cadence, or enabled state and without dispatching. Stale revisions,
  foreign targets, expired or stopped grants, and Plan-mode writes still fail.
- Test that scheduled loop self-stop still works within its owner and that
  webhook creation and rotation stay within existing secret and mode boundaries.
- Run the relevant ACP/MCP transport and schedule, loop, and webhook tests
  first. Then run `mypy ciao` and `pytest -n auto tests/` from the repo venv,
  and verify the resulting behavior in disposable state before installation.
