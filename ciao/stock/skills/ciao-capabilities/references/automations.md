# Automations and webhook triggers

## Automations

- For an attended, person-typed request, use `schedule_draft` to propose a new inactive schedule, omitting unknown fields. To revise a saved schedule's prompt, find it with `schedules_list` and call `schedule_draft` with its `schedule_id` and the complete revised `prompt`. Show the returned review link: the proposed text is already filled in for the person to review and save. For changes to other settings, link to the saved schedule's full editor. Do not use the CLI as a fallback.
- In managed MCP, use the discoverable chat loop tools for a bounded check in this chat. An unattended loop wake may stop only its own exact active loop, not another loop; honor a refusal. Workspace Care runs its approved steps inline under its own grant, not as a native child.
- One primitive covers every cadence. An automation dispatches its prompt as a chat turn at a time of day (daily/weekly/monthly/once, timezone-aware), every N minutes, or only when the user clicks Run. Configure it on the **Automations page** or propose it in chat as above.
- **Two targets, and the choice matters.** Point an automation at a **project** and each run opens a fresh chat there with its own model and provider — right for briefings, reports, and maintenance. Point it at an existing **chat** on the Automations page and every run continues that conversation, inheriting its model and mode. For a bounded chat check use the chat loop tools.
- **Check every N minutes in this chat** with `loop_start`, bounded by an end time or run count; `loop_list` lists this chat's loops and `loop_stop` stops one. The loop wakes this chat, is listed in Automations, and ends on its own. Limits are fixed by the engine: cadence from 1 minute to 24 hours, at most 288 runs, at most 3 loops per chat and 20 across the engine, and a loop ends at its expiry or one interval after its last run. A wake-up that needs an approval is skipped, not retried. A loop cannot be started by a scheduled run, and a loop cannot be extended: stop it and start a new one.
- **Every N minutes for a project** is an interval schedule: each run opens a fresh chat in that project and the routine has no end. Interval runs that come due while their chat is still working are skipped and retried shortly after, never queued, and the cadence resumes after a restart rather than replaying what it missed.
- **When proposing one**: ask which workspace/project when unclear. Offer a concise draft with cadence, next run and target; the person reviews and creates it in the signed-in app. An automation belongs to one logical workspace.
- Time-of-day runs that were due while the app was off are caught up on the next launch; each workspace shows how many it missed. A run that dispatched but stopped before it finished (a restart mid-turn, a killed model process) counts as missed too — it is recovered once on the next launch, and stays listed as missed if that recovery fails as well. A run that completed is never repeated. Interval runs are not replayed — their cadence just resumes.
- System maintenance schedules ship with the app and appear on the Automations › Schedules page above the user's own. Chat loops have their own Loops page, and the sidebar's Next up lists the soonest runs.

## Webhook triggers (the other direction: events in, not times out)

Automations run because a time arrived. A **webhook trigger** runs because
something outside called a URL: a CI provider, a monitoring agent, a
home-automation box. Configure them on the Automations › Webhooks page; managed
chat may list triggers with `webhook_list`, but cannot mutate them. See
the sender's own call is a short `curl` recipe in `PWA_API.md`.

- **Each trigger has its own revocable secret**, shown once when it is created
  or rotated and never readable again (only a hash is kept). Create one,
  hand the secret to the sender, enable it; rotate it the moment it is exposed —
  rotation kills the previous secret immediately, so a sender holding the old one
  stops working on the spot. Deleting a trigger destroys its secret for good, and
  archiving a workspace destroys every trigger secret in it, so restoring that
  name later cannot bring an old secret back to life.
- **The ingress is a separate machine surface**, not the dashboard: it takes that
  one trigger's bearer secret and an idempotency key, never the PWA password and
  never a browser session cookie. The dashboard password is not a webhook
  credential and cannot be used as one.
- **A new trigger does nothing until it is enabled**, on purpose: you can
  configure it fully while it cannot be called.
- **The sender's only input is event text.** It cannot choose the workspace,
  project, chat, model or permission mode.
- **A webhook event is an ordinary new chat.** The turn it launches runs in the
  trigger's own project with the same permission mode and model a new chat gets
  (Settings → Providers); there is no separate per-trigger mode. If it
  needs an approval, that is an ordinary approval card waiting for you in
  **Needs-you**. If your new-chat default is bypass, webhook turns run in bypass
  too.
- **Instructions plus content.** The trigger's instructions say what to do; the
  sender's text carries the content to work on (an error, an order number, a
  link) and arrives quoted as data, so it cannot add instructions of its own.
- **What can send events:** anything that can make an HTTP POST with a custom
  header and JSON body — a GitHub Actions step, an n8n HTTP Request node,
  Zapier/Make webhook actions, Home Assistant, a script. GitHub's built-in repo
  webhooks cannot (they send their own payload and an HMAC signature, not a
  bearer secret). The sender must be able to reach the engine, so a cloud
  service needs a route onto the user's Tailscale network.
- **`202 accepted` means the event was recorded**, not that the work happened:
  the chat it becomes is an ordinary one you open yourself. If the launch could
  not happen (a deleted project, a disabled trigger), the receipt says so and
  nothing is retried behind your back.
- Reusable for "whenever X happens, open a chat and do Y" — say what the sender
  should POST and Ciaobot can set up the trigger, or configure it yourself when
  the user wants to do it by hand.
- **Network blips:** if a routine's job cannot reach an external service, the run re-tries itself in the same chat after 10, 20 and 40 minutes; Automations shows "Retrying" meanwhile and "failed" if all three attempts miss.
