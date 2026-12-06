# 04 — Projects and schedules

**Goal:** the two surfaces a returning user hits on day two. Both were reshaped
recently, and both fail quietly.

**Preconditions:** task 03 finished. Keep using the same tab. Screenshots go to
`$TMPDIR/ciao-release-walk/<version>/` as `04-projects-<step>.png`.

Two separate things are checked here, and they must not be conflated:

1. **An app project with a scaffolded vault note.** Created from the sidebar's
   `+`, it lives in the sidebar and its page is `/project/<id>`. Creating it
   **scaffolds the project's vault note** and binds the project to it, so the
   new project is vault-backed: its page offers a **Complete** action and a
   ••• actions menu with *Delete project* (`web/src/components/ProjectView.vue`
   renders *Complete* and the ••• menu for a project with a `vault_folder`;
   auto-created projects are excluded from both branches).
2. **Completing a vault-backed project.** The page's **Complete** action opens
   the closure dialog and posts to `/api/projects/{id}/complete`
   (`complete_project`): the project document gets a closure section, its
   folder moves from `projects/active/<slug>/` to `projects/completed/<slug>/`,
   `status:` is rewritten to `completed`, the project's chats are archived and
   the project leaves the sidebar. Step 2 runs this on a second, throwaway
   project, never on the Step 1 fixture.

## Step 1 — create an app project with a scaffolded vault note (smoke)

Open the app root in the tab. The sidebar's `+` is the project entry point.
Create a project called `Release smoke vX.Y.Z`, then land on `/project/<id>`.

Run this only in an already isolated smoke workspace/engine. If none is
available, report this creation checkpoint **BLOCKED**; do not create a live
engine or seed a smoke workspace into the operator's workspace. **Use a fixture
name whose slug is not already bound in this workspace** —
append a timestamp or an attempt suffix (e.g. `Release smoke vX.Y.Z #2`), or
run this step in a fresh smoke workspace. The name you pick leaves the fixture
in the sidebar, so a second walkthrough of the same version would otherwise
hit the same slug: `_scaffold_project_note` refuses to bind a slug another
project (or a project already moved under `projects/completed/<slug>`)
   already holds, and the new project then
stays registry-only, with no vault folder. **A newly created project that is
not vault-backed is only a finding if its slug was free** — a taken slug is
the one legitimate reason, so check the slug before calling it.

**Watch for on create:** the project page opens, the sidebar row appears, and
nothing is left in a half-created state if you navigate away and back. The
page also says where the project lives: the **Lives in** rail names its vault
folder (the slug of the project name, e.g. `release-smoke-v1-6-0` for
`v1.6.0`), because creating the project scaffolded its vault note under the
workspace's `projects/active/`.

**Leave this project exactly as created.** Do **not** press Complete and do
**not** press Delete: this fixture is only created and observed, never closed.
The scaffolded vault note is part of the fixture and stays in place with the
project — that write is the creation working, not leakage into the workspace,
and it is not cleaned up afterwards. The page must offer a **Complete** action
and its ••• actions menu must offer *Delete project*. Both are rendered for a
non-auto project with a vault folder. (The sidebar row's own menu is a different
one and offers *Rename* + *Delete*, so scope this check to the project page.)
Record the project id, its vault folder, and the fact that it is untouched.

## Step 2 — complete a throwaway vault-backed project

This must run against an **already isolated throwaway smoke workspace/engine**,
never the operator's real projects. If no isolated smoke workspace/engine is
available, **mark this completion checkpoint BLOCKED** and say so plainly — do
not claim it passed and do not create or close anything in the real workspace.

**Create.** In the isolated workspace, create a second project from the
sidebar's `+`, named `Release close vX.Y.Z <unique>` (a slug not already bound,
as in Step 1). Confirm on its page that the **Lives in** rail names its vault
folder under `projects/active/`: without a vault folder there is nothing to
complete, so stop and report a finding.

**Complete.** On **that project's page only**, press **Complete**. In the
closure dialog choose **Completed**, enter the note
`Release smoke fixture for vX.Y.Z — safe to leave; not a real project.`, and
submit **Complete project**. Do not touch the Step 1 fixture or any other
project.

**Verify retention.**

- The project is gone from the sidebar, and its page no longer loads as an
  active project.
- `projects/active/<slug>/` is gone from the vault, and
  `projects/completed/<slug>/` exists. Its project document carries the closure
  section with the note verbatim, and its `status:` reads `completed`.
- The sidebar's **Completed projects** dialog lists it (the list comes from
  `/api/projects/completed`).
- The note is still visible under `/memory/map` → **List**.
- The app project from Step 1 is **still in the sidebar**, untouched.

**Leave the completed project in place** for the operator to inspect. No
restore, no delete, no cleanup — none of it, and nothing at all in the real
workspace.

## Step 3 — the schedules page, both addresses

`/automations` is a **redirect** to `/schedules`, not a second page
(`web/src/router.ts`). A release that broke the redirect would show a blank
route with no error, so check the address bar, not just the content. Open
`/automations` in the tab, wait for it to load, and note the final URL.

**Must be true:** the final URL is `/schedules`, and the schedule list renders.

Then read the rows. The failure modes that matter here are all in the *state* of
a row, not in whether the page loaded:

- No row for a run whose chat was archived should still point at that chat.
  Archiving a run's chat now clears the entry's `skipped` flag to `ok` and
  publishes `schedules_changed` — before, a weekly entry pointed at an archived
  chat for a week.
- A run whose background subagents never settled is stamped **"unfinished"** on
  the row, not "skipped". If it says "skipped", the run has no question to
  answer, and the "last run needs you" link is pointing at an empty chat.
- "Needs a look" rows link to the **run chat**, not to the automations view.

Report any row whose label and link disagree.

Do not create, edit or delete a real schedule. Reading rows is the whole task.

## Step 4 — the Webhook triggers section

On `/schedules`, the Webhook triggers section must be present, below the
schedule list. Read it only: its rows and the empty state should render with no
error. Do not create a trigger. If one is created to test the section, delete it
in the same step.

## Checkpoints

- `04-projects-01-created.png` — the app project page with its sidebar row
  (Step 1). Look for: page populated, row present, the vault-backed **Complete**
  action and ••• *Delete project* menu offered, nothing clipped. Leave it
  untouched.
- `04-projects-02-completed.png` — after completing the **throwaway project**
  (Step 2), or the BLOCKED state if there is no isolated workspace. Look for:
  the project gone from the sidebar, no error card, no stray toast.
- `04-projects-03-retained.png` — the retained project document. Look for: the
  closure section and note under `projects/completed/<slug>/`,
  `status: completed`, and the project listed under **Completed projects**.
- `04-projects-04-schedules.png` — `/schedules` after the `/automations`
  redirect (Step 3). Look for: URL in the address bar, rows with state labels
  that match their links, no blank route.

## Verdict

Fill one: **pass** / **finding** / **blocked**.

Record the two halves separately:

- **App project (Step 1):** created from the sidebar, row present, vault-backed
  (its vault folder scaffolded and named in the **Lives in** rail), **Complete**
  and page's ••• *Delete project* menu offered, neither pressed, left untouched.
- **Vault-backed completion (Step 2):** isolated workspace used (name it),
  throwaway project name and slug, completed from its own page with the note,
  folder moved to `projects/completed/<slug>/` with the closure section and
  `status: completed`, listed under Completed projects, Step 1 fixture
  untouched. State **BLOCKED** here if no isolated workspace was available.
- `/automations` -> `/schedules` redirect landed correctly.
- Any schedule row with a wrong state or a link to nowhere.
