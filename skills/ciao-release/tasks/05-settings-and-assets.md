# 05 — Settings, and the asset lists

**Goal:** Settings is where three lists were recently re-scoped to the selected
workspace. The reads and the writes were changed together on purpose, so this
is where a partial change shows up.

**Preconditions:** task 04 finished. Keep using the same tab. Screenshots go to
`$TMPDIR/ciao-release-walk/<version>/` as `05-settings-<step>.png`.

## Step 1 — walk every Settings route

Settings is **not a single page that scrolls**. Each section has its own route,
listed in the sidebar, and each renders only its own cards:

`/settings` (General, the default), `/settings/devices`,
`/settings/providers`, `/settings/advanced`, `/settings/workspace` (the
Overview cards, then the All workspaces card) and `/settings/extensions`
(Skills, Subagents, Commands and MCP servers as sections `#skills`,
`#subagents`, `#commands` and `#mcp`, under a jump bar of pills with counts).
The retired paths `/settings/appearance`, `/settings/access`,
`/settings/workspaces`, `/settings/skills`, `/settings/subagents`,
`/settings/commands` and `/settings/mcp` redirect to their new home; open one
or two and check that they land on the right page and section.

Visit each route in turn. On each one, **wait for that route's own heading or
load state to resolve** — do not sleep a fixed interval and call it loaded.
`/settings/models` redirects to `/settings/providers`; it is not a section of
its own. The sidebar rail has two groups: Ciaobot (General, Devices,
Providers, Advanced) and the active workspace (Workspace, Extensions).

`/settings` (General) carries Updates, What can Ciaobot do?, app install,
notifications, grouped keyboard shortcuts, start at sign-in, Appearance and
open source. `/settings/workspace` is the active workspace's page: the
Workspace card, chats and models, shared brains, archive (where available),
workspace health, memory backup and All workspaces. On a Mac, confirm that
General can restore a hidden menu bar icon. `/settings/advanced` carries This
host, the Ciaobot folder and Developer (source checkout). `/settings/devices` carries iPhone pairing (with an
HTTPS address: the QR code, the address and the App Store link; without one:
the three-step setup) and the Password card (no Network access card: the
engine always listens on every interface). Watch for:

- The online backup card shows state and last successful upload; scope,
  repository and raw diagnostics sit behind a native `<details>` disclosure.
- The "What can Ciaobot do?" card links out to the public
  feature guide.

The **"On this page" rail is route-specific**: it is built from the cards the
current tab rendered (`tocItems` in `web/src/components/SettingsView.vue`), so
it lists the sections of *that* route, not the six Settings sections on one
scroll. A rail that names another route's cards is a finding.

On `/settings/providers`, compare each provider row's version (OpenCode and Claude)
with `ciao/stock/provider-versions.json` on the release branch. A mismatch is a
release blocker: report it, do not fix it here.

**Every section must load without hanging.** A section that never resolves is a
finding; do not wait on it more than once.

**Settings has no search box of its own.** Open **Search** in the sidebar from a
Settings page: it must start in the **Settings** tab. Type a control name, open
the result and check it lands on that control. Repeat from Automations and Chats:
each starts in its own tab.

## Step 1b — Permission mode note

Open `/settings/providers`. Under each available provider, the Permission mode
select is followed by a note that bypass gives the agent full access to
everything this user account can reach, and a link to that CLI's own permission
docs. The note must render and the link must open the CLI's docs. Each
workspace row's summary line (the provider label) must not
mention file access. Do not change the mode.

## Step 2 — the three asset lists are scoped to one workspace

This is the point of the task. **Skills, Subagents and Commands
belong to the selected workspace, and all three load on the Extensions page.**
The MCP servers section holds no list: one button per installed agent.
Open `/settings/extensions` in the first workspace and record the visible rows
of each list; switch workspaces and record them again. The Extensions page
refetches immediately on a workspace switch while it is open; otherwise it
reloads when opened. On a single-workspace install there is nothing to
switch to: report the before/after checkpoint **BLOCKED** rather than inventing
a second workspace.

Record the names visible in the three lists (for example by reading the text of
the skill-name and row elements in the page).

**Watch for, precisely:**

- The open Extensions page refetches on the switch; do not expect it to fetch
  while another Settings page is open. Check each list in each workspace.
- **Stock skills stay in every list.** `sync-skills` installs them into every
  agent root, so a scoped list still shows the built-ins. Their absence is a bug,
  not the scoping working.
- **Global rows may legitimately be identical across workspaces.** Subagents and
  commands with `scope: global` come from the operator's own `~/.claude`
  directory, which every workspace's provider sees
  (`ciao/web/agent_assets.py`: `list_subagents` / `list_command_assets`). Expect
  the same Global subagents on both workspaces; do **not** require the two
  workspaces' inventories to differ in count or names.

## Step 3 — a read-only consistency check against the scoped API

Compare each workspace-specific list to the scoped API **in the same browser
session** (same origin, same session cookie), and name the endpoints the app
actually calls (`web/src/components/SettingsView.vue`):

- Skills — `/api/admin/skills?workspace=<name>`
- Subagents — `/api/agent-assets?workspace=<name>` (`subagents`)
- Commands — `/api/commands?workspace=<name>`

Run the fetch inside the authenticated browser tab, where the session cookie
lives:

```js
const ws = '<workspace>';
for (const path of [
  `/api/admin/skills?workspace=${encodeURIComponent(ws)}`,
  `/api/agent-assets?workspace=${encodeURIComponent(ws)}`,
  `/api/commands?workspace=${encodeURIComponent(ws)}`,
]) {
  const res = await fetch(path, { credentials: 'same-origin' });
  console.log(path, res.status, await res.json());
}
```

Do not read `PWA_AUTH_TOKEN`, do not copy cookies to a shell, and do not read
the password. A bare `curl` from the shell is **not** evidence the endpoint
works: no session cookie means a `401`, and a `401` only proves the request was
rejected as unauthenticated — it says nothing about whether the route resolves a
workspace. A `500` is a failure; a `401` is neither a pass nor a failure.

Do not create, edit or delete anything in Settings.

## Checkpoints

- `05-settings-01-general.png` — `/settings` (General). Look for: its own
  sections present, rail listing this route's cards, backup card collapsed
  details, no clipped headings, no overlap.
- `05-settings-02-route.png` — one additional route (e.g. `/settings/providers` or
  `/settings/extensions`). Look for: only that route's cards, its own rail,
  load state resolved, no other route's sections bleeding in.
- `05-settings-03-assets-before.png` — the three asset lists on the first
  workspace. Look for: stock skills present, lists populated or a sensible
  empty state.
- `05-settings-04-assets-after.png` — the same lists after the workspace switch.
  Look for: each list refreshed after the switch, stock skills still present, Global rows
  allowed to be unchanged, no stale rows, no stray toast.

Redact credentials and account details from any screenshot.

## Verdict

Fill one: **pass** / **finding** / **blocked**.

Record:

- Which Settings routes loaded, which hung.
- Whether the "On this page" rail matched the route it was on.
- Before/after asset lists across a workspace switch, verifying each tab after
  visiting it (Global rows explicitly allowed to stay the same).
- Whether stock skills were still present in the scoped list.
- Any copy that describes a whole-install inventory when the page is scoped.

This is the last task. Leave the tab open for the operator to look at.
