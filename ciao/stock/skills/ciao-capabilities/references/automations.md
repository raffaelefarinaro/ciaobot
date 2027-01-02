# Automations and webhook triggers

## Automations

- **Auto-archive notifications:** Ciaobot waits for the archive decision before announcing a successful run or retry. Archived results stay quiet. If the chat stays open and unread, you still get the result. Questions, approval requests and failures can alert you immediately.

- **Managing a routine:** swipe right to pause or resume, or left to delete a removable routine. You can also open its **…** menu. **Undo** is available for five seconds. Deletion waits until the notification expires or you dismiss it, so a due run can still start during that time. System routines cannot be deleted.

- For scheduled work to start on time, the computer running the engine must be awake. In Ciaobot for Mac, open **Settings → This Mac** under **Preferences** and turn on **Keep this Mac awake** to prevent idle sleep while the app runs. For a standalone engine or a remote host, check the power settings on the computer running the engine.
- **When a chat suggests a routine.** After the requested work, a direct conversation can include one brief offer across automation and learning. Skip unattended runs, isolated chores without a deadline, vague timing, and work that needs unavailable permissions. Check `schedule {action:'list'}` for equivalent coverage (including paused routines). Check known drafts and `ciao learning-digest` feedback for the same purpose and project. Skip incomplete checks, open proposals and dismissed or unanswered ideas.
- Explain what keeps happening, what the person could act on and when, the target project, access needed and when checks end. For example: “You've checked RSVPs manually three Fridays running. Want a read-only draft to flag missing replies in the party project next Friday at 09:00 Zurich time, once before the catering cutoff?” Check once after a dated dependency is due and before the person needs to act. State how to stop an ongoing routine; a prompt instruction alone cannot disable a schedule.
- Wait for permission to draft. Recheck coverage, then use `schedule {action:'draft'}` once and share the returned link. Only **Create** in the signed-in app activates it. Never start a loop, create or run a schedule, or grant access on the strength of an offer. A refusal ends it; use reasons as feedback within their stated scope.
- Workspace Care can leave an `automation` proposal in `Workspace/Proposals/`. When asked to turn one into a draft, verify its evidence, permissions, timing and target again. For a prompt change pass only the schedule ID and the full revised `prompt`. Leave **Save prompt** to the person. Pausing or retiring a routine requires separate authorization.
- Use `schedule {action:'list'}` to find a saved schedule and its revision. Use `schedule` with action `create` or `update` to save fields, or `run`, `pause`, `resume` or `delete` when requested. A prompt edit saves the new text without running it. Use `schedule {action:'draft'}` when asked for an inactive proposal; share its review link.
- For a saved dashboard refresh, choose the artifact as the schedule target. Pass `artifact_id` without `project_id` to preview, create or update. Each run can publish fresh data while keeping the layout. Archiving the artifact pauses linked schedules.
- **Command (optional): check before spending tokens.** A schedule can run a shell command before its prompt. If it exits 0 and prints nothing, the run ends: no chat, no model, no tokens. If it prints something or fails, the prompt runs with the output or error added in front. Use it when a cheap check can tell there is nothing to do, such as a day off, no new files or no open pull requests. Skip it when the prompt has work on every run.
  - It runs in the workspace's folder on the computer running the engine, with no permission prompt, and stops after 10 minutes. Write it to print only when the prompt should run, and let real errors fail. For anything longer than one line, save a script in the workspace and call it. Test the command once before saving it.
  - The person adds or changes it under **Command (optional)** when creating an automation, or in Automations → the automation → Prompt → **Edit**. **How commands work** there explains it with an example.
  - From a chat in Bypass mode, pass `command` to `schedule {action:'create'}` or `{action:'update'}`. In any other mode, pass `command` to `schedule {action:'draft'}` for a new schedule and share the link: the person can edit the command and must approve it. For an existing schedule, give them the command to paste.
- For a watcher that needs one host action approved in advance, use `schedule {action:'draft'}` with `command` and `target_current_chat: true`. Build the exact target and conditions into the command, and ask the person to review the draft in Automations. For a PR, pin the repository, PR, base and head; check CI and emit a confirmation only for the verified merge, then report it and archive if requested. The signed approval is tied to the saved schedule and this chat, so a later wake does not need a new typed turn.
- Use `loop` for a bounded check in this chat. Pass an owned loop's ID to stop it, or omit the ID from its own wake. Automation actions use the chat's permission mode and workspace regardless of how the turn started.
- One primitive covers every cadence. An automation dispatches its prompt as a chat turn at a time of day (daily/weekly/monthly/once, timezone-aware), every N minutes, or only when the user clicks Run. Configure it on the **Automations page** or propose it in chat as above.
- **Two targets, and the choice matters.** Point an automation at a **project** and each run opens a fresh chat there with its own model and provider — right for briefings, reports, and maintenance. Point it at an existing **chat** on the Automations page and every run continues that conversation, inheriting its model and mode.
- **Check every N minutes in this chat** with `loop {action:'start'}`, bounded by an end time or run count; `loop {action:'list'}` lists this chat's loops and `loop {action:'stop'}` stops one. The loop wakes this chat, is listed in Automations, and ends on its own. Limits are fixed by the engine: cadence from 1 minute to 24 hours, at most 288 runs, at most 3 loops per chat and 20 across the engine, and a loop ends at its expiry or one interval after its last run. A wake-up that needs a provider approval is skipped, not retried. A loop cannot be extended: stop it and start a new one.
- **Wait for a pull request** with `loop {action:'start', watch:'https://github.com/OWNER/REPO/pull/N'}`. The engine reads it with this computer's `gh` sign-in and starts no turn while nothing changed. The chat wakes when the pull request is merged or closed, a check fails or was never run, all checks finish, a review decides, a conflict appears, someone pushes, GitHub cannot be read three times in a row, or the loop is about to end. Only wake-ups count towards `max_runs`, so a short cadence such as `2m` is cheap; with `max_runs` the loop ends after 24 hours at the latest. It works for github.com pull requests only.
- **Every N minutes for a project** is an interval schedule: each run opens a fresh chat in that project and the routine has no end. Interval runs that come due while their chat is still working are skipped and retried shortly after, never queued, and the cadence resumes after a restart rather than replaying what it missed.
- **When proposing one**: ask which workspace/project when unclear. Offer a concise draft with cadence, next run and target; the person reviews and creates it in the signed-in app. An automation belongs to one logical workspace.
- Time-of-day runs that were due while the app was off are caught up on the next launch; each workspace shows how many it missed. A run that dispatched but stopped before it finished (a restart mid-turn, a killed model process) counts as missed too — it is recovered once on the next launch, and stays listed as missed if that recovery fails as well. A run that completed is never repeated. Interval runs are not replayed — their cadence just resumes.
- System maintenance schedules ship with the app and appear on the Automations › Schedules page above the user's own. Chat loops have their own Loops page, and the sidebar's Next up lists the soonest runs.

## Webhook triggers (the other direction: events in, not times out)

Automations run because a time arrived. A **webhook trigger** runs because
something outside called a URL: a CI provider, a monitoring agent, a
home-automation box. Configure them on Automations › Webhooks or through the
managed `webhook` tool (actions `list`, `create`, `update`, `rotate`, `delete`).
The sender's call is documented in `PWA_API.md`.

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
