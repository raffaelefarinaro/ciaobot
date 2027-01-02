# PWA frontend

**Picking up server updates.** Vite fingerprints the built HTML with its
content-hashed asset references. The page and `/frontend-build.txt` carry the
same ID, independent of the app version. Keep the probe outside CacheStorage
and use `cache: 'no-store'`. The app checks on page show, foreground, network
recovery and events-socket connection. An announced restart also checks after
recovery; the Settings window requesting the restart keeps its explicit reload.
Quick Entry is excluded. A changed build waits for an idle Home or chat, then
rechecks the server before reloading the current URL. The tab remembers the
last attempted target to prevent a loop if it gets stale HTML. Never lazy-load
the safety check on demand: the server may already have removed that chunk.

**Settings → Server** (`/settings/advanced`) is shared by browsers and native
clients. Keep server readings separate from workspace health. Health alerts
are opt-in per server; notification permission stays per device. A health
notification opens the Server page without changing chat badges. Test both
narrow and wide layouts with delayed readings, missing metrics, server errors
and recovery. Test backup recovery against disposable workspaces only.

**Interface language** in Settings follows the browser’s ordered
language preferences by default. English, Italian, German, French, Spanish
and Turkish are supported. Selecting a language stores the override in this
browser across workspaces; Auto clears it. The interface choice leaves chat
content, voice preferences, time zones and API payloads alone.

Use `t('English source')` from `src/i18n` in a template, computed value or
event handler. Keep user text and identifiers separate. Put translations in
each language file under `src/i18n/catalogs/`. Each language loads on demand.
The English source is the fallback while translations load and for missing
entries. Use `formatLocale.value` for displayed numbers and dates; keep
machine-readable dates and protocol values independent of the UI locale.

Usage offers Today and Yesterday as local calendar days, plus the existing rolling
ranges; comparisons use the preceding calendar day or equally long period.
The eighth total, Tasks created, counts each task once by its creation date.
Tasks completed counts completions separately, including recurring ones.
Its activity heatmap remains a fixed 52-week window. Chats and messages include
recorded schedule, loop and webhook turns. Usage counts user-confirmed Queue
notes from committed receipts in the selected period. The count does not include
Care, skill edits, unresolved attempts, or pre-Queue history.

The sidebar’s **Search** dialog opens with Command+K on Apple or Ctrl+K elsewhere. The expanded input shows the configured shortcut on the right. The sidebar launcher and the shortcut select the filter for the page underneath: **Settings**, **Artifacts**, **Automations**, **Memory**, or **Chats** limited to the open project. Elsewhere, and from phone Home, search opens on **All** with recent chats, quick actions and recent artifacts, and the field reads **Search or run an action**. Select **Actions** or start with `>` in All or a preselected filter to see commands only and skip transcript search. After you pick another filter, `>` is literal text.

From two characters, **All** and **Chats** search saved titles and visible transcript text in the selected workspace. Search sends the query only in a bounded JSON body, shows literal plain-text excerpts (markdown flattened by `lib/searchText.ts`, query terms marked by splitting text, never as HTML), lists results as a combobox listbox (Up/Down select, Enter opens), shows the project and an *Archived* chip on archived rows, and opens archived results through the existing read-only chat flow. It follows each continuation cursor automatically, showing matches as they arrive and retrying from the failed request on demand. After a completed literal search with no matches, **Ask Ciaobot to look** creates a separate, editable unsent draft in the owning workspace. The draft asks the agent to use workspace-scoped chat list/read commands, try related words and cite candidates; it does not claim a semantic index or automatic exhaustive search. Creation failure keeps the query, and a navigation or workspace change during creation leaves the saved draft in its original workspace without navigating back. A populated Home composer or staged attachment also prevents automatic navigation, preserving that Home draft.
The dialog is loaded on first open and then kept mounted so its normal focus restoration still applies; Home does not fetch its code on startup.

The filters are **All**, **Chats**, **Artifacts**, **Automations**, **Settings**, **Memory** and **Actions**, in one row that scrolls sideways when it does not fit. No page has a search field of its own. Where the sidebar launcher is hidden on phones, `ListSearch.vue` opens the dialog on that page's filter. Switching filters keeps the query and discards stale responses. All also includes projects, workspaces and tasks. Artifact and automation matching runs locally on the selected workspace’s lists: Artifacts matches titles, project names and summaries; Automations matches titles, destinations and prompts. Opening an automation leaves it idle.

On a project page, Chats carries a removable **Project** filter. It matches the project's chat titles and statuses and every archived title in the browser, and keeps only that project's transcript matches. Removing it, or switching to another filter, searches the whole workspace.

**Settings** lists the sections before you type, then matches `lib/settingsSearch.ts`: sections, controls, aliases and translated labels, plus what the Mac app reports. Rows that come from the server (workspaces, routines, providers, skills, agents, connections, update and install state) use the same reads as their Settings pages. They load once per dialog opening, and only after you type on this filter, because some of them probe providers or check for a release. All shows at most three settings below the other results, from the built-in index only. A failed read keeps the other results and offers **Try again**. Choosing a result sets `searchTarget` (`lib/listSearch.ts`) for the page to consume once it is open. The index is a lazy chunk, so Home and chat do not load it.

**Memory** finds notes and topics in the workspace and its linked shared brains through `lib/memorySearch.ts`, from the two graph reads the Memory Map makes. It reads the vault only on this filter and after you type, so All leaves it out. The map's own **Search notes, tags…** field is a filter on the visible Topics, Graph and List, and stays there.

`SwipeRow` keeps list gestures and their keyboard/menu alternatives together. `offerUndo` uses the app toast clock, so a route change does not finalize a pending action. A single chat or artifact archive and an automation deletion hide the row immediately and defer the write for five seconds, or until explicit dismissal. Undo cancels that write. Every deferred write goes through the `commit` of `offerUndo`: `pagehide` sends the ones still waiting, and so does `visibilitychange` to hidden on phones and tablets, which can kill a hidden page without `pagehide`. Hiding a desktop tab keeps Undo. The empty `beforeunload` listener stays: without one, WebKit closes a tab without firing `pagehide`. These requests use `keepalive`, so `commit` must start its request before its first `await`. Read changes save immediately and show a toast only on failure. Pin and schedule toggles write immediately and offer a compensating change. Permanent artifact deletion and decisions about a linked task still have their own review steps.
An attended search creation never shares its result with a Home creation: a Home request waits and creates its own chat. If saving the local search draft fails, a retry in the same browser session checks the unfinished chat and its server history before reusing it; it refuses a changed or mounted chat, or a draft, staged attachments or messages added in the meantime. This is a fresh read, not an atomic cross-device lock.

Vue 3 + Vite + Pinia + TypeScript. Built output goes to `ciao/web/static/`, served by the same Starlette server as the API. See `../README.md` for the repo-wide layout and `../PWA_API.md` for backend routes.

`ChatLayout` starts the selected pane's import alongside the workspace catalog.
Keep Home-only dependencies in `HomeSurface.vue` so a direct chat skips them.
`chat-file-open.spec.ts` measures the compressed assets requested by each route.
The upgrade prompt loads its release checks only for a changed or unknown
installed version. The shared confirmation dialog loads the optional task
reason field only for requests that ask for it.
The collapsed update and expanded trace in `ChatPanel` share a 100 ms window
for growing Markdown. Replacements and completed steps appear immediately;
only settled text belongs in the transcript cache.

If the engine rejects a message, **Not sent** shows the reason. **Retry send**
preserves its text, file references, images and send ID, even after a tab reload.
If a connection drops before the engine answers, the PWA checks for that ID
when it loads chat history. A confirmed turn or queue entry clears the notice.
If delivery is still unknown, **Send unconfirmed** offers **Dismiss** only:
check the conversation before submitting the same work again.

Automation proposals use `/automations/drafts/<32 lowercase hex characters>`.
An ordinary click over chat opens the shared editor in a focus-trapped peek;
modified clicks and direct links open the route. Opening or discarding edits
does not schedule a run. Create is explicit; a consumed link offers the saved
automation instead. Foreign or unavailable proposals are not displayed in the
current workspace. Browser coverage exercises desktop and phone viewports.
Manual and interval proposals do not require a timezone; wall-clock proposals
require an explicit timezone before creation.

Settings → Shared brains defaults new links to **Selected projects** (1–100). Search by name and use the displayed IDs to distinguish duplicates or remove unavailable projects. Adding projects to a limited scope or granting **Entire workspace** requires confirmation. Scope determines which chats receive the reference. File permissions and the Memory Map are independent. Care reports aggregate counts only for project-scoped brains. Private guidance stays in the registry; each field accepts up to 1,000 characters. Push consent requires Git sync approval and the exact verified destination. Writing and publishing require a user request.

**Open setup draft** rechecks the registration and opens an editable, unsent draft in a new eligible project chat. The project selector defaults to General when available and otherwise to the first eligible project. The draft names the brain, asks for an inspection and a setup proposal or guidance on the existing structure, and waits for approval. It contains no path or routing settings. Disabled and unavailable links have no setup action.

Memory Map opens in **Topics**. The client groups each brain independently
using weighted Louvain on note links, downweighting journals and generic hubs.
The overview shows up to ten groups per brain. Titles come from representative
notes; no model call or vault write is involved. Brain selection and journal
visibility apply to Topics. Use **Connections only** to inspect citations
between selected sources. **Graph** uses one canvas for the local vault and each shared brain with
notes. Each source has its own named force layout. Citations are drawn between
the notes they actually connect when both endpoints are visible. Settings
registrations appear as source status in List; they do not draw lines.
The keyboard-accessible List shows the same filtered notes and names both
sources for each displayed relationship. Shared notes expose only read-only
metadata. Disabled, unavailable and partial scans are identified in List.
The local graph is read while Memory is open: on opening it, and on a
workspace switch made there. Elsewhere only a query on Search's **Memory**
filter reads it; the sidebar's Map count stays hidden until a read lands.
Shared scans run only on Map, are scoped to the active workspace, and leave
the local vault usable while they load or fail. Registration changes discard
older scans. The toolbar counts notes shown after filters; links (including
citations) and unlinked notes describe the loaded map before filters. Notes
with a citation are linked, including when their counterpart is hidden by a
filter. **Due for review** counts eligible local notes in active categories
before the daily limit. **With flagged facts** counts notes with at least one
overdue or unverified list item, independently of Care's cooldown. Filters hide notes
without moving clusters or refitting the camera. Opening a local file in the
Memory Map returns from List to Graph and focuses its node.

Memory · Captured activity (`/memory/activity`, `CapturedActivity.vue`) lists
waiting excerpts with their replies, then review history (`ManagedMemoryQueue.vue`). **Draft in chat** opens an unsent draft in
General in the evidence's workspace, using its existing provider. The engine
attaches the evidence when you send; the editable composer contains only the
request. Review the
reply and use **Draft proposal** to stage a statement linked to its evidence
ID. Discard evidence removes the
unstaged Queue copy. Proposals are grouped by source and retain their review
outcome. Approving records a review decision. On the device running Ciaobot,
a separate confirmation creates one new note from the approved text. Changes and Usage show committed
user-confirmed notes. Automatic model drafting is unavailable; the legacy
direct-writing pass has been retired.

In **Queue**, question rows take a suggested choice, a written answer, or
both. The answer is revision-checked and stays visible in Queue; submission
does not start a model turn or approve a change. **Discuss answer in chat**
opens a new chat and sends a reference to the recorded question.
Individual findings can include optional context in the first message.
Proposal approvals and new discussions send once after navigation succeeds;
reopening a linked discussion never resends. Only a concrete supported
finding offers approval.

For linked-note findings from Workspace Care, **Read linked evidence** opens
a read-only excerpt in Queue. It requires the sampled revision to be available.
The Queue stores a temporary reference rather than a copy of the note. Linked
findings have no chat draft or note creation action.

The file viewer is Vue-first. Text, Markdown, CSV, PDF/PPTX (via a binary preview), and HTML artifacts all render through native Vue components (`HtmlArtifactViewer.vue`, `CsvViewer.vue`, plus text/iframe previews). Diagrams live inside HTML artifacts as inline SVG; `.excalidraw` is no longer a viewer type. History and Diff operate on the raw file snapshots.

Chat-originated file opens resolve a canonical absolute path through
`/api/chats/{chat_id}/file-path` before rendering or pinning. Relative paths are
anchored to that chat's agent root, never the sidebar's selected workspace.
Pins report success explicitly; failed pins keep the modal open, and an older
pin request cannot close a newer file preview.
On a narrow screen, closing a pinned file preview only dismisses the viewer;
the chat's pinned row can reopen it, and its separate unpin control removes it.

Completed final assistant bubbles also link an untouched mention (a filename or relative path the reply names that no tool touched) only after `POST /api/chats/{chat_id}/file-paths/resolve` confirms it (`composables/useFileMentions.ts`). The lookup is browser-only and bounded per generation: 100 examined message revisions, 262,144 content characters, 200 candidates and 20 requests, in batches of 50 items or 32 KiB. It covers only the history already loaded, and it never searches by basename. A missing, ambiguous, failed or over-budget mention stays plain, with no toast. Discovery pauses while streaming. A context change clears the confirmed links at once; a finished turn, a reopened chat or `invalidate()` starts a new generation and keeps the links until its answer arrives. Vault-relative spellings link, and full paths link wherever the file is, except in hidden folders and the runtime folder; an install-relative spelling stays plain. Explicit Markdown links, tool-touched paths and the viewer policy are unchanged.

Final assistant replies also link standalone 32-character lowercase hex artifact IDs from this chat’s Files list. A single distinct ID in prose or inline code supplies the targets for `index.html` and `data.json` in that reply. Existing links and tool-touched paths retain priority. No artifact ID is sent to the filename resolver.

Saved `/schedules/<id>` links opened from a conversation show the ordinary
automation detail and editor in an overlay, without changing the chat route,
composer or scroll. Back and Close ask before discarding a dirty card; Escape
first dismisses the active picker or card. A conflict keeps the draft and
requires a fresh edit against the updated row. A direct visit or modified
click opens the regular Automations route. Viewing a link does not run or write
the automation. One-off timing can be edited in the same When card.

For failed automations, **Needs attention** offers **Run again** with a
duplicate-work warning. **Open run chat** links to an available conversation;
otherwise **View routine** opens the schedule. A project run creates a new
chat; a fixed target reuses its chat. Pending retries block a new run.
Bulk starts include only missed slots that did not run.

In the failed chat, **Retry** resumes a session or resends an unsent request.
If no session survived and the request may have run, warn inline that Retry
can repeat work. A direct Retry needs only one tap. Keep the stable failure ID
and server eligibility checks. After a handover that follows a failure, the
**Handed over** card offers **Continue**, which still asks before replaying
a request that may already have run. A successful replay clears the failed slot;
an unrelated reply does not count as recovery.

On Home, eligible failed chats in **Needs you** replace the read toggle
with **Retry**. Recheck the failure ID and recovery mode before submitting.
If the mode changed, show the new action and wait for another gesture.

For provider authentication errors, **Sign in via terminal** opens a fresh
shell and prefills the engine's login command. Only a known integration ID
can be appended for OpenCode. The user reviews the command and presses Enter.

The chat panel and pinned-file panel load when their views need them; a direct
chat link starts the chat download alongside bootstrap data. The
Home model picker shares `ComposerModelPicker.vue` with the chat composer and loads `ModelSelector` on first open, rather than with the Home composer.
Escape, an outside press or moving focus cancels a pending open, so a late
download cannot steal focus. The file viewer loads on first open and stays
mounted afterward so dialog focus
restoration and edit state keep their normal lifecycle. The item peek host
(`ItemPeekHost.vue`, which mounts `TaskWorkspaceSurface.vue` in its overlay
mode, or `SchedulePanel.vue` for a saved automation) loads the same way, on the first item link opened over a chat; Back
closes it through `useOverlayBackEntry`. Home does
not fetch
these optional modules. The chat rise starts when the real main chat panel
has mounted and the route has reached that chat, not when the chat is selected,
so a slow chunk leaves the skeleton unmarked and the panel rises when it arrives.
A navigation elsewhere, or one the router refuses, cancels the pending rise. The engine status request is bounded and shared between
startup progress and outage monitoring; a ready response within the brief
startup display delay avoids showing the curtain on a warm load.

During a live chat turn, Activity stays compact by default: one `Working` row
shows the latest safe activity description and elapsed time. Activate the row
with click, Enter, or Space to inspect the complete scrolling timeline; the
trace folds at turn completion if the reader is at the bottom of both the
chat and the trace. Otherwise it stays open until the reader returns to the
bottom. New activity slides within the preview, except when reduced motion
is requested. Claude Workflow appears as a single tool line without its
script; each reported child has its own subagent card.

Failure recovery sends a server-guarded “continue”, not the request or its
attachments. Controls wait for matching fresh chat metadata and indexed history;
an unavailable or stale snapshot disables continuation actions but still allows
the observed schedule to be stopped. A conflicting saved retry is
shown separately and is never automatically stopped or replaced. An uncertain
outcome is retained across reloads, requires a disk-backed check of each exact
server-issued receipt ID and explicit reconciliation, and is never automatically
resubmitted. The receipt is saved locally before dispatch; a status check cancels
an issued but unsubmitted request before its marker can be cleared.
Creating a literal schedule from the sidebar requires the server to atomically
verify an empty slot; a conflict refreshes the displayed schedule. Running or
stopping a literal schedule requires confirmation and its observed server
identity; a conflict refreshes the schedule without acting again. If no identity
is available, these controls are disabled and it can still run on schedule.
Recovery rejects model and thinking changes until the server can atomically
guard them against a newer failure, and rejects provider handovers.

Automatic quota retries show the persisted next-attempt date and time in local
time. Confirmed Claude reset times are used when valid; recognized quota errors
without a trustworthy reset keep the hourly schedule.

Production hashed JavaScript and CSS under `/assets` use negotiated gzip above
500 bytes. Other static files, API responses, and chat streams keep their
existing response path. Conditional and ranged asset requests retain their
identity representation.

The Mac app uses Command+Shift+[ and ] for the chat rail and Command+1–9 for workspaces. In browsers these remain Option/Alt+Left and Right and unmodified 1–9 outside text fields. The rail consumes matching chords at its ends, and the focused title still supports bare arrows. Saved Option shortcuts work in editable fields, including keys reported as dead keys; the [typing rule](#keyboard-shortcuts-and-sending) limits the defaults on Apple; IME composition, AltGr and controls that claim their keys retain precedence. Explicit custom and disabled bindings are shared across clients and preserved.

An incomplete proposal read (unreadable folder, skipped files or a truncated
listing) cannot establish that the queue is empty or that a linked suggestion is
gone. The Skills panel says the result is unconfirmed and retains the deep link.
A genuinely absent proposals folder is an empty source, not an unreadable one.
Memory → Queue combines questions, Unsure findings and actionable proposals.
Rows expand inline. Only the expanded source handles global review shortcuts.
Memory → Captured activity keeps the source records and full review history. The existing APIs remain available; the
workspace-scoped `/api/memory/proposals` lists all four supported proposal
types using the same bounded read. Legacy Unsure and Skills addresses redirect
to Queue with their query and fragment intact, and old managed links open
Captured activity. Incomplete reads qualify totals as partial.
Queue rejection and undo use `/api/memory/proposal-decision`: the engine confines
the path to the named workspace and checks the exact file identity and bytes.
Undo uses the status and process-local receipt returned by that rejection; a
restart expires the receipt. The lock coordinates engine decisions, not arbitrary
external editors, so the final check-to-rename window is not an atomic CAS.

## Dev workflow

`useReleaseNotes` observes the authenticated shell’s package check. It records
the highest installed stable version per browser, silently on first use unless
the existing update toast previously advertised that exact release. Only an
upgrade checks the onboarding receipt before offering version-specific demos.
If a dialog owns focus, the next package check can try again.

In an active chat, the Repository section uses **uncommitted changes** as the diff button for a dirty checkout and **View changes** for a worktree whose status is unknown. The button opens `RepoChangesDialog`, a window in the file viewer's frame, which reads `/api/chats/{chat_id}/worktree-changes` on every open; **Refresh** is explicit and closing returns to Chat details. It shows staged and unstaged patches as a line-by-line diff (file rows with +/− counts, hunk headers, signed added and removed lines), untracked filenames, a clean state, unavailable and retry states, and a truncation notice. A response is discarded when its chat changes or the window closes. The view is read-only and uses Vue text interpolation for paths and patches.

The Origin section names chats started from Unsure even after archive.
For a live discussion, opening Chat details reads the workspace's Unsure
list. **Open finding** carries the workspace and chat. Queue offers to switch
if another workspace is selected, then re-reads the list and selects only
the row still bound to that chat.

The embedded LoginView keeps terminal guidance and the six-item product tour for the CLI bootstrap. In the Ciaobot for Mac window (`isDesktopClient()`), the app owns the engine, so setup omits the terminal note and the tour, says only that Ciaobot is starting in the app, and manages its operational directory at `~/Ciaobot`. The form asks for the vault folder, workspace name and password. It has no provider choice, port or Python path: Finish sends none of them, the engine keeps the port it serves on, and the runtime and model belong to the guided onboarding that opens after setup. After Finish the page polls the public same-origin `/api/setup-status` until bootstrap ends, then shows the login form; tell the person to log in with the password they set and, outside the Mac app, how to check the log or start from a terminal. The port is changed only through `PWA_PORT` in the workspace `.env` (or `ciao setup --port`); Settings has no port control.

```bash
cd web
npm install          # first-time only
npm run dev          # local Vite dev server (proxies API to localhost)
npm run build        # type-check + production build into ../ciao/web/static/
npm run build:harness  # the browser suite's terminal harness, into its own tree
npm test             # vitest
npm run test:e2e     # Playwright browser suite (see Testing below)
```

Type-checking runs via `vue-tsc --noEmit` as part of `npm run build`. It needs about 2 GB of heap, more than Node allows by default on a machine with 8 GB of memory or less (the GitHub macOS runner has 7 GB), so the script raises the limit. PR-blocking minimum: `npm run build` passes.

The component workshop runs without an engine: `npm run storybook` serves it at
`http://127.0.0.1:6006`, and `npm run build-storybook` writes the ignored
`web/dist/storybook` output. It imports production components and CSS directly
and does not load the app bootstrap or public assets. `npm test` remains the
separate application suite.

**Coverage rules.**

- **Covered** means a rendered-state story exists, not that interaction is verified.
  A story does not imply connected-caller, loading-fidelity, keyboard, reduced-motion,
  responsive or migration coverage.
- Stories preserve current production behaviour, even where it differs from the
  desired contract. Record the difference in the story; do not fix it there.

For loading stories and parity tests, follow [Loading placeholders](#loading-placeholders).

The **Settings / Pages** stories mount production Settings routes, including
the separate General, Chats & models and Shared brains pages.
**Tasks and automations / Automations** includes the production Schedule detail
with a result and the narrow, never-run state. Both use synthetic route data.

**Connected fixtures.** A story that renders an owner which transports data declares
what it may reach; nothing else is reachable.

- `src/stories/fixtureBoundary.ts`: `installFixtureBoundary({ routes: [{ method,
  path, respond }], sockets: [{ path, script }] })`. Only exact declared reads and
  writes are answered in memory (path is pathname + search + hash; a body on GET or
  HEAD is a violation). Every other fetch, new XMLHttpRequest, WebSocket,
  EventSource or beacon is rejected with no native fallback; existing XHR open/send
  and WebSocket send stay fenced.
- A route whose `respond()` never resolves holds the request until teardown.
  Teardown unmounts the isolated app, disposes its Pinia, settles held requests and
  restores transport descriptors. The boundary mounts once: concurrent or
  inline-docs mounts are refused, and connected owners stay excluded from autodocs.
- It is a trusted-component harness, not a security sandbox. DOM resource loads,
  workers and native references saved outside the fixture are not fenced.
- `src/stories/mountConnected.ts`: `mountConnected(host, { component, routes,
  routerRoutes, seed })` mounts the owner into a separate Vue app with a fresh memory
  router and fresh Pinia. It seeds store state only, never app orchestration, and
  starts no engine, provider or bootstrap.
- Declared app sockets never open natively. The story gets an in-memory fake (send,
  close, readyState, the ready-state constants, `instanceof WebSocket`) whose far end
  is its `script` (`serverOpen`, `serverMessage`, `serverError`, `serverClose`).
  Deliveries flush on the next microtask, after the component assigned its handlers;
  a faulty script fails construction. Declared sockets must be same-origin at an
  exact path; anything else, including the engine's `/ws/events`, is refused.
- The preview decorator installs the boundary for every story and docs page from
  `parameters.fixture`, a typed `{ routes, sockets }` config (empty when absent).
  There is no skip flag. A connected story declares its routes there, e.g.
  `parameters: { fixture: { routes: statsRoutes('default') } }`. `mountConnected`
  mounts into the boundary the preview built and throws when none is active.
- Duplicate routes or socket paths, a malformed config and a non-array routes list
  are `TypeError`s. Docs mode shares one empty boundary across stories, so a docs
  story that declares routes or sockets is refused.
- Violations are asserted at teardown: the preview's global `afterEach` fails the
  story when the boundary recorded any violation, even if the component swallowed
  the error (`fetch(...).catch(() => {})`, a try/catch around XHR, WebSocket or
  beacon). Play functions assert the violation ledger stays empty.
- Owners with singleton request state (for example `askConfirm`, `askPrompt`) cancel
  outstanding requests on teardown and are excluded from inline Docs.
- Not fenced: `localStorage`, `sessionStorage`, IndexedDB and service workers. A
  story that touches them is not isolated by this boundary.
- The only native sends allowed are: Vite's HMR ping on its established same-origin
  `vite-hmr` socket; render lifecycle and heartbeat events plus preview keyboard
  reports (`previewKeydown`) on `/storybook-server-channel` with its exact preview
  page and token; and, only under `npm run test-storybook`, the vitest browser
  runner's control socket (`/__vitest_browser_api__`) for birpc requests, events
  (no `i`) and optional calls (`o:true`) whose method is on the runner's page-side
  allow-list, plus responses. Custom, invoke and save events are not allowed.
  Module and asset loading is infrastructure, not an API fixture.
- Use synthetic fixture names (`storybook-alpha`, `storybook-beta`). No real paths,
  tokens or user text.

**Checks.**

- `npm run build-storybook` writes the static workshop; a story that fails to build fails the command.
- `npm run test-storybook` runs the browser interaction runner (@storybook/addon-vitest,
  vitest browser mode with the Playwright provider): every story renders in headless
  Chromium and its `play` functions execute there. Chromium must be installed locally
  (`npx playwright install chromium webkit`).
- Node tests check data and filters, not Vue interactions or manager links.

**Visual check.** Filtering, keyboard access, narrow and zoom layouts and story links
are checked by hand in both the development (`npm run storybook`) and built workshop,
in a browser. Record screenshots and network evidence with the change. Use 390px and
1280px, dark and light (once the appearance toolbar exists), and 200% zoom for one
story; check keyboard focus and 44px touch targets. A 390px container is not a
narrow viewport: still verify an actual narrow viewport and browser zoom.

After changes that touch running static assets (anything that lands in `ciao/web/static/`), redeploy via the PWA's Settings → Deploy. **Do not restart the ciao service yourself**: you'd sever the PWA session the agent is talking through.

## Layout

Home and Usage share `stores/openUsage.ts`. Read preferences for the active
workspace before fetching any subscription limits. A hidden Home section
must not trigger the limits helper. In browser QA, switch workspaces during
a delayed read, test both Home switches independently, and verify Usage still
shows selected accounts for every history range. Use the fixture server;
never rely on a developer's Mac accounts for UI tests.

Project opens on Overview. The project’s chats, automations and details stay
inside the project pane. The sidebar’s Automations destination covers the
workspace and stays inactive when browsing a project’s schedules.

Settings uses a grouped list and a single detail pane. Keep the
destination labels in `lib/settingsNav.ts` and the controls that **Search**
finds in `lib/settingsSearch.ts`. Results show the parent path, expand
disclosures and briefly highlight the focused control. Navigation and user focus changes cancel pending focus. Deep links from
older chats still reach the corresponding control, including
`/settings/workspace#new-workspace` and `/settings/extensions#mcp`.
Settings navigation ships with the sidebar so it remains usable if the
separate Settings view fails to download. That view offers a browser reload
after warning that unsaved changes will be lost.

`/settings/workspace?brainReview=<id>#settings-shared-brains` opens the signed-in shared-brain review in the active workspace. The opaque id selects an in-memory proposal. Only the confirmation button submits the separate browser confirmation value. The read-only preview and the ordinary picker are mutually exclusive.

The expanded sidebar places primary navigation above one contextual scroller, with workspace selection in a fixed footer. Desktop Settings keeps Home and history controls above its index. The workspace menu is bounded by the visible viewport; an exceptionally short sidebar lets the header scroll to preserve access to the footer.

Onboarding's Access stage chooses the runtime approval mode and states, with the agent CLI's permission-docs link, that bypass is full user access (`lib/permissionDocs.ts`). It writes only explicit changes through workspace settings; an unset permission mode remains unknown/engine default and is never presented as a known guarantee.

```
web/
  index.html              entry HTML, viewport meta, PWA manifest link
  src/
    main.ts               Vue bootstrap + iOS viewport / keyboard / zoom plumbing
    App.vue               root component; loads the global stylesheet
    styles/app.css        global CSS tokens (--bg, --fg, --accent; `data-body-font` on `<html>`, set by the colour theme, swaps --font), caret, shared focus utilities
    router.ts             routes: /login, /, /chat/:id, /project/:id, /schedules, /tasks,
                           /memory, /stats, /settings, /settings/:tab, /quick
    components/           one Vue SFC per feature pane (including HomeIntake, HomeReviewSummary, UsageView (the /stats Usage page; data from lib/usageStats.ts),
                           CommandPaletteModal, FileViewerModal, NotificationBell (the inbox bell and its popover or phone sheet), NotificationInboxList (the inbox body), HomeNoticeWindow, HousekeepingStrip (Home's single "Needs you" list above the composer: workspace-health errors and operator notices, one title, one line and one primary button per row) with NeedsYouRow (the row and its ⋯ menu), and WebhookTriggers)
    components/TaskSidebarList.vue  the expanded Tasks sidebar loads the board's
                           lanes on demand. The page owns the read; the list shares
                           its store. Home and chat get badges from taskSignals
                           and the shared task list reader in lib/taskRows.ts.
    components/TaskBoardView.vue  the `/tasks` route entry point: a thin wrapper that
                           renders `TaskWorkspaceSurface.vue` and forwards its
                           `open-sidebar` request and the open task's pull-to-close, and
                           exposes its previous / next task, close and New task to
                           ChatLayout. The surface owns the board, the full task editor,
                           resolution and delegation state. On `/tasks/<id>` the open task
                           is a page (the board kept mounted behind it, a TitleRail over
                           the board's tasks within its filter); a switch writes the open
                           task first under the overlay's strict close rule. Its
                           `mode="overlay"` + `taskId` form is the same editor over another
                           screen, with no board chrome and no address change, an awaited
                           `requestClose()`, and a `detail-close` that distinguishes the
                           editor's internal close before the delegation preview from final
                           closure. Confirming the preview lands on the delegated chat
                           (`landOnChat`): the sheet and the task page or overlay close
                           first, `/tasks/<id>` goes back to `/tasks` before the chat is
                           pushed, and focus follows the arrived pane's own policy (the composer on a wide pane; on a phone, where focus would raise the keyboard, the composer group). `ItemPeekHost.vue` mounts it in that mode for a task link
                           opened over a chat or a note, and Back closes it through
                           `useOverlayBackEntry`; the `/tasks` route keeps its own
                           editor and address.
    components/*.css      stylesheets two panes share, each pulled in with
                           `<style scoped src>` (overviewSections.css, chatTrace.css,
                           titleShimmer.css)
    components/settings/  panels split out of SettingsView.vue (the host's start-at-sign-in row is
                           SettingsEngineLogin.vue; SettingsWorkspaceOverview.vue opens the Workspace page;
                           SettingsWorkspaceModels.vue is its Chats and models card;
                           SettingsClaudeTrim.vue holds workspace-scoped context trimming under Providers → Claude Code → Advanced (catalog from the engine, pure helpers in lib/claudeTrim.ts; edits the shared workspace draft with its own Save changes / Discard controls);
                           SettingsAllWorkspaces.vue is the Workspace page's last card: boxed
                           rows, the short New workspace form and Archived; rows reorder by
                           drag, Alt/Option+Up/Down on the handle, or Move up / Move down in
                           the row menu, through `store.reorderWorkspaces`, with the polite
                           announcement text from `lib/workspaceOrder.ts` (these rows keep their own native drag handle and do not use `useDragSort`); WorkspaceColorPicker.vue is the accent
                           swatch group both use: five base presets plus a dashed "+" disclosure for
                           blue, teal, lime and fuchsia), plus the
                           scoped CSS they share with it
    components/TitleRail.vue  the swipeable title rail of an open chat's, automation's or project's header (ChatPanel's `plainHeader` prop turns it off);
                           railMotion.css is the lean/arrival motion of the body under it
    components/SidebarRow.vue  the sidebar's one list row: chat rows, automation rows and the Settings and
                           Memory section rows; its `placeholder` mode is the row's loading shape, which
                           SidebarListSkeleton.vue lays out in groups for the sidebar's first loads
    components/ItemTitleRow.vue  an open item's header title row (close, then the rail or the title), shared by
                           ChatPanel, SchedulePanel, ProjectView and TaskWorkspaceSurface; ItemHeaderMenu.vue is the
                           shared ⋯ menu and headerFold.css the fold-wide / fold-phone classes that fold header
                           actions into it on a phone, with no media-query listener
    components/ListRow.vue  the page lists' one hairline row: Home's chats and the Automations pages;
                           lib/listRoaming.ts is the arrow-key roaming they (and the sidebar's Automations rows) share
    components/DockedWindow.vue  a page rail's docked window (Memory, Settings and Automations):
                           the Chat details window's surface, border, radius, shadow and 44px title bar
                           over hairline `docked-row` links and `docked-fact` definition rows
    components/Automation*.vue  the Automations pages: AutomationSchedulesPage (system routines, your
                           routines, the Needs a rerun notice, Recent runs), AutomationLoopsPage, AutomationListRow
                           (one automation as a ListRow), AutomationsSwitcher (the phone / collapsed-sidebar
                           three-segment switcher); SchedulePanel.vue hosts them and the Webhooks page
    components/WorkspaceTile.vue  the tinted 1-9 / initial tile for a workspace on the settings pages
    components/MemoryCareRail.vue  Memory · Workspace care's *Daily care* docked window (DockedWindow): last run
                           (state word and glyph, stamp and relative time), next run (the care schedule's own
                           `next_run` from `tasks.schedules`, *Not scheduled* when paused or absent), weekly
                           checks date, and the two actions *Run care again* (`care.runAgain`, disabled
                           while a run is in progress) and *Open Care-Report.md*
    stores/               Pinia stores (auth, projects, tasks, taskBoard, webhooks, fileViewer, itemPeek, notificationInbox), and store
                           modules (chatAnnotations) — see the ownership boundary below
                            `onboarding` owns lifecycle progress reads and revision-checked writes; onboarding
                            stages report their state to the presentation shell and never mutate progress directly.
                           `taskBoard` holds the server's card order (`order`, one id sequence per status); the store
                           never sorts or edits it locally, and its reorder and placement writes are serialised and
                           roll back on failure. `projects` owns `reorderProjects` and `projectOrderEpoch`, which
                           bumps when the project order changes outside the store's own reorder so an open sidebar
                           drag can cancel.
    composables/          reactive logic shared between components, and behaviour lifted
                          out of oversized panes (useHoverPinPopover, useChatComposer, useTitleRail (the generic rail model: items in sidebar order, an order frozen across rail switches, the arrival side),
                          useChatRail, useScheduleRail and useProjectRail (the chat, automation and project rails over it), usePullToClose (pull a title down to close),
                          useModalFocus, useOverlayBackEntry (one history entry per open
                          overlay; Back closes it), useWorkspaceAdmin, useProviderChoices,
                          useHomeNoticeWindows, useDragSort: the pointer drag-sort engine
                          for the task lanes and the sidebar's project list; there is no drag handle, so
                          `surfaceHandlers` lets a row's own non-interactive content drag on a fine pointer (a
                          `data-drag-primary` name control keeps its click below the threshold), while the row menu's
                          Move up / Move down call `move()` and the card's Move… dialog calls `place()` for the
                          keyboard and touch path (all four columns as destinations, a cross-lane
                          placement is one write, and a closed dialog or changed workspace cancels one); `settling` hands the
                          preview slot to the real row until the acknowledged order renders, so a drop does not
                          replay its neighbours in either lane; it persists nothing and calls `onCommit`;
                          useMenuFocusReturn keeps a menu action's trigger focus without stealing it back after
                          the user has focused or pressed elsewhere)
    lib/                  pure helpers (api, time, safeMarkdown, contrast, chatActions, permissionModes, notificationInbox, sourceHealth,
                          etc.) — no Vue imports; `taskOrder.ts` (the server order, lane derivation,
                          placement anchors and the preview mirror of the server's insertion) and `dragSort.ts`
                          (drop-slot geometry, settled order, auto-scroll step, announcement wording);
                          `titleRail.ts` (rail items, order, neighbours, settle index, labels, lean style), `scheduleList.ts` (the Automations pages' groups and order, Next up, the last-run state, relative times, titles and badges), `automationsNav.ts` (the three Automations pages and their addresses)
```

## Mobile app integration

The iOS and Android apps declare `ciaobotNative.platform` before bootstrap.
`isNativeMobileClient()` enables selection haptics, hides Home’s browser setup
card and lets Home open `switchServer()`. Android publishes server status on
every page, but only Home renders the switcher. Legacy iOS clients also
use server metadata for their compact tile. `NativeServerChip` reads the saved
name from `serverLabel()` when `__ciaobotServer` is absent and refreshes on
`ciaobot-native-server`. `ChatLayout` advertises `data-native-home-switcher`
so Android can hide its fallback control. Keep `data-ios-home-switcher` for
existing iOS clients and `isIosClient()` for iOS-specific features.

## iOS PWA gotchas

In the iOS app, the password form calls `ciaobotNative.biometricLogin()` once when mounted. Native sets the session cookie before returning `authenticated`; the PWA then follows the same checked destination as password login. Cancellation returns the retry label (Face ID or Touch ID); an empty reply leaves just the usual sign-in choices. Explicit logout lands on `/login?signedOut=1`, where `biometricLogin(true)` requests the label without prompting until tapped. After a successful password POST, the auth store waits for `offerBiometrics(password)` before navigating. Enrollment failure leaves the successful login intact. Neither bridge method is required by browsers or older app clients.

Installed-app integration: the manifest uses the indigo shell colors, has
shortcuts for New chat, Memory and Automations, and advertises an optional
POST share target on browsers that support it. The service worker intercepts
`/share-target` and stages shared text, links and files (20 MB total) in
IndexedDB; it never posts them to the engine. Home asks the user to add them to
the draft or discard them. A share older than 24 hours is not opened, and
logout clears pending shares. The file viewer offers native Share where the
browser supports sharing that file type, alongside the existing Download.
Safari/iOS may not expose the installed app as a share target; ordinary file
attachment remains available there. PWA features need HTTPS or localhost.

Inside the iPhone and iPad app, Settings → **Notifications** reads the native authorization state and device preference through `ciaobotNative.notifications`. Only enabling can prompt. The card refreshes when the app returns from iOS Settings. Older apps keep their manual Settings instructions; neither version subscribes to Web Push.

Permanent install guidance lives in Settings → Devices & access → **Use Ciaobot as an app**
(`components/settings/SettingsAppInstall.vue`), not in the Home setup reminder:
that reminder can be closed for good, and its X is the only dismissal control
it has. The card keeps the general facts — installing is optional, the browser
already works, the host engine has to stay running, only a secure origin can
install or get push — and puts the per-platform routes (Ciaobot for Mac, Chrome
on Windows, Edge on Windows, the Ciaobot iPhone app, Chrome on Android) behind
one disclosure, each row linking the vendor's own guide or the download. On an
iPhone or iPad the card is *Get the iPhone app* with the App Store link, and on a
Mac browser it is *Get Ciaobot for Mac* with the releases link (`lib/nativeApps.ts`
holds both URLs and `nativeAppForDevice()`); the Home setup card and the
notifications card follow the same rule. It reports the reader's
current platform as a highlight, never a filter: all five rows are always on the
page, and it only claims what this window can see (`isStandalone`), because a
browser tab cannot know whether the app is installed on the device. Inside Ciaobot for Mac, which sets `window.__CIAOBOT_DESKTOP__` (`isDesktopClient()` in `lib/pwaPlatform.ts`), the install card is not shown, the Home setup reminder is not shown, and the notifications card controls native Chat Notifications through the `ciaobotAppSettings` bridge (`lib/macAppSettings.ts`, the only reader of that handler): a switch drives the same row, or a button opens System Settings when macOS blocks it, and the card re-reads on the app's `ciaobot-app-settings-changed` event. A Mac app without the bridge keeps the static "Handled by the Mac app" text. The Updates card leads with a **Ciaobot for Mac** row (`components/settings/SettingsMacUpdates.vue`): the app's status, a switch for Install Updates Automatically and a Check for Updates… button. When updates are unavailable the native reason is shown as text and both controls are disabled. A Mac app without the Updates block shows no such row and keeps the engine's own text.

**Quick entry (`/quick`).** Ciaobot for Mac's New Chat panel hosts `/quick`, a top-level route with no `requiresAuth` whose component is `components/QuickEntryView.vue`, not `ChatLayout.vue`: no sidebar, header, global shortcuts or chat sockets, and no login form. Nothing in the app links to it. The page probes `/api/auth/check` with a raw `fetch` (4 s), runs the store's composer-only `bootstrapQuickEntry()` (saved active workspace, `/api/workspaces`, `/api/projects`; 10 s), and then renders `HomeIntake` with `variant="quick"`. The page leads with a small header holding the shared `Wordmark` (`size="sm"`, theme-matched artwork, `alt="Ciaobot"` as its one accessible name, no focus stop) in every state, so the floating panel reads as Ciaobot; `HomeIntake` itself has no header, so Home's composer is unchanged. The quick variant is Home's composer alone: Send needs text (the engine refuses an empty first prompt), so staged files without text show *Add a message to send the attachments.*; Attach, drop and paste stage files as on Home; the chat is created with `deferOpen`, each staged item is uploaded on its own without staging (`uploadImagesUnstaged`, `uploadChatAttachments`, `importDesktopDrop`), and the first message is delivered over HTTP with `submitPrompt` (`POST /api/chats/{id}/prompt`), so `created` is reported only once the engine accepted it and the route never changes. A refused send shows one inline `role="alert"` line and keeps the text and attachments; the created chat and the items already uploaded into it are kept for a retry, which starts one fresh chat if that chat was deleted or archived. An abandoned retry chat (project or model changed, the failure dismissed with Escape, the composer cleared) is deleted with `DELETE /api/chats/{id}?only_if_empty=1`. In the Mac app the page shares `localStorage` with a live main window, so it is read-only there: it never calls `fetchAll` or a persisting store writer, writes no `ciao-*` key and posts no `sync-unread` map to the service worker. `lib/quickPanelBridge.ts` is the only reader of the `ciaobotQuickPanel` script message handler. Its one-way messages are `hello` (with the page state `checking`, `ready`, `unreachable`, `loadFailed` or `signIn`, posted on mount and after every state change and settled check, in every state, so the panel can tell an older server that redirects `/quick` to Home), `resize` (the content height, or 460 px while a picker, sheet or dialog is open), `close` (a bare Escape nothing inside owns, never during a send), `sending`, `sendFailed`, `created {chatId}` (with `voice: true` when Start voice mode created the chat; see *Native chat voice*) and `needsSignIn`. The native side dispatches `ciaobot-quick-show` each time it shows the panel; the page refocuses and re-checks without unmounting the composer, and never while a send is in flight. A 401 from any `api.*` request on `/quick` makes `toLogin()` in `lib/api.ts` dispatch `ciao:quick-sign-in-required` instead of navigating; uploads watch their own status for the same signal. Without the bridge (a browser opening `/quick`) a created chat opens at `/chat/<id>`, a refused session goes to `/login?returnTo=/quick`, and Escape does nothing. `App.vue` shows no startup, restart or offline curtain on `/quick`, never reconnects sockets after an outage there and never writes `ciao-workspace-color`.

The one-time *Your Ciaobot* card on Home (`components/HomeWelcomeCard.vue`,
state in `composables/useWelcome.ts`) shows the workspace folder, the generated
password and the AI tool while the engine's `.runtime/welcome-pending` marker
exists. The password is fetched only when the user presses Show or Copy, lives
only in the component's state and is cleared on dismiss and unmount. Only the
engine decides `on_host` (from `GET /api/welcome`); the PWA never infers it.
The X dismisses engine-wide through `/api/welcome/dismiss`, not per browser.

The *Switch to the new Ciaobot app* row in *Needs you* is an engine operator
action (`mac-app-switch`, `ciao/operator_actions.py`): only an installer-managed
engine on an Apple-silicon Mac emits it, so a Linux engine, the app's bundled
engine and a checkout never do, and the PWA never decides its eligibility. The
PWA does not filter the row either: a 0.5.x Mac app user viewing their old
engine's PWA is exactly its audience, so the row shows there too. *Not now*
snoozes it engine-wide through `/api/housekeeping/mac-app-switch/dismiss` for 30
days, and the *Download for Mac* link is `MAC_APP_DOWNLOAD_URL` in
`ciao/package_version.py`.

Phone setup lives permanently in Settings → Devices
(`settings/SettingsDevices.vue`, anchor `#other-devices` on `/settings/devices`).
With an HTTPS address the page leads with a pairing card: the QR code (Ciaobot
mark in the centre, error correction H) the Ciaobot iPhone app scans, the
address it encodes (a `*.ts.net` address is preferred) with Copy, and the App
Store link; an *Other ways in* card follows, with the same-Wi-Fi browser
addresses inside a closed disclosure. Without one it shows *Connect your iPhone
in three steps* (Tailscale, then `tailscale serve`) with the public remote guide
and Check again, then the same-Wi-Fi browser addresses. The password is its own
card below. On the computer running
Ciaobot, the Home setup card keeps its three phone instructions and that link
inside a closed native disclosure. Setup task labels stay quiet, help links use
neutral bordered actions aligned with the row buttons, and narrow panes make
those actions full-width. Phone setup never keeps a completed reminder open.

The PWA runs primarily as a standalone iOS Safari app. Several iOS-specific quirks are addressed in code; do not undo them without reading why.

Chrome contract: the installed app uses an opaque black iOS status bar
(`apple-mobile-web-app-status-bar-style: black`) with white glyphs, in both
themes, and the viewport meta does not set `viewport-fit=cover`. iOS therefore
insets the viewport itself and the page never runs under the bar. Do not
reintroduce either: a translucent bar draws a material over the page, and
`cover` forces every surface to simulate the inset itself.

iOS 26 ignores both that meta and `theme-color` for the bar's colour: it fills
the bar solid only when an opaque fixed box (≥90% wide, >10px tall) touches the
top edge, and blurs the page otherwise. `App.vue`'s `.status-bar-tint` is that
box: a `--bg` strip as tall as the phone header's top padding, above every
overlay, in standalone on phones. Do not remove it or give it a translucent or
blurred background, or the bar goes back to blurring on every page and turning
the scrim's colour when the menu opens.

### Keyboard + viewport

- All of this lives in `lib/viewport.ts` (`installViewportPlumbing()`, called once from `main.ts`, idempotent) and is pinned by `lib/viewport.test.ts`. Add a test there for any change to the measurement rules. The module also exports `viewportHeight()` / `viewportWidth()` (the size a `position: fixed` element should measure against) and `onViewportChange()`, wrapped for components by `composables/useViewportHeight.ts`.
- Viewport meta in `index.html` carries `interactive-widget=resizes-content` on purpose. With that flag, when the iOS keyboard opens the layout viewport shrinks alongside the visual viewport. The keyboard-open detection relies on this: it tracks the tallest viewport height seen per orientation and toggles `html.keyboard-open` when the current `visualViewport.height` drops below ~85% of that max.
- `--app-h` is set to `window.visualViewport.height` (falling back to `innerHeight`) only while the keyboard is open, so the chat layout snaps instantly when it opens. When it closes the property is removed and the layout falls back to `100dvh`, the full screen in an installed PWA; a pixel height left behind there is the dead band under the composer. Plain `100dvh` alone is not enough while the keyboard is up on iOS Safari; it does not update until the user interacts with the page.
- Fixed phone sheets that must remain reachable above the keyboard use `--app-h` (falling back to `100dvh`) for their available height, rather than assuming the full screen is visible. The phone sidebar drawer is one of them: its height follows `--app-h`, and the inline project-rename editor scrolls its row into the shrunken context scroller whenever the viewport resizes.
- `visualViewport` `scroll` events are intentionally NOT listened to. iOS fires them while the page shifts to keep the caret visible during multi-line typing, and re-reading `vv.height` there can latch a stale/smaller value, collapsing the messages area.
- The viewport is re-measured on `visibilitychange` (visible) and `pageshow`, each time as a short burst (0/50/200/500ms) rather than a single read. iOS suspends JS while the PWA is backgrounded, and if the keyboard was open it gets dismissed during the suspension with no `resize` ever reaching the page, so the keyboard-open state (and the `--app-h` pinning the layout to the shrunken viewport) stays latched and the layout keeps a dead zone under the input bar. The burst exists because `vv.height` still reports the stale value at the instant of resume. The resume path deliberately does NOT reset the tallest-seen height: if the keyboard is genuinely still up at resume, that would record the shrunken height as the maximum and keyboard-open would never be detected again.
- When the keyboard closes while a text field still holds focus (the user swiped it away), the field is blurred and the viewport re-measured. iOS otherwise keeps the page shifted for the focused field, leaving a status-bar-high gap above the pane header until focus moves.
- `--safe-top` stays as `env(safe-area-inset-top, 0px)` in CSS, a plain passthrough for platforms that report an inset. Never replace it with a JavaScript pixel measurement: a screen/viewport height difference cannot distinguish a top inset from space lost at the bottom. `lib/viewport.ts` owns viewport height and keyboard state, not safe-area measurement.
- `window.scrollY` is force-clamped to 0. iOS can still shift the document when the keyboard opens, leaving the input bar floating with a gap below it.
- There is no display-mode or keyboard override of the safe-area insets. The platform insets the viewport, so `--safe-bottom` is an `env()` passthrough like the others; a display-mode or `keyboard-open` rule would add a second inset wherever a platform reports one.

### Zoom and text scaling

Browser pinch zoom remains enabled for accessibility in both Safari tabs and
standalone PWA mode. Do not add `user-scalable=no`, `maximum-scale=1`, or
WebKit gesture-event blockers. Individual controls may use
`touch-action: manipulation` to avoid delayed/double activation without
disabling page zoom. The in-app font scale under Settings > Appearance is an
additional convenience, not a replacement for browser zoom.

iOS Safari auto-zooms the viewport when an input/textarea/select gets focus
if its computed `font-size` is below 16px. The global input rule in
`src/styles/app.css` already pins mobile inputs at `16px * var(--font-scale)`, and a
`@media (pointer: coarse)` carve-out re-pins them to a flat `16px` so
component-level overrides (markdown editor, comment compose) cannot drop
back below the zoom threshold. The chat composer is the one exception: it is
excluded from that flat pin and carries its own width-independent
`max(16px, var(--text-base))` floor under a coarse pointer, so its size
follows the transcript's body token (typed and sent text agree) without ever
falling under 16px. The desktop tightening override is gated on
`(pointer: fine)` rather than `(min-width: 769px)` so wide touch devices
(iPad portrait/landscape) never get the smaller typography. Do not weaken
either rule.

### Chat images

Assistant transcript images use viewer links. The sanitized Markdown and HTML
pass replaces inline images before insertion, including on streaming updates
and restored messages. Workspace links use the chat's file resolver; uploaded
images open by URL. External images remain ordinary web links. User attachment
chips and Markdown document previews keep their existing rendering.

### HTML preview size

Ordinary HTML previews render through 10 MiB. The pinned panel and modal
check `HEAD /api/workspace-html` alongside the sandboxed frame. On a 413,
the parent viewer offers **Download Anyway** using the exact resolved path.
The frame has no download permission. Code editing and snapshots retain
their separate 2 MiB limit.

### HTML artifact highlights

`ArtifactLink` handles links in file, pinned and library detail previews.
The injected bridge cancels non-fragment anchor navigation. A plain click
or Enter offers a destination; Alt+click, selections and highlights retain
their comment behaviour. The host checks the focused sandbox window, transient
activation and URL. A frame can forge messages during any gesture, so the
destination stays fixed until the reader opens or cancels it. Only a trusted
click in the host follows it: `appLinks.ts` handles supported app routes and
an isolated new tab handles external HTTP(S) through the usual shell policy.
Thumbnail responses omit the bridge.

Home’s **Pinned** shows a compact list using the library’s workspace index and saved flag. It never loads thumbnail frames. Opening an artifact shows the standalone preview; the explicit chat action uses the revision-checked chat and pin flow. **Add** loads a searchable picker on demand. Completed tasks and archived artifacts stay out of Pinned and the Add picker. A reopened task returns to its saved position. Archiving clears the artifact’s saved flag, so restoring it leaves it unpinned. Restore also waits for the Undo window to close before applying the schedule choice. Chat and task membership and mixed order are browser preferences keyed by workspace. Only typed IDs are stored in the order. Missing IDs survive a partial read, and each item must resolve against its current workspace before display.

The sidebar chat menu and narrow chat header share `ChatHomePinItem`. It targets the row or pane’s chat in the selected workspace. `useHomePinOrderStore` synchronizes those actions with Home’s mixed pin order. Pinning appends the chat after saved artifacts that have no local position yet. The store uses Home’s mounted artifact index when available; a direct chat reads the index on pin and rechecks the workspace and chat before writing. Unpinning removes only the chat’s typed ID. Neither action navigates or changes the draft.

When the pane is 940px or less, the single Home sidebar moves below the chats in one column and At a glance gains a heading and stays open, showing the review rows, Workspace care, Memory and Today. Pinned stays visible, and pinned chats stay out of ordinary recents. At pane widths of 700px or less hide the separate Pinned section and show pinned chats in ordinary recents instead. Each pin’s ⋯ menu offers available moves and **Remove from Home** alongside drag ordering. Crossing the stacking breakpoint closes the menu and returns focus to the same trigger when visible. The Add picker stays open across the resize. Reordering keeps focus on the moved pin. Removal focuses the next pin, the previous one at the end, or **Add** when empty.

With no visible pins, show **＋ Pin something** while loading and when empty. Announce loading to screen readers and keep errors and retries visible. With pins, show **＋** and expose Add by name. Keep the whole title width available by aligning ⋯ with the metadata. Reveal it on hover, keyboard focus and open menus; keep it visible on touch.

`HomeResourceAlert` reads the existing Server health snapshot every 30 seconds while Home is visible. Show the highest reported utilization among active CPU, memory and disk alerts above At a glance. Hide failed or unsupported readings. The warning links to Settings → Server. It does not change notification preferences.

Home reuses each workspace’s in-memory artifact index for one minute (including empty lists) and Today counts for two minutes. On return, stale results stay visible during refresh. Artifact edits update and invalidate the index. Today counts expire at local midnight.

**Show more** expands the first three ordinary recents. Questions, unread replies, working chats and rescue lanes have no such limit. Home keeps question previews read-only. The row opens the owning chat, where native questions and structured input requests can be answered.

Chat answers retain their reconnect queue. The Add picker reports loading and errors by source, so an artifact refresh leaves chat and task results available.

Creating an artifact from an HTML file in a chat keeps the current conversation open. The viewer saves a copy, resolves the artifact discussion and replaces the original pin with the managed entry page using the acknowledged pin revision. A newer pin wins. The source file remains available separately. The managed header uses the title from the existing revision check, including after a rename. Library-created artifacts can still have dedicated chats.

Comment highlights inside an HTML artifact are painted with the CSS Custom Highlight API, which Safari only has from 17.2. Older iOS Safari and desktop-shell webviews still open artifacts, so the bridge (`ciao/web/artifact_bridge.py`) keeps a `<mark>` fallback for them. The fallback changes the document's DOM, and so it never wraps whitespace-only text or text that is a direct child of table structure. Keep the fallback until 17.2 is the floor.

### Conversation protocol

`src/lib/agUi.ts` reduces AG-UI events for both `/ws/chat/:id` and
`/api/chats/:id/messages`. Socket instances own partial tool arguments.
History reads use isolated buffers and never trigger live effects such as
permission prompts, notifications or send acknowledgements. Each paginated
slot holds either one snapshot message or one run. A run can produce many
rendered rows; `i` identifies its slot and `run_row` identifies a row within
it. `messages/part` expands pruned snapshot rows only.

Composer sends use `RunAgentInput` with one user message. The same send ID
survives retries as `runId` and the message ID. Queue options, image references,
retry origin and voice corrections travel in `forwardedProps.ciao`. The
engine's additional event fields live in `ciao`; application controls arrive
as `CUSTOM` events named `ciao.*`. Client control commands and the separate
`/ws/events` awareness socket retain their existing protocols.

`ChatPanel` captures the draft before a direct send and uses its send ID to
find the new bubble after scrolling. `lib/sendLift.ts` animates a temporary,
inert copy inside that pane. The real bubble stays in the transcript and
takes over immediately if the target moves. `chat-open-scroll.spec.ts`
checks the text and attachment paths, clipped trays and reduced motion.

Queued messages share the sent bubble’s chat links, activity marks and inline
mention controls. Edit and send use the original queue entry. The preview
keeps Markdown literal and remeasures wrapping when a title resolves.

For queued turns, `lastQueueStart` connects the departing queue entry to
the turn index from the live user echo. Only the pane following that turn
can lift its visible chip. `queued-chip-type.spec.ts` covers automatic and
manual starts. `live-working-row.spec.ts` checks the Working → Activity fold,
`chat-image-viewer.spec.ts` checks the round trip between an image chip and
the dialog, and `home-archive.spec.ts` measures sidebar row collapse.

### WebSocket suspension

iOS Safari suspends JS and WebSockets when the PWA is backgrounded. On resume, `readyState` may still report `OPEN` while no events flow. Listen for `visibilitychange` (visible) and `pageshow` (bfcache restore) on any view that depends on a WebSocket, and force-disconnect + reconnect.

For chats, replace the events socket without waiting for the old socket to close or for transcript history to load. The new snapshot is authoritative for whether the engine is working, including automatic follow-up turns. An idle snapshot clears a stale live indicator immediately if the reply is already visible.

### Model chips and the workspace default

Chat, Home and quick entry show a provider logo beside the model, falling back to provider text for an unknown logo or unnamed model. Their tooltips, accessible names and the task hand-over chip read `<provider> · <model>` with the registry's `short_label` (`Claude Code`, `Codex`, `OpenCode`, `Antigravity`) and the model's readable name. `lib/modelSections.ts` matches Claude Code's `default` entry to the one concrete row it runs (`modelAliases` then maps a stored `default` to that row in every `ModelSelector`; ambiguous or unreadable descriptions keep a "Claude Code's pick" row) and names it by its `description` in `provider_catalog_evidence` (the concrete model it runs) and shows the provider alone until that is known; provider defaults are no longer badged. `lib/newChatModel.ts` resolves the workspace default for Home and task hand-overs (the workspace's model override for its provider, else the catalog's provider default): the list highlights it, picking it while following the default stores nothing, and after a pin a *Use workspace default (…)* row clears the pin. Home reads the model catalog when it mounts and after every workspace switch (the switch clears the store's catalog), so the chip names the model before the picker opens and keeps its width; on a cold engine each read starts each provider's catalog probe once (up to 25 s, cached afterwards), which is the accepted cost. Task hand-overs resolve the default against the active workspace, the only catalog the task store holds; the hand-over sheet closes on a switch. Home and the chat composer use the same `ComposerModelPicker.vue` chip and `ModelSelector` picker; both offer **Refresh**, which forces `/api/models?refresh=1` in a chat and `/api/models?workspace=<name>&refresh=1` on Home; provider catalogs are cached for one hour and stale entries are refreshed in the background hourly. `ModelSelector` ignores outside presses that come from a footer menu marked `data-model-picker-menu`. `model-chip-stable.spec.ts` checks the chip's box is identical open and closed and the popover's width at 1280×800, 1280×900 and 390px.

The chat toolbar responds to `chat-composer` and `chat-pane` widths. It drops
the send hint, then shrinks and reduces Model and an active Loop to icons as
space runs out; both keep their full accessible names and tooltips. When a
Loop, running-work count and Dictate are all present with the model, Attach and
voice/Send, the six controls stay on one row down to a 320px phone viewport
with 44px touch targets. Chat imports `ChatVoiceButtons` eagerly so native quick actions
have recording controls mounted as soon as the empty composer advertises
readiness.
`composer-split-layout.spec.ts` checks the pinned-file split and phone layouts.

When the full chat composer row still cannot fit on one line after those
shrink rules, the chat bar collapses
to its primary action (Send, Stop generation or Start voice mode) and a gear
button. During standalone dictation, Cancel and Stop stay beside Send in
the compact bar. Voice mode always uses the options menu, shown as three dots.
The collapse is measured from the live controls on mount, pane resize and
control-state changes — not a fixed breakpoint — and the normal full bar stays
unchanged whenever it fits, with the gear hidden and the model chip in place.
The gear accepts clicks immediately. Chat loads `ComposerOptionsMenu.vue` only
when the bar becomes compact. It opens upward and holds Model (with the current model
and thinking detail), Attach (the native host's **Attach a copy** and **Use in
place** choices), the chat's own Loop and **Stop loop** when it has one, a
**Running work** status row when agents or shells run, and the voice actions
below a divider. Opening the model picker from the gear suppresses the menu's
focus return so the picker's search field keeps focus; closing the picker by
Escape returns focus to the gear and never closes the chat. The hidden model
chip stays `inert` until it is chosen, so keyboard focus cannot land on an
invisible control. `composer-overflow.spec.ts` covers the compact bar, its
menu, model picker focus and restoring the full bar at a wider width;
`ComposerOptionsMenu.test.ts` covers its rows, conditional loop/work/voice
states and emitted actions.

### Native chat voice

When the Mac bridge advertises `window.ciaoBackgroundVoice === true`, standalone **Dictate** adds `background: true` to `listen` alongside `continuous: true`. Standalone **Listen** adds `background: true` to each `speak` and, after the first chunk, `previousId` equal to the preceding native request ID. Native speech never carries `monitor`. Conversation requests never opt in. Only an existing standalone request can continue through blur, hiding or a history refresh. `pagehide` ends it.

With `window.ciaoVoiceSourceFocus === true` as well, the chat composer keeps that request across pane and chat changes in the same window. It posts `{op: 'sourceFocus', id, focused}` on focus changes and repeats `focused: false` for each new chunk while away. A matching `showSource` event focuses the original pane or opens its chat. Returning reconnects the controls without restarting audio. Leaving during a pending Send keeps the result as an unsent draft in the source chat. Older bridges and fields outside the chat composer retain their navigation guards and teardown behavior.

The Mac overlay controls audio directly. Matching `ciao-voice` events `paused` and `resumed` update the controls. A click on **Resume** posts `{op: 'resume', id}` for that same recording. `finishDraft` commits dictation once as editable text, even when `final` arrives first or the page stays hidden. Hiding during a pending dictation Send also keeps a draft. Playback `stopped` clears the highlight and all unread chunks.

On Android, an `error` can carry `words`: the phrases finished before dictation stopped early. The page shows the error and keeps them as an unsent draft, even after Send or when they arrive just after the page is hidden. They are never sent as a complete turn.

On iOS, `window.ciaoBackgroundPlayback` lets native speech finish the current read while WebKit is suspended. `speak` carries the remaining chunks and optional phrase lists; `appendSpeech` adds a finalized reply tail to the current request. Native sends `chunk` at transitions and one `end`. Backgrounding revokes the microphone grant. Returning during playback keeps the controls attached; completion waits for a gesture before recording again.

When `window.ciaoIOSPlaybackControls === true`, explicit **Listen** outside voice mode adds `standalone: true` to `speak` and omits `monitor`. The same native queue follows chat and pane switches. Away from its source, `ListenMiniPlayer` sits above the current pane. Tap the chat title to return to the inline controls, or use **Pause**, **Play** or **Stop reading** there. Lock Screen and Control Center changes arrive as `paused`, `resumed` and `stopped` events for the original ID, including on return from suspension. `stopped` drops the entire queue. Neither dictation nor conversational replies opt into these controls.

A progress update does not satisfy a manual voice turn. Preserve the pending answer during a same-chat history refresh. If the final answer arrives while hidden, read the unspoken portion once when the same chat is visible and ready. Skip, End and leaving the chat cancel that automatic read.

When the Mac or iOS bridge advertises `window.ciaoManualVoice`, **Start voice mode** defaults to manual turns. It adds `manual: true` to `listen`, using the same local Apple or Fluid engine as Dictate. Wait for the waveform and timer, speak, then press Enter or Space to send. The composer shows no live words. The elapsed clock (`lib/recordingPill.ts`) starts on `recording` and stops on Send. The next press starts another recording, even during work or narration; press again to send through the normal queue. Starting capture stops speech. Focused controls keep their keys. After switching away, use **Resume**. Without `ciaoManualVoice`, the native app offers Dictate only.

When the bridge also sets `window.ciaoVoiceTurns`, the page sends the next manual `listen` itself once the answer has been read, unless **Listen after replies** is off, the microphone is muted or a message is queued. After 60 seconds without speech the microphone closes and a tap or key starts it again. Hold **Dictate follow-up** or Space to record and release to send. A press under 350 ms, or a release before `recording`, keeps recording until Send. An answer that arrives during a recording is read after that recording is sent, before the next turn's answer. An interrupted answer continues from about where it stopped, estimated from the speaking rate.

With `window.ciaoVoiceAutoSend === true` and manual voice support, **Settings → Voice → Send automatically (experimental)** (`ciao.voice.autoSend`, off by default) adds `autoSend: true` to ordinary foreground manual turns. Dictation, follow-ups, staged files, images, comments and uploads require manual submission. This setting is independent of **Listen after replies**. Manual Send remains available. A matching `endpoint` after one second of confident silence shows **Sending soon…** and **Keep listening**. Continuing to speak (`continued`) or choosing Keep listening cancels it. Only a matching `endpointConfirmed` while still pending, at least 900 ms and under 3 seconds later, requests `finish`. Early confirmation, `endpointFailed`, timeout, editing or losing focus disables automatic sending for the recording. Incomplete `hypothesis` text prevents a finish; final-only engines may omit hypotheses. Only a requested, nonempty final can send. An incomplete automatic final returns to the composer as an unsent draft.

Speech is transcribed on device. Each recording sends `{ op: 'listen', id, language }` to the native bridge, adding `manual: true` for voice mode or `continuous: true` for standalone dictation. **Settings → Voice → Voice settings** owns the persistent voice preferences: **Spoken replies** (`ciao.voice.sound`), **Listen after replies** (`ciao.voice.follow`), **Language** (`ciao.voice.language`, default **Auto (device language)**) and **Speech rate** (`ciao.voice.rate`). They do not live in the chat composer: the composer keeps only session controls (End voice mode, microphone mute/unmute, Skip, hold-to-talk/Dictate follow-up and Send). Voice models under **Settings → Voice** own spoken output; there is no separate Output override in the composer. Standalone dictation on Auto names the interface language when Fluid Speech Pro lacks it (`lib/voiceLanguages.ts`, today Turkish), so Apple takes it.

On supported Macs, iPhones and iPads, **Settings → Voice → Dictation** selects Apple Dictation, Fluid Speech Pro or Cohere Nano. The native `ciaobotDictationModel` handler accepts `{op}` only on `/settings/advanced#voice-models`. `status` reads device state, progress and the selected `engine`. Only offer `apple` and `fluid` when the bridge reports that field. Like `download`, `cancel` and `remove`, these operations need a matching trusted button click. Download and removal also need native confirmation. Downloading selects the model after verification. The top level of a status describes Fluid; apps that offer Cohere Nano add the same fields under `nano`, and its operations are `nano`, `download-nano`, `cancel-nano` and `remove-nano`. With a model installed, an iPhone replies before its Mac says which models it has. `inventoryPending` then asks the page to read the status again. An installed model stays selectable while the other downloads. Selecting Apple keeps the installation. A single installation serves all connections on the device. Apple handles unsupported languages and dictation without an installed model.

Standalone dictation may send `preparing` while verifying or loading the model. Show **Preparing dictation…** with Cancel available until the matching `recording` event. Bridges that omit these events retain immediate capture. Chat, Home, Quick Entry, comments and shared writing fields use `DictationWave` for the level bars, elapsed time and pending transcription. The text mirror positions the wave at the speech insertion point without changing the draft. Stop and Send request `finish` once and wait for the matching `final` or `error` without a web timeout. Send can also be pressed while Stop is pending. Editing after Send keeps the result as a draft. A final received during IME composition waits for the committed edit and returns to the draft. Cancel keeps manual edits and ignores late results. The dictation engine returns text only when the recording ends.

Standalone dictation inserts the completed transcript once at the original caret or in place of a selection. Partial recognition never changes the draft. A waveform marks where speech goes, even when you move the keyboard cursor. Type anywhere without stopping capture. Space types and Enter always inserts a newline during Dictate; Command/Ctrl+Enter sends. Tap the microphone again to stop. Only sending the matching message can forward up to eight single-word spelling pairs to Workspace Care. They stay out of chat text, local history and retry storage. An abandoned or recovered draft carries no corrections.

During recording, **Composer options → Mute** discards the recording. Opening the menu cancels automatic sending for this recording so it cannot send while the user reaches for Mute. **Unmute** starts a fresh recording directly from the bar.

In voice mode the composer contracts into a single row. **End voice mode** leads, followed by the live waveform and timer, **Composer options**, and the controls for the current phase. **Keep listening** replaces the waveform during a pending send, leaving the other buttons in place. Escape on the toolbar background cancels that send before the chat shortcut can close the chat. The animation is visual feedback only. Only the native confirmation can finish an automatic recording. Status and shortcut hints remain accessible to assistive technology. Voice preferences are in **Settings → Voice**.

`.voice-dock` marks the shared surface while conversational voice is active. `ChatVoiceText` renders the center and `ChatVoiceControls` owns the trailing actions. Model, Attach, Loop and activity stay mounted and accessible through the options menu. Uploads and staged attachments stay above the row. Only typed text (`inputText.trim()`) blocks voice mode as an unsent draft; Quick Actions still require `hasComposerContent` false. **Send** during an upload returns the spoken words to the editable draft.

The Mac and iPhone apps expose `window.webkit.messageHandlers.ciaoVoice`. Regular browsers show no voice controls, even when browser speech synthesis is available. **Dictate** keeps the composer mounted and preserves keyboard focus. **Listen** beside **Fork** plays one answer without enabling the microphone. **Start voice mode** (Control–Option–V) uses the shared composer and pauses for questions and approvals.

For widget actions the shell creates a chat. On a warm main window it awaits
`window.__ciaobotOpenQuickChat(chatId)` to open `/chat/<id>` in place, keeping
Home drafts and staged files alive. A `true` result confirms the route only.
The active, empty native composer publishes `window.__ciaobotQuickActionsReady
=== true` only after a successful empty history read. The shell checks that
navigation and dispatches a single
`ciaobot-quick-action` window event with `detail.action` set to `chat`, `voice`
or `dictate`. The composer withdraws readiness before focusing or starting
capture. The native bridge owns microphone authorization; a URL cannot request it.

Staged comments already contain a written reply, so the chat toolbar shows Send and Dictate. Files alone keep Start voice mode available as a secondary action. Child tool calls update their subagent card without splitting the foreground reply or reopening a finished turn.

The **Voice** picker lists the selected installed Phonon model’s speakers. A single voice stays visible with selection disabled. Mac Preview uses the saved choice. Show this control only when `supportsVoicePicker` is true. The trusted change on `select#voice-speaker-picker` uses the selected option’s `data-model` and optional `data-voice` to authorize the same `choose` request.

The Dictation model dropdown uses real buttons so existing native clients can verify trusted clicks. A model's option sends its download operation when missing and its name when installed. Its `data-dictation-op` must match the request at click time. `TransferFill` shares the attachment animation and reduced-motion behavior. Progress comes from native status replies.

On Mac and iOS with the `ciaobotVoiceModels` bridge, **Settings → Voice** selects Apple or one local model for spoken replies and **Listen**. Installed choices apply immediately. **Download and use** activates a model after verification. Apple reads languages the selected model does not support. Only the Mac app accesses Hugging Face credentials. A new choice clears the previous chat output override. Each `speak` request carries `output: 'phonon'` or `'apple'`. English defaults to Toby (about 65 MB); other languages default to Apple. Native `loading` updates appear in the voice status field or beside **Stop**. `ready` restores the current chunk’s caption; `fallback` explains the switch to Apple in a toast.

The iOS app sets `window.ciaobotSingleVoiceModel` and reports `macSource: true` on the library and dictation status. Enable a transfer only with `available: true` on the selected model or dictation status. Install missing models in **Settings → Voice** on the connected Mac, then **Recheck** on iOS. The Mac supplies files only. Playback and transcription run locally even after disconnecting. Keep `select#voice-model-picker`, `button[data-voice-op][data-model]` and `button[data-dictation-op]` for trusted native gestures. Older iOS dictation handlers without `macSource` must never receive `download`, including on retry. Keep removal available and ask the user to update.

The normal composer keeps **Dictate** beside Stop while the agent works. **Send** sends or queues the combined message. Leaving dictation saves recognized words as a draft unless explicitly discarded. In voice mode, **Thinking** means speech is not recorded until you hold or tap follow-up. Voice mode sends `voice: true` with each message while **Spoken replies** is on, and the engine asks the model to say what it is about to do before it uses tools. The app stays silent until the agent writes something. **Settings → Voice → Voice settings → Spoken replies** controls both updates and answers. Skip silences narration. End closes voice mode; use Stop in the normal composer to cancel the running turn.

While **Thinking** or **Speaking**, the follow-up microphone offers **Dictate follow-up**. Each press starts one recording; sending queues it through the normal composer. If the agent finishes during capture, sending starts a new turn. The microphone returns to its previous mute setting. The running task is never interrupted.

During generation, voice mode reads complete sentences from the main agent’s visible text, including commentary. A text step that finishes between renders uses the same narration queue. Keep the spoken prefix across the transition from Working to the final answer and read only the unread tail. Never narrate reasoning, tool output or child deltas. If the turn ends while its last sentence is playing, the answer stays in the unread queue until that sentence ends. `markAnswer` passes the rendered reply to `listenHighlight` with the unread text; it aligns the two by letters and digits, marks the passage already playing, then follows the app's `phrase` events. No match means no marks, and the caption stays. For **Listen**, the message is already complete; native Phonon streams the audio without waiting for the whole message to render.

`level` events drive the waveform, which shows output during playback and the microphone otherwise; volume alone never changes turns. Native speech requests carry no `monitor` field and native apps never open a speech monitor or emit spoken interruptions.

Standalone **Dictate** sends `continuous: true` on `listen`; voice mode sends `manual: true`. Pauses and typing leave the dictation microphone open until you finish. Native `listen` requests carry exactly one of those two flags. Only eligible manual turns can also carry `autoSend: true`. Voice mode has no live captions, transcript editor or spoken interruption.

`CommentComposePopover` loads the same native microphone in dictation-only mode for chat, file and artifact comments. Add comment waits for the final transcript; Cancel discards capture.

`DictationField` wraps an explicitly selected text input or textarea. It renders its slot alone in a browser. In the native apps it adds a microphone and the same `DictationWave` and live ink used by the composers. Ctrl+Alt+V toggles dictation in the focused field. Stop leaves editable text. On Mac the field offers Cancel while waiting for transcription, including when a bridge stops responding. The `recording` event lets a form hold its save action during recognition; Delegate awaits `finish()` before starting the task. A pending recording requires a matching final with recognized speech. If IME composition overlaps `finish()`, the merged instructions stay editable until the user clicks Delegate again. Cancellation, visibility loss and errors block submission until the user edits the field or completes a new take. Keep credentials, paths, command lines, structured values and terminal input outside this wrapper.

Home's and `/quick`'s composer (`HomeIntake`) offer the same **Dictate** and **Start voice mode**. `HomeIntakeVoice.vue` holds them and is fetched only when the bridge is present, so Home in a browser never downloads dictation code. The chat composer and Home share `composables/useComposerDictation.ts` (inline dictation into the textarea, caret and selection tracking, IME merging, spelling corrections, the leave guards); `HomeIntake` keys its session `composer:home` or `composer:quick`, sends a dictation's **Send** through its normal Send and forwards the corrections with Home's first message (the `/quick` HTTP prompt carries none). Home has no chat to talk to, so **Start voice mode** (and Control–Option–V there) creates the chat as Send does on an empty composer and arms it with `armVoiceMode(chatId)` (`lib/voiceHandoff.ts`); the chat's `useChatVoice` claims the arm once, when it mounts or once its history has loaded, and opens voice mode without replaying the latest reply. An unclaimed arm expires after a minute. On `/quick` the chat is created with `deferOpen` and no first message, and the page posts `created {chatId, voice: true}`; the Mac app then opens the chat in the main window and dispatches `ciaobot-voice-start` `{chatId}` on its `window`, which `main.ts` listens for from page load. Without the panel bridge, `/quick` arms the chat in the same document and routes to it. The native gesture rule still holds: if the chat opens after the click's one-second activation window (or in another window), voice mode opens paused on *Select Resume to keep talking*.

`{op: 'conversation', active: boolean}` tells iOS when the voice session spans multiple requests, including the wait for an answer. Leaving the session releases its screen-awake request.

Only explicit **Listen** playback changes the message action to **Stop**. Automatic narration uses **Skip** in the voice dock, including after streamed speech becomes a saved reply.

Standalone playback also keeps **Stop** above the reply field. When `window.ciaoVoicePause` is true, **Pause** and **Play** send `{op: 'pause' | 'resume', id}` to the same native player. Keep the current highlight and defer any subsequent request until Play. Older apps retain Stop alone.

On clients with playback markers and CSS highlights, **Listen** derives its text and ranges in one pass over rendered Markdown. Each paragraph, heading, list item or table cell starts a new passage. Pack complete sentences within Phonon's 320-byte UTF-8 prompt limit and group passages into requests of up to 2,000 UTF-16 units. Marker indices restart with each request. `chat-listen.spec.ts` checks both inline formatting and repeated table cells.

For device QA, try a short clap and then a full sentence over a spoken reply. Check the speaker at normal volume as well as headphones. The clap and speaker echo should leave playback running; sustained speech should stop it and submit the sentence once, including its first word. Repeat while muted and with standalone **Listen**: neither should capture speech.

### Chat permission mode picker

The normal chat composer model picker changes the saved permission mode for that chat through the existing chat update API. The control is `PermissionModeMenu.vue`, a Reka radio menu button (the shared `MenuSelect.vue`, which the narrow footer's Thinking control also uses) under the model list: the button names the current mode and what it allows, the menu lists the four modes, and the button is `aria-disabled` while a write is pending. A pick with a pointer keeps the picker open: `ModelSelector` ignores outside-interaction events that come from a menu layer or from a menu item already unmounted by the pick. `model-picker-footer.spec.ts` picks with a mouse and a tap. Changes apply to subsequent turns, not a reply already running; queued or external turns may start before the write settles. The picker shows that as one line (*Applies to your next message, not a reply already running.*) and keeps the full sentence as the button's `aria-describedby` and the line's tooltip. While pending, ordinary sends from that composer are paused without clearing the draft, while Stop and recovery remain available. `touch-targets.spec.ts` covers the picker and its menu at constrained viewport sizes, a 195px-wide (200% zoom) phone and touch targets; component coverage lives in `ChatPanelRetry.test.ts`, `PermissionModeMenu.test.ts`, `ModelSelector.test.ts` and `ComposerModelPickerLayout.test.ts`.

An attended shell permission card displays the exact current command submitted by the provider, bounded at 4096 characters, and the validated working directory when available (otherwise **Unknown**). The command stays unformatted, pre-wrapped and keyboard-scrollable so multiline and JSON-looking commands remain literal on mobile. Approve and Deny are distinct controls with 44px minimum height; Approve grants only once. The command and directory are transient: the provider holds them until the request is answered, and every authenticated chat socket sends the complete list of unanswered requests (`permission_state`) on connect and on each change, even after the stream that announced one ended. The store replaces its cards with that list, and a chat read never removes a card the open socket still lists; keep both out of the registry, journal and push notifications. A shell attention marker alone never rebuilds an actionable card, and engine startup clears stale markers.

### Keyboard shortcuts and sending

Unmodified `1`–`9` switch workspaces by the visible sidebar order and stay inert
in text fields. A blocking question or permission card gets first refusal on
the bare digits it displays. Next, the first numbered `request_input` choice
field can select or toggle an option; Submit answer still sends the form.
With no blocking card, digits on fully visible suggested replies send the
matching text in the focused chat. Drafts, staged attachments, recording,
composition and queued work suppress suggestions. An overlay owns its keys while open; do not
navigate behind it. Settings › Keyboard shortcuts can rebind or disable
shortcuts, and its preferences (including Enter-to-send) are engine-wide.
`lib/keyboardShortcuts.ts` owns the defaults per client and the typing rule: on
Apple, a default never takes a key that types a character or edits text in a
text field. There, Option defaults, Command+Backspace and Command+arrows stay
with the field, while other Command defaults still fire. Off Apple, Alt defaults
fire while typing. A saved binding keeps firing while typing with Option/Alt, or
with Command in the Mac app, and beats any default it equals on that client.
On Apple `Mod` is Command only and `Ctrl` is separate. Command+= and Command+-
match the typed character, because layouts put them on different keys.
Keep composing/IME input out of both paths.

The chat renders `reply_suggestions` beneath the completed answer. A direct
pick sends the literal reply or `/command` through the ordinary WebSocket path
with `reply_suggestion_revision` and zero-based `reply_suggestion_index`.
Keep those guards on retries. Edit puts the text in the composer without
submitting. Text-only composer sends carry a transient `interaction_source`
(`edited` for that draft, `typed` otherwise), including dictation. Generated
messages and attachments have no source. **Keep open for now** adds
`temporary: true` to the archive dismissal PATCH; only **Never suggest again**
adds the chat to the permanent local dismissal set.

Desktop `chat-pane` widths under 386px keep Close and show a two-line title
beside the same ⋯ menu phones use for Chat details and Archive. Open the title
to read the full name and project above the chat switcher. On phones the menu
starts with the filters, without repeating the current chat and project.
Chat headers trade the segmented track for live counts beside the project.
The switcher excludes the current chat. All puts the three most recently
opened chats first, then groups remaining chats by status. Filters cover the
whole eligible workspace list, including those first three.

Option/Alt+R (Command+R in the Mac app) opens the switcher on the focused
chat's title, also from the composer except with the Option default on Apple. The recents popover is the only open
layer the shortcut dispatcher reaches past (`data-recent-chats`), and only for
that chord. Browsers keep Command/Ctrl+R as reload.

In chat, Cmd/Ctrl+Enter sends, and bare Enter inserts a newline unless
Enter-to-send is enabled and the keyboard is not a touch keyboard. One exception:
in an empty chat textarea with no attachments or blocking cards, Enter or
Cmd/Ctrl+Enter sends the first queued row now, stopping any foreground reply.
Shift+Enter inserts a newline. Give the mention and slash pickers their navigation and
selection keys before applying the send rule. Do not let a pane-wide send
chord take over another editor or a focused dialog control. Home uses
Cmd/Ctrl+Enter to start the chat; bare Enter remains a newline outside the
picker. See `ChatPanelSendShortcut.test.ts`, `keyboardShortcuts.test.ts` and
the [keyboard test requirements](../docs/DEVELOPMENT.md#change-guidelines).

### Provider verification

**Disable** in Settings → Providers stops checking that CLI and listing its
models across workspaces. The row stays visible with an **Enable** action;
neither action changes the CLI's own login.

**Verify** rereads the CLI's status and models. It does not test upstream
credentials, refresh an active provider session, or prove that a configured
model is available. Describe the action visibly and link that description to
its button; pair status dots with text. Render only the bounded, filtered
inventory fields as text. Bounds alone are not secret detection: do not
expose credentials, credential labels, environment names or raw errors.

Keep results scoped to the provider and workspace that requested them;
serialize mutations across view lifetimes, coalesce rereads after settlement,
and ignore results overtaken by a mutation or workspace switch. While
verification or logout is pending, or the outcome is ambiguous, remove the affected provider's choices and default
from pickers and show the uncertainty in words. Peers remain usable;
canceling logout changes nothing. See `ProviderInventory.vue` and
`useProviderChoices.ts`.

### The browser terminal

The chat's and the project's *Open in Terminal* opens a terminal **inside the
app**, in the same right-hand tile a pinned file uses: the same inset
rounded window, the same draggable divider, the same remembered ratio. It
is a shell on the engine's own machine, and the pane says so before anything
is typed. The native host terminal keeps its own button
(`HostTerminalButton.vue`) for the actions that need a real window on the
engine's computer: provider sign-in, skill updates, the engine's own update.

- **The signed-in session is the terminal's trust boundary.** There is no
  password prompt: `stores/terminal.ts` asks the engine for the grant with
  an empty body when the browser holds none, and the engine issues it to a
  signed-in, same-origin browser. The grant still binds the browser, still
  expires after fifteen minutes, and is still revoked by a logout or a
  password change — it answers *which* browser may hold the socket and
  *for how long*, not *who knows the password*. The consequence is plain:
  a workspace that denies the agent `Bash` no longer has a host-shell
  boundary, because a signed-in browser is enough to reach a shell on the
  engine.

- **One entry per surface, outside the repository.** A chat's Chat details
  carries a *Terminal* row in its *Open* section — above *Repository* and
  *Context* — and a project page carries one under its *Repository* section. The
  terminal is not a repository feature: a chat with no linked folder still
  needs a shell (a provider sign-in, an install, an MCP server that stopped
  answering), so neither section lives inside the repository's, and a chat or
  a project without a repository — an auto-managed project included — has one
  too. `components/BrowserTerminalButton.vue` and the Open terminal action open the same
  pane. Reuse a running session when available. For a new shell, use the sole
  location directly or offer Repository and Workspace. **New session** uses
  the same choices. Cancel returns to the previous session. Prevent duplicate
  starts while creation is pending.
- **Keep the host visible.** The picker reminds users that commands can change
  files on that host. Help shows the full starting path, the warning that the
  shell runs unsandboxed with the engine account's permissions, and shortcuts
  including Shift+Tab. The starting path doesn't track `cd`.
- **One slot, two occupants.** The right-hand slot is the file panel's tile
  (`.chat-split-side`): the same inset, radius, border and shadow, behind the
  same `chat-split-resizer` divider, and the same remembered ratio
  (`ciao:chat-split-ratio`). On a desktop with room for both columns, the
  terminal temporarily hides a pinned file in place. Closing the terminal
  restores the same viewer and any unsaved edits. Phones and narrow panes
  use the full-screen drawer. The tile keeps the terminal
  mounted behind it, so the shell survives a hide; the drawer is the same
  overlay the phone has always had.
- **The shape comes from the room, not from the window.** The terminal's
  slot needs 360px for the chat column, 320px for the tile and its 24px of
  inset and grip, so a pane narrower than 704px cannot hold both and gets
  the drawer instead.
  `ChatLayout` measures the pane with a `ResizeObserver` and tells the pane
  which shape it is in; the pane draws the shape it is told. The phone rule
  still wins over both, so a phone-sized pane is always a drawer. The
  divider's drag clamps belong to the occupant: a file keeps the widths it
  has always had, and the terminal holds the chat column at 360px and the
  tile at 320px. On an explicit open, wait for xterm’s input to mount before
  moving focus from Close. Respect a focus change during loading.
- `stores/terminal.ts` owns the wire — the HTTP actions, the socket, the
  bounded renderer backpressure and the replay offsets. It also owns the
  grant: it asks for one with an empty body when the browser holds none,
  and asks for a new one when the engine ends the stream because the grant
  expired or was revoked. The pane (`components/TerminalPane.vue`) owns the
  screen and the controls around it; the screen itself is
  `lib/terminalRenderer.ts` (one xterm, bound to one session for life).
- The pane is a chunk of its own, mounted the first time a terminal is asked
  for and kept after that, so the screen survives a hide and a chat page that
  never opens a terminal does not download it. `lib/terminalPanel.ts` carries
  the one-bit signal; Home's payload is guarded by
  `e2e/specs/chat-file-open.spec.ts`. The signal is a state, not an event:
  `ChatLayout` reads it when it mounts, so a page opened after a terminal was
  asked for still shows the pane.
- **The keyboard belongs to the shell while the terminal has focus.** Escape,
  Tab, the arrows, Ctrl+C and Ctrl+D reach the terminal, so the pane does not
  use `useModalFocus` — its capture-phase Escape would swallow the shell's
  own Escape — and it does not remap Ctrl+C or Ctrl+D. Instead the pane
  *isolates* the app's shortcuts: a keydown that bubbles out of the terminal
  is stopped at the pane root, in the **bubble** phase, so the terminal's own
  listener has already run. On Apple, the pane offers the configured Quick
  actions shortcut to the layout in capture, before xterm can consume it.
  By default Command+K opens Search and Ctrl+K stays with the shell.
  `Shift`+`Tab` moves the keyboard to the panel's controls, because the
  shell keeps Tab and a pane that cannot be left is a keyboard trap.
- **Keep the prompt above the keyboard.** On coarse pointers or at terminal
  widths up to 540px, `components/TerminalKeyRow.vue` shows Paste, Tab, Ctrl+C,
  Up, Down, More and Enter. More swaps in Back, Esc, Left, Right, Ctrl+D and
  Enter. Keep 44px targets, fit the visual viewport and safe area, and refit
  xterm on resize. Scroll output independently of the controls. The bytes come from
  `lib/terminalKeys.ts` and go through `store.sendInput`, like a keystroke;
  the arrows follow the screen's cursor-key mode (DECCKM, read from
  `TerminalRenderer.applicationCursorKeys`), CSI normally and SS3 in
  application mode. A tap prevents the pointerdown and mousedown defaults so
  the focus (and the soft keyboard) stays on the shell, and a key that took
  the focus anyway hands it back to the screen.
- **Review before Insert.** On desktop and mobile, Paste opens an editable
  field, prefilled from the clipboard when permitted. Allow manual paste
  otherwise. Native pastes on the screen use the same review field.
  Opening, editing and cancelling send nothing. Only Insert passes
  the reviewed text through `TerminalRenderer.paste`, preserving xterm's
  bracketed paste handling. Warn that line breaks, including a trailing
  newline, can run commands immediately. Keep drafts scoped to their session.
- **Close detaches.** Scroll the selected tab into view and keep one destructive
  action beside the tabs. Confirm End before stopping the selected shell and
  discarding its output. After exit, keep output readable and confirm Remove
  before discarding it. Exited sessions count toward the engine limit of four.
- **Recover in place.** Preserve output and block input on disconnect. Retry
  reconnects to the same session. Require explicit Take over if another device
  controls it. On a confirmed missing session, refresh the list and keep other
  sessions accessible. If none remain, show *Previous session unavailable*
  alongside the folder choices. Omit empty tabs, exit messages and key hints.
- **The terminal belongs to the chat on screen.** It is keyed by
  `activePinKey`, like the pinned file. Leaving a chat hides it (a detach: the
  shell runs until the engine prunes it 15 minutes after it detached). Coming
  back reopens it only if it was open when the person left, and starts no
  shell. The state is per tab and in memory (`openChats` in
  `stores/terminal.ts`), and a switch moves no focus. A project's terminal
  hides on a chat change and is not restored.
- **A command card types the command, and never runs it.**
  `needs-you/CommandBody.vue` types through
  `useRunInTerminal(…).run(command, { chatId, paste: true })`, into a session
  the composable created for that chat (key `chat:<id>`), never into a shell
  the user opened. It wraps the text in `ESC[200~`/`ESC[201~` only when
  `store.bracketedPasteMode()` is true, sends a single line raw otherwise, and
  copies a multi-line command when the shell has no bracketed paste. It never
  appends `\r`, so the user presses Enter. The engine only hears
  `{step: 'typed'|'ran'}` from the start route. **I ran it** records `ran` and
  calls Continue in one click. When Continue is accepted, the card clears and
  the suggestion's terminal pane hides if its session is on screen. If the run
  was recorded but Continue failed, the completed card offers a retry.

### Side-by-side chats

A second chat can sit in the same right-hand tile the terminal and a pinned
file use. The tile has one occupant; the newest takes it.

- **Persistence:** `lib/chatSplit.ts` keeps one chat per workspace in
  `localStorage` under `ciao:beside-chat`. It is per browser on purpose: a
  phone cannot show the split, and the pinned file stays server-owned.
- **Precedence:** in `ChatLayout.vue`, `besideInTile` (a remembered chat, shown
  beside a chat route, on a pane at least 940px wide) gives the tile to the
  second chat; `fileInTile` is the pinned file unless that holds; the terminal
  takes the tile only when neither does.
- **Sockets:** `store.attachBesideChat` keeps the second chat live while it is
  on screen. `isViewedChat` treats both panes as viewed, so unread marks, read
  receipts and notifications are suppressed for both.
- **Panes:** `ChatPanel` takes `chatId`, `beside`, `inactive` and `split` props.
  The second pane's element ids carry a `beside-` prefix so the two never clash.
- **Keyboard:** `focusedPanel` routes the chat chords (question and permission
  digits, Enter, ⌘Enter, archive, the model picker) to the pane with the focus.
  Esc in the second pane closes only that pane.
- **File viewer:** `stores/fileViewer.ts` docks a file only into the chat that
  owns the tile. A file opened from the second pane opens the viewer.
  Folders dock the same way (`dockFolderInstead`), pinned as `<abs>/`, the folder-pin identity (D1). Re-docking the pinned folder bumps `folderRedock`, and the tile remounts its browser. `PinnedFilePanel` renders `FolderBrowser` for a folder pin and docks only `isPinnableFilePath` files from it (mirror of `_WORKSPACE_PINNABLE_EXTS`: text, workspace images and MP4). Image pins use the same image endpoint as the standalone viewer.

### Folder browser

The local Mac app exposes `ciaobotFolderPicker` for vault setup,
Shared brains, repository linking and workspace moves. A selection fills a
draft or opens the normal server review. Cancellation keeps the previous
value. Remote windows and browsers use the host's directory listings or path
fields. Never upload a directory to infer its location. The browser fixture
in `native-folder.spec.ts` simulates the bridge reply.

`FolderBrowser.vue` is a read-only folder view on VueFinder 4.10.0, pinned exact.
It sits behind the file viewer, which loads it with `defineAsyncComponent`.

- **Chunk isolation:** `FolderBrowser.vue` is the only runtime importer of `vuefinder` and its CSS. `lib/folderBrowserDriver.ts` imports types only, so the store and node tests never load the package. VueFinder is the deliberate exception to "do not add a themed UI kit", kept to that chunk.
- **Config trap:** VueFinder 4.10 merges config as `{...defaults, ...passed, ...stored}`, so the `config` prop cannot set persisted keys (`view`, `showTreeView`, `theme`, …). `seedFolderBrowserConfig` writes `localStorage['vuefinder_config_ciao-folder-browser']` before mount. It keeps what the user toggled since, and forces `persist:false`, `fullScreen:false`, `path:''`. Non-persisted keys go through the prop.
- **First listing:** the component fetches the first folder itself (it needs the roots) and hands that listing to the driver as `initial`, so VueFinder's first `list()` does not fetch again. `onListing` reports each listing back for the "Showing the first N items." note, since `GET /api/workspace-dir` caps at 2000 entries.
- **Global stylesheet:** `vuefinder.css` is Tailwind v4 output. Its preflight is scoped to `.vuefinder`, but its layered utilities (`.hidden`, `.flex`, `.disabled`, …) and its `@layer base` `*` border-colour rule reach the whole app once the chunk loads. Unlayered app CSS wins over the layered utilities, so this only matters for an element that uses a utility class name with no rule of its own. The planning audit found one: `ChatPanel.vue`'s `.input-bar` `disabled` class, now removed. The `.fade-*` transition rule also shortens `App.vue`'s startup fade if it runs after the chunk loads. Accepted; re-audit on upgrade.
- **Teleports:** VueFinder teleports its breadcrumb dropdown and context menu to `<body>`. A Reka modal sets `pointer-events:none` on `<body>`, so the component's unscoped style restores `pointer-events:auto` on `body > .vuefinder__themer`.
- **Search is off.** VueFinder 4.10's search modal teleports to `<body>`, outside the Reka focus trap, so its input cannot be typed into.
- **Never pass `contextMenuItems: []`.** VueFinder's folder double-click navigates through the menu's `open` item, so the list is cut to `open` and `refresh`.
- **Touch:** VueFinder opens items on double-click only. Under `(pointer: coarse)` a single file selection opens it.
- **Font:** use `var(--font)`, never `var(--font-sans)`.
- **Folder links:** `isFolderLinkPath` (`lib/filePaths.ts`) makes a relative extensionless or trailing-slash link a `a.file-link` in chat and note markdown. It never claims a dotted last segment, a known extensionless name, a domain-shaped first segment or a dot-only path. Every click goes through `fileViewer.openLink`: a folder-shaped path asks `/api/workspace-dir` once and opens the folder on a 200; anything else takes the same `open()` as before.

### Layout traps

`PaneHeader.vue` owns the shared page-chrome rule: at viewport widths ≥769px,
`.chat-layout.sidebar-open` compacts page-tag headers that have no item-title
slot. Their h2 stays in the accessibility tree using visually hidden CSS,
never `display:none` or an `aria-hidden` ancestor. Actionless headers have no
layout footprint; an actions slot retains a compact trailing toolbar with the
page inset (Tasks' New task), including 44px coarse-pointer targets. Closing
the sidebar restores the full desktop header. Home stays compact with either
sidebar state except in the iOS app, where the native server picker occupies
the center of the bar. `ciaobotNative.serverLabel()` supplies the saved name;
`ciaobot-native-server` refreshes it after a rename. The hidden sidebar slot
absorbs the button injected by older shells. Widths ≤768px keep the existing
mobile grid/lead/Back, with the bell still limited to ≤767px; item titles,
detail actions and automation forms are unchanged. Wrap the entire
ancestor/root/descendant selector in `:global(...)` inside scoped CSS: partial
global selectors can lose their descendants during Vue compilation.

- **Do not use `scrollIntoView` on nested scrollable containers.** iOS Safari can scroll the wrong ancestor. Compute `offsetTop` relative to the scroll container and call `scrollTo({ top, behavior: 'smooth' })` directly. See `scrollToHighlight` / `scrollSidebarToCard` in `ChatPanel.vue`.
- **Flex children with unbreakable content need `min-width: 0`.** Without it, a long unbreakable string (a URL, a model identifier, etc.) forces the flex parent wider than the viewport and breaks horizontal layout.
- **A box that scrolls on one axis scrolls on both.** `overflow-y: auto` computes `overflow-x` to `auto` as well, so a child that reaches past the box (a negative margin, a bleed for focus rings) becomes a sideways pan of the whole box, and `overflow-x: hidden` only hides it: focus, a selection or `scrollLeft` still scroll there. Keep the reach inside the scroller's own padding box, as `.chat-column` does with `--chat-bleed`, and never let it exceed the page gutter.
- **Tap targets** must hit the `--touch: 44px` minimum (declared in `src/styles/app.css`) on every coarse-pointer layout, not only below a viewport breakpoint. Icon-only buttons use `.btn-icon` or another expanded-hit utility. Visually small actions can wrap a 44px hit area around an 18px glyph instead of resizing the glyph. The browser suite measures all visible interactive controls on Home and Chat, not only controls carrying a utility class.
- **`position: fixed` popovers clamp through `lib/popoverAnchor.ts`**, against the *visual* viewport (`lib/viewport.ts`), not `window.innerHeight`. Anything a fixed popover pushes off screen is unreachable, because scrolling does not move it. A popover that focuses an input must also clamp *reactively*, via `useViewportHeight()`: the keyboard opens a moment after the box is placed, and a one-time measurement leaves it stranded behind the keyboard. `CommentComposePopover.vue` is the reference.

Linking a task to an existing chat delegates it without sending a turn.
`taskForChat` resolves the board's `chat_id` even before the chat metadata
refreshes, so status and Approve Done use the normal delegation flow.
Completion leaves the existing conversation open. Only a chat created for
the task is archived automatically.
`linkedTasksForChat` preserves older `linked_chats` references for navigation
and removal. Those references alone never grant approval or archive actions.

## Design system

[DESIGN.md](../DESIGN.md) is the design contract. The production values live in
[`src/styles/app.css`](src/styles/app.css), loaded globally by `App.vue`;
[`workspaceColors.ts`](src/lib/workspaceColors.ts) owns the workspace swatches.
Run `npm run storybook` from `web/` for live token and component examples.
A story demonstrates its fixture; application tests cover connected behavior.

- **Brand mark and wordmark**: `BrandMark.vue` renders the Ciaobot C as inline SVG at 27×27px: the C follows `currentColor` and its two dots use the selected `--accent`. `CiaoMark.vue` shares that vector mark in Settings (static there) and takes an optional `progress` prop (0 resting C, 1 closed ring; geometry in `lib/ciaoRing.ts` also used by the website's home hero). `BrandMark` is a button: hover or focus closes the C into a ring at a slow follow rate and leaving reverses it from wherever it is, reduced motion keeps the static C, and a click hard-refreshes (service workers updated, caches cleared, reload with `_r`). Only the expanded sidebar owns the navigation mark. `PaneHeader.vue` has no mark or `brand` prop; it retains page tags, title/actions slots and mobile controls. A collapsed sidebar or closed phone drawer needs no logo: its toggle or hamburger still opens navigation. `Wordmark.vue` renders the supplied wordmark image (`web/public/brand/`): ink on light themes, off-white on dark ones, switched by the `theme-light` class. It is used by StartupView, UpdateProgressView, LoginView, RestartNotice and QuickEntryView (the `/quick` header).

Shared utility classes (defined globally in `src/styles/app.css`): `.btn-primary`, `.btn-small`, `.btn-icon`, `.btn-chip`, `.badge` (with `--accent|--accent2|--muted|--success|--warn|--error|--dot`), `.page`, `.card`, `.form-grid`, `.form-group`, `.form-actions`, `.hint`, `.checkbox-pill`, `.modal-backdrop`, `.modal-sheet`, `.sr-only`. Modal-like surfaces use `composables/useModalFocus.ts` for initial focus, Tab containment, Escape capture, inert background content, and opener restoration; do not add a second window-level Enter shortcut that can confirm while Cancel is focused.

Prefer the utility classes over re-inventing the same button/badge/card per component.

### Loading placeholders

Mirror the loaded page on first load. Match its top-level blocks (cards,
panels, table rows and rail), containers, padding, header and row heights,
gutters and rail width so the layout stays put when the data arrives.

- Every page needs a layout-matched skeleton from route selection through
  first data. Cover the lazy import and data request separately. Hold each
  response in browser tests and compare desktop and phone with loaded content.
  `ArtifactSkeleton` shares the library's row layout and detail preview geometry.
- Use one `SkeletonLoader` per loading region, with a `role="status"` named
  for what's loading. The shapes are `aria-hidden`; keep the loader's slow
  pulse under reduced motion. Skip the second “Loading…” line or spinner
  for the same read. When content varies, reserve the known page structure.
  On refresh, keep the data already on screen.
- Declare `variant` explicitly: use `rows`, `cards`, `board` or `graph`
  when the generic layout matches. Otherwise pass the page shape to the
  default slot with `variant="custom"`. Reuse the actual layout classes
  (`card`, `set-row-head`, `list-row`, `ov-item`, `chat-row`) and the shared
  `sk-*` primitives in [`app.css`](src/styles/app.css): `sk-line`, `sk-pill`,
  `sk-btn`, `sk-tile`, `sk-dot`, `sk-input` and `sk-block`.
- Put a loading story beside the loaded story and compare them in the
  same viewport. Assert the structure and placement of parts, not just
  their count. [`SkeletonParity.test.ts`](src/components/__tests__/SkeletonParity.test.ts)
  checks explicit variants and representative structures; a story only
  proves its own fixture.

See `SettingsListSkeleton` for the Access form and action row, health and
asset rows, skill sections, sign-in, backup, shared brains, archives and MCP.
`SettingsProvidersSkeleton` mirrors each provider header and defaults, with
OpenCode's inventory in the second row. Memory › Changes mirrors its groups,
rows and rail counts; care proposal review mirrors the detail and decision
footer. `AutomationsListSkeleton` covers automation pages, and
`SidebarListSkeleton` composes grouped `SidebarRow` placeholders with the same
heading bars and project indentation as the loaded sidebar.

## Conventions

- **Assistant links to local deliverables** such as `[Preview](file:///tmp/shot.png)` use the same `a.file-link` and `data-file-path` as relative file links when `renderMarkdown` receives a `chatId`. Only the label appears in chat. The authenticated viewer handles the decoded absolute path on both desktop and phone. No `file:` URL reaches browser navigation. Network authorities and unsupported paths retain the refused-link behavior below.

- **Headless primitives migration.** `ConfirmDialog.vue`, `PromptDialog.vue`, `NewChatPicker.vue`, and `FileViewerModal.vue` use `reka-ui`'s unstyled Dialog primitives for modal semantics, focus trapping, Escape/outside dismissal, and focus restoration while keeping token-based markup, themes, and 44px controls. `CommentComposePopover.vue` keeps its app-specific Teleport, dismissal, and visual-viewport placement, but uses a Reka focus scope so it composes safely inside the file-viewer dialog. `ModelSelector.vue` uses a non-modal Reka Popover (with its searchable listbox kept inside the popover) and delegates fixed collision placement to Reka's Popper, including the triggerless mobile sheet. `ProjectSidebar.vue` uses Reka DropdownMenu roots, items, and submenus: the visible action buttons provide keyboard/touch entry points, while a right-click supplies a virtual pointer reference. The hover-preview read surfaces in `ChatCommentPopover.vue` and `PinnedFilePanel.vue` deliberately use a non-trapping, app-specific `FocusScope` plus measured positioning instead of Popover because hover must not steal focus and a click can pin the surface. The file viewer's internal read-comment popup uses a trapped nested `FocusScope` because it is a dialog-in-dialog with its own Escape and focus-return boundary. These bridges keep hover/pin state, local dismissal, focus return, and visual-viewport clamping; do not replace them with a focus-stealing modal primitive without changing that contract. Use `@vueuse/core` for small browser-state helpers when it removes custom lifecycle code; keep iOS visual-viewport measurement and clamping in `lib/viewport.ts` and `composables/useViewportHeight.ts`. Prefer Reka for new accessible overlays, retain hand-rolled code for app-specific layout or measurement, and do not add Tailwind or a themed UI kit. **A modal drawn inside a pane must put its `DialogOverlay` in a `DialogPortal`**: `.chat-main` declares `container-type: inline-size`, which makes it the containing block for `position: fixed`, so an in-place overlay dims and clips to the pane and leaves the sidebar live under a "modal" (`WebhookTriggers.vue` does this; `PromptDialog`/`ConfirmDialog` get it by living at the app root). Reka unmounts a closed dialog's content, so tests read a portalled dialog through `document`, never through `wrapper`.
- One Vue SFC per pane. Keep `<script setup lang="ts">`, template, scoped `<style>`.
- **Webhook triggers live in Automations**, not in a top-level inbox (#1034). `stores/webhooks.ts` owns one workspace's triggers through the same B4 load contract as `taskBoard` (`loadedWorkspace`, `loading`, `loadError`, `error`, a `requestSeq` read ticket and a `writeSeq` write ticket), and every write presents the `revision` the row was read at — a stale write is the server's 409 with the rows intact. **`mode`, `project_id` and `input_policy` are create-only**; `PATCH` accepts `name`, `instructions` and `enabled` and nothing else. **The store never holds a secret**: `create` and `rotate` return the one-time secret to their caller and no field keeps it, because `WebhookTriggers.vue` is the only surface allowed to show it, once. The receiver recipe (`lib/webhooks.ts`) carries the trigger's real id and a `<secret>` placeholder, never a credential — a recipe that outlived the copy button is not a place to keep one. The section is the Automations *Webhooks* page (`/automations/webhooks`), drawn without waiting on the automation list. The row, heading and section classes come from `components/overviewSections.css`, which the Automations pages and the section pull in with `<style scoped src>`.
- Load states are separate states. A list that fetches (the Memory Map, the task board) must distinguish first-load in flight, first-load failure (inline error + Retry, never an empty-state claim), a failed refresh over existing rows (keep the rows, mark them stale, offer Retry), a filter hiding a non-empty set (offer to clear filters), and a genuinely empty set. Never derive "there is nothing here" from a filtered array alone — a failed or pending GET would then read as a cleared queue. Load errors live in their own store slot (`loadError`), apart from action errors (`error`), so a list refresh cannot clear an unread accept/dismiss failure. `useTaskStore` exposes the same contract for schedules through `scheduleLoading`, `scheduleLoadError`, and `schedulesLoaded`; Home, Project, and Automations consume that shared truth rather than maintaining competing local interpretations. The workspace task board's store is `taskBoard`, deliberately not a second half of `tasks`: schedules are automations the engine runs, task records are the user's own, and every write in the board presents the `revision` it read so a stale edit is the server's 409 with the rows intact rather than a lost update. Its pure half — column bucketing, ordering, the filters, and the `/api/tasks*` error envelope — is in `lib/taskBoard.ts`.
- Store reads are computed state, not setup-store functions: Pinia exposes returned functions as actions, and invoking one activates that store's Pinia. A scroll or render path that only reads state must use a computed value (for example, per-chat pagination maps), while operations that mutate state or perform I/O remain actions.
- `HomeIntake.vue` preserves unsent text per workspace above notices and chat attention. Above 940px of pane width, Pinned and At a glance share one Home sidebar card. Neither section collapses; the preview switch changes the pin layout and Add stays available. `HomeReviewSummary.vue` keeps Workspace care, review, Memory and Today’s usage together below Pinned. At 940px or less the single sidebar stacks below chats. On phones Pinned is hidden and pinned chats return to ordinary recents, while At a glance stays open.
- **Today.** Home and Usage share the `/api/stats` request and Today row normalization in `lib/usageToday.ts`. Home requests the 30-day range for averages. Keep historical breakdowns and charts in `lib/usageStats.ts` so they load with Usage.
- **Home archive progress.** The review footer counts local archive requests through Memory Queue capture. The `chat_archived` event confirms the transcript before capture finishes. A successful response refreshes captured activity and leaves a four-second confirmation in the workspace, even if Home mounts after the response.
- **A memory pass is not a chat row.** `lib/memoryInsights.ts` joins each archive and its legacy pass once in `memoryInsightRows`. Active passes share the archive count. Only passes needing attention appear individually in `HomeRecentChats.vue` under `memory insights`, where the owner can open the pass and answer. `ChatPanel.vue` names the source conversation and links the archived transcript. The store filters declared passes out of `activeChatsAll`, `projectChats`, `totalUnread`, the sidebar and every schedule target.
  - `lib/memoryPass.ts` stays the only reader of the `memory_pass` helper kind, with the Memory project kind as the fallback for a helper that failed closed. The fallback is deliberately visible in `activeChatsAll` and `projectChats`: it has no memory-insight row, so its ordinary chat row is the only way back to its pending question. It is silent on every notification surface — toasts, the notification inbox, the bell and OS badge, the menu bar, `projectNeedsInput` and unread — even when blocked. The project kind is the app's own signal, so the engine keeps it to passes only: the Memory project holds the engine's own passes and nothing else, the create route refuses a client-supplied `memory_pass` helper, and the schedule and webhook pickers do not offer it as a target. A routine bound to it (or to a pass) is refused with a message that names the reason, and an existing one can still be paused or retargeted.
- **Code mode is the project's mark.** `CodeMark.vue` draws the decorative `›_` after a project's name (sidebar tree, project page title and `TitleRail` item via `RailItem.codeTitle`, Home's project chip and the project line of a Home chat row) when `inCodeMode(project.repo)` holds; `projectCodeTitle` (*Linked to a repository: <name>*) is the accessible text each owner adds, in its name, label or tooltip. Chat rows carry no mark; `chatCodeFacts` (branch and worktree) rides the sidebar row's title only.
- Project, Memory, and file rows are native buttons or links whenever they perform work. Context menus use `role="menu"` / `role="menuitem"`, open focus on the first action, support Arrow/Home/End/Escape, and restore the trigger. Pointer-only rows and right-click-only actions are not acceptable.
- **Loop wake cards.** `lib/injectedPrompt.ts` draws a chat-owned loop's wake (origin `loop`) from the header `ciao/loop_wake.py` writes; a header it does not recognise is a plain bubble, never a throw. The card links the Automations *Loops* page rather than one entry, because a loop is not stamped onto its chat.
- Markdown rendering goes through `lib/safeMarkdown.ts` (DOMPurify + marked + highlight.js). Never `v-html` raw user content. User chat bubbles use `renderUserMarkdown`, which escapes raw HTML (except the comment-context tags) so typed text shows as typed; assistant output uses `renderMarkdown`. `ChatPanel` passes `fileMentionTargets` only from the final reply bubble (`renderAssistantMarkdown`); no other surface opts in. A message that names a conversation the reader knows links to it under its human title (`lib/chatLinks.ts`): a bare id or the app's own `@chat/<id>` mention is linked, only for an id in the reader's own openable chat list, the raw id stays in the tooltip and in `data-chat-id`, and the label is built as text, so a title can never become markup. An image an assistant message embeds by workspace-relative path (`![shot](memory-vault/x.png)`) is served from `/api/workspace-image?path=…&chat_id=…`, which anchors the relative path to that chat's agent and vault roots (exact match, no fuzzy walk, so a message of made-up paths costs no directory walks; it anchors, it does not sandbox); left as written, the src resolved against the `/chat/...` route and loaded the app shell, a broken image. `ChatPanel` passes `{ chatId }` to `renderMarkdown` for it; web URLs and root paths (`/api/images/...`) stay as written.
- **After sanitization an anchor has a target or it is not an anchor.** The sanitizer drops a `file:`, `javascript:` or `data:` href, and the anchor used to survive it: still painted with the accent colour and an underline, still swallowing the click, pointing nowhere. `lib/safeMarkdown.ts` now renders such a link as inert text — a `<span class="markdown-dead-link">`, never an `<a>` — with the label and its inline formatting intact, and a file path kept visible as copyable text (a network path keeps its authority: `file://server/share` reads `//server/share`). The sanitizer's own URI policy decides (`DOMPurify.isValidAttribute`), so the two cannot drift apart, and the policy is not widened. One exception to the inert text: a local file path, in a surface that opted in and on the engine's own machine. A pane opts in by passing `{ openLocal: true }` to `renderMarkdown`/`renderUserMarkdown` (the chat bubbles in `ChatPanel`) or `renderVaultMarkdown(..., true)` (the file viewer and the pinned-file panel), and it may only ever opt in if its click chain acts on the button — the delegated `handleOpenLocalFileClick` handler. There the dead link becomes a real `<button class="markdown-dead-link--openable" data-local-path="...">` (the label and the visible, copyable path), and the handler asks the engine to open that path with the OS default application through `POST /api/workspace-open` (`lib/openWorkspaceFile.ts`). Every other markdown surface (`TaskNoteFeed`, `TaskWorkspaceSurface`, …) renders the dead local link as inert copyable text, because a clickable-looking control whose click goes nowhere is the very defect this bullet fixes. Off the engine's own machine — a phone or another computer on the LAN — the button is not rendered either, and the link stays inert text, because `/api/workspace-open` is loopback-gated on the TCP peer. `file://` navigation still never happens: there is no anchor left, and the engine request carries only the path. The neutralising pass runs last, after `linkifyHtml`, because that pass skips the content of an anchor and a dead link's label must not be turned into a workspace file link; it walks anchors only, so the openable button is left alone. This holds for `renderMarkdown`, `renderUserMarkdown` and `renderFileMarkdown` alike.
- **A link into the app navigates in place.** `lib/appLinks.ts` is the one allowlist: `/`, `/tasks`, `/schedules`, `/automations`, `/automations/loops`, `/automations/webhooks`, `/memory` and its map/categories/unsure/skills/changes sections, `/settings`, `/settings/home` and the tabs in `SETTINGS_NAV`, the documented anchors (`#install-app`, `/settings/providers#chat-providers`, `/settings/workspace#new-workspace`), one task record by its full 32-hex id, and one conversation by its own id (`/chat/chat-0123abcd`, the shape the engine mints). Renderers leave those anchors without `target="_blank"`, and the delegated handlers (`ChatPanel`, `PinnedFilePanel`, `FileViewerModal`) push the route in the same window, so Back and an unsent draft survive. A plain click on a task address (`/tasks/<id>`) from a chat, a pinned file, the file viewer or the delegated-chat note opens that task's full editor over the current view through `ItemPeekHost.vue` and `stores/itemPeek.ts`, with no URL change and one history entry at the same address (`useOverlayBackEntry`), so Back closes it through the same save; on `/tasks` routes, and for a task already open on the board, it pushes as before. The overlay is the board's own editor: a close, a route change or a workspace switch awaits `requestClose()`, so a blank title, a refused or incomplete save, or a busy nested sheet cancels the action and leaves the draft on screen. `parseTaskHref` and `isPlainLeftClick` in `lib/appLinks.ts` are the shared parse and modifier check. Modified clicks and the middle button stay the browser's (new tab/window), and a dirty dialog's refused close cancels the navigation. Every other href — an unknown path, an extra query, a different hash, `/api`, `/ws`, a protocol-relative or external URL — stays an ordinary link in a new tab. File links are separate: opening a file still goes through `data-file-path` to the viewer, not through a page address.
- **Memory → Queue keeps the review sources distinct.** Unsure reads and acts on the active workspace's `Workspace/Unsure.md` through `/api/memory/unsure`; unticked lines are waiting and ticked lines remain **Approved, not saved yet** until Care applies them. A durable unresolved conflict can be discussion-only, without an Approve action. Proposals lists the four supported open proposal-file kinds through `/api/memory/proposals`, withholding credentials and warning when reads are incomplete. Approval pins the proposal and sends the request once the chat opens. Reject and Undo use `/api/memory/proposal-decision` with the exact file revision and identity; Undo requires the bounded process-local receipt. Engine decisions take a lock, but external writers do not, so the final check and rename are not an atomic compare-and-swap. The sidebar counts waiting findings, unbound open questions and actionable proposals in this workspace. Captured activity has its own review controls and uses `/api/memory/managed-queue`. `/memory/unsure`, `/memory/skills` and `/proposals` redirect to Queue with their query and fragment. Exact `/memory/review` links to original 1.10 records are read-only; bookmarks without a proposal key go to Queue.
- **Workspace care is a read of one file.** `stores/careReport.ts` reads `GET /api/care-report?workspace=` (the engine's parse of `Workspace/Care-Report.md`; `running` is the care schedule's own `last_status`). At a glance (`HomeReviewSummary.vue`) carries one line at every pane width, except after a clean run, and opens `MemoryCarePanel.vue` at `/memory/care`. The Memory sidebar always links there. `MemoryCareRail.vue` holds the run's dates and actions. Both Home and the report page use `reviewReport`: if the active workspace's Unsure read confirms zero waiting, the old Unsure reminder drops out of the open items while the stored report and its run results stay intact. A positive live count appears on **Open Unsure**; an unknown or failed read cannot resolve the reminder. `openNeeds` also drops proposals reported as `applied` or `rejected`.
  - While a run is in progress, `careReportIsFromThisRun` compares `modified_at` to `running.since`. An older report, or one without a readable timestamp, shows only the running header, a dashed progress bar, *Care is starting…* and `careLastRunWords` (*Previous run: …*); Home says *Care is running*. The report is re-read when the care schedule row changes and every 15 seconds while a run is active and a surface is mounted. The running arc in `CareGlyph.vue` respects reduced motion and is tested in Chromium and WebKit.
  - **Run care again** uses `POST /api/schedule-run/<schedule.id>`. **Decide in a chat** pins the named note, **Fix with a chat** pins the report for an item or step, and **Optimize** pins the guide. `startFileDiscussion` resolves viewer paths through `GET /api/workspace-file-path` before pinning; unsupported file types open unpinned. `careNeedChatTitle` uses the step name or the first six plain words, capped at 60 characters. **See details** opens the viewer at the item’s report section and `FileViewerModal` marks and scrolls to the matching heading (`lib/markdownHeadings.ts`).
  - Care actions pass the row’s `care_key` to `POST /api/projects/<id>/chats` in the workspace’s General project. Like task-board delegations, they omit `mode` so the engine applies the workspace default for the selected provider. Only the creator sends the first question, quoting report text as data and excluding staged comments and attachments. File viewer discussions still start as drafts. A `chat_id` replaces the action with **Open chat**. A failed pin or navigation leaves the unsent question as an editable draft on this device. Reopening preserves the pin and never sends again. The panel refreshes after creation or a conflict (409), on return, when chats are archived or removed, and when `schedules_changed` replaces the schedule list, including rechecks that leave daily timestamps unchanged.
  - `needAction` routes an exact `Workspace/Proposals/<slug>.md` to **Review proposal**, `Workspace/Unsure.md` to **Open Unsure**, `AGENTS.md` to **Optimize**, and other vault notes to **Open note**. The report itself uses **See details**. Queue can also read an exact settled proposal through its confined reader. Steps and Notes use native `<details>`; Steps opens by default during a run or when a run stopped and nothing needs a decision. The browser session saves the user's choices as `ciao.care.stepsOpen` and `ciao.care.notesOpen`.
- **Changes is a read, and its Undo is a chat.** `stores/changes.ts` reads `GET /api/memory/changes?workspace=` (`ciao/changes_feed.py`: the undo log `Workspace/Memory-Consolidations.md`, the last care report's finished steps, `skill-edit` proposals and the memory passes that finished) for the active workspace; `MemoryChangesPanel.vue` at `/memory/changes` shows it grouped by the last care run and by day, newest first, with an All / Memory / Notes / Tasks / Skills filter (buttons with `aria-pressed`), and `MemoryChangesRail.vue` is its *This week* window in the shared `DockedWindow.vue`. All wording is in `lib/changesFeed.ts` (pure, tested against `lib/changesFeedFixture.ts`, which the stories and `e2e/specs/memory-changes.spec.ts` reuse): an undo-log entry reads *Replaced or removed “…” in <note or region>* (the log does not say which, so the sentence does not guess; *Merged …* when its reason says so), with who did it (*Workspace care · <step>*, *Memory pass for “<archived chat>”*, *A chat, with you*) and the reason as its source line; a care step is its own evidence line; a skill suggestion still waiting has **Review** (`canReviewSuggestion` in `lib/changesFeed` requires a `draft`/`ready` status and an `isProposalPath` path from `lib/careReport`, so an applied, rejected or path-less one has no button), which opens that proposal in Queue (`/memory/queue?section=skills&proposal=<path>`). The Queue can read one exact proposal outside the list cap, without substituting another row. Old Care proposal links redirect there with their query and fragment; a processed chat reads *Read the archived chat “…” for memory*. Source strings are rendered as text. **Undo** shows only where the log holds the original text and writes nothing: it is `startFileDiscussion` with the note pinned (the workspace guide from `fetchWorkspaceGuide` for a region line, the undo log itself when the entry names no note that is there now, and the draft then asks to find where the text belongs first) and `undoSeed` as the unsent draft; the button's accessible name is clipped to 80 characters by `clipLabel`, the entry fenced as quoted data, asking to see the change first and to log what the restore replaces. User-confirmed Queue notes appear from committed receipts, separately from automatic Care or memory-pass activity. These receipts are not undoable and do not cover other additions or historical activity; matching current bytes do not prove file identity. The care card's line under its summary (`careRunWords`, *Changed 2 lines · 1 skill suggestion*, or *No lines replaced or removed*, with **See changes →**) shows only when the feed's `care_run.at` equals the report's `modified_at` and the report is this run's. Reject, Undo and a care-schedule completion force a new read instead of joining the pre-write one. An unreadable or tail-only undo log is named rather than shown as a confirmed zero.
- **At a glance links to Memory Queue and Changes.** `HomeMemoryGlance.vue` shows waiting Unsure items, open questions and actionable proposals. Unreviewed captures stay in Memory → Captured activity, even when paginated. They add no count, row or divider on Home. The link opens the unified Queue. `homeQueue.ts` requests `summary=1` and follows empty receipt batches until a proposal or the end, marking lower bounds with `+`. Questions and older engines’ full-detail responses retain the three-page limit. Questions already counted in Unsure are excluded. Changes uses the feed's `today` and engine date. Both rows refresh on mount and workspace changes, keep independent live regions, show read failures and disappear when empty.
- Chat Markdown tables use the renderer's `.markdown-table-scroll` region so compact tables shrink-wrap and wide tables scroll independently at narrow widths. Keep the region keyboard focusable and preserve readable key columns.
- DOM manipulation that needs to bypass Vue's scoped attribute (e.g. inline highlight spans inserted into rendered markdown) uses `:deep(...)` in the scoped stylesheet.
- **`ChatPanel.vue` ownership boundary.** The panel is being split in
  behaviour-preserving steps; put new work on the right side of the line.
  `composables/useChatComposer.ts` owns the composer — the draft and its
  synchronous persistence, prompt-history recall, caret insertion and chat
  uploads. `composables/useComposerInputs.ts` shares textarea auto-sizing,
  progress tracking and attachment inputs with Home (paste, drop, the native desktop drop
  grant, the file picker, and *Use in place*: `lib/nativeDrop.ts` reads the
  host from the Mac app's `ciaobotNativeDrop` handler, asks it for a grant
  and picks the drop zone from the drop's coordinates). These composables import no store and register no
  component mount hook: ids arrive as getters, the store arrives as the
  `ComposerAttachmentStore` interface, and `fetch` is injectable, so
  `composables/useChatComposer.test.ts` exercises all of it without mounting
  anything. Uploads go through `lib/chatAttachments.ts::postFormWithProgress` (XHR, for upload progress), injectable as `postForm`; `uploads` is the in-flight list `ComposerUploadProgress.vue` renders, and Send is disabled while it is non-empty. Image batches transfer concurrently and stage in selection order per chat. `imageChips` keeps each selection's key through confirmation, independent of its `Image N` label and server reference. File and image chips fill from left to right in chat, Home and Quick Entry. Each thumbnail shows its batch's measured progress. Queued and unconfirmed rows split the composed text back into those same chips (`lib/queuedMessage.ts`): image pills with round thumbnails, chat and file comment chips, file chips and the typed text, never square thumbnails or raw comment/attachment markup. `ChatTurnActivity.vue` owns the rendering of one completed turn's
  `Activity` disclosure and owns no state — open/closed, the thinking
  preference and the markdown renderer are props, and every action is an emit.
  `ChatPanel` keeps the send path, the @-mention picker, the trace
  open/closed map, the memoised markdown cache, scroll anchoring and
  the live streaming trace. The slash-command list is shared with Home:
  `composables/useSlashCommands.ts` owns its state and text surgery.
  Chat scopes `/api/commands` by pane chat ID; Home and quick entry use the
  selected linked project ID. Reload on provider, workspace, project or link
  changes, clearing old matches immediately and ignoring late responses.
  Selection inserts `/name` at the caret and preserves following punctuation.
  Chat, Home and quick entry scroll the highlighted option inside the picker
  when arrow keys wrap. The engine reads the linked skill on send, skipping
  quoted references and code.
  `SlashCommandPicker.vue` renders it, and `components/slashCommands.css`
  (scoped `src`, because the @-mention picker also uses those classes) styles
  it. Trace CSS lives in `components/chatTrace.css` and
  is pulled into both components with `<style scoped src>`; scoped rules in a
  parent do not reach a child's subtree, so moving markup into a component
  without moving its styles silently unstyles it.
- **Native file drops.** The Mac app on its own engine offers **Attach a copy**
  and **Use in place**. Copy is the default outside an explicit zone; folders
  only work in place. Drop zones show the result before the drop and do not
  intercept page input. One paperclip **Attach** button in the composer opens a
  menu with both choices: **Attach a copy** uploads, and **Use in place** opens
  the app's picker for the same path action without drag. A browser or an app
  connected to another host offers copy only, with the paperclip opening its
  file picker directly; the [native bridge](../mac/docs/reference.md) and
  [remote boundary](../docs/REMOTE_BOUNDARY.md) own the path grant.
  The validated paths are inserted as editable text at the selection in the
  original draft; a successful insertion raises no toast, and
  the credentials-folder warning still does. Reading an outside path still
  follows the chat's permission mode; use the specific secrets-folder notice
  for known credential folders.
  Home and chat render the same composer surface, attachment menu, file chips
  and drop zones. On Home and Quick Entry, attaching a copy creates a chat
  without opening it and starts uploading immediately. The workspace draft
  keeps the references by item id. Send waits for pending uploads and reuses
  them. Changing project or model requires a new chat and new references.
  If an attachment fails, Home opens the chat with the text still unsent.
- **Transcript render cost.** The dominant superlinear term in transcript
  rendering is gone, and `lib/renderScaling.test.ts` keeps it gone by counting
  work rather than timing it: `knownPathRulesBuildCount()` says how often the
  rules were actually computed, and rendering a 200-message transcript must
  compute them exactly once. A duration would depend on the machine and on
  what else the suite is running; this number does not. **A smaller
  superlinear term remains and is not guarded:** `knownPathMatches` still
  scans every rule for every text span, so cost still carries an
  O(paths x spans) factor and the path list still grows with the transcript.
  Removing it needs a real algorithm change — a trie, or one alternation
  regex — not another cache, so it was left out rather than half-done. The
  trap this section guards is `lib/filePaths.ts`: `renderMarkdown` linkifies known file paths, and
  the known-path list grows with the transcript. Rules derived from that list
  are memoised on the array's identity and built once per `linkifyHtml` call
  rather than once per text span — before #501 a 5x longer transcript cost ~85x
  the time. Two consequences for anyone touching that file: hand
  `buildKnownPathRules` a **new** array when the path set changes (mutating one
  in place is the shape the identity cache cannot see — `ChatPanel`'s
  `knownFilePaths` computed already does this), and keep rule-building out of
  any per-span or per-message loop.
- **`stores/projects.ts` ownership boundary.** The store is being split in
  behaviour-preserving steps; put new work on the right side of the line.
  `stores/chatAnnotations.ts` owns everything the user stages against the *next*
  message plus the notes and pins anchored to a file: the per-chat pending-image,
  pending-file-comment and pending-chat-comment buckets, the durable per-file
  comment store, and the seven `localStorage`
  keys behind them (`ciao-pending-images`, `ciao-pending-files`, `ciao-pending-comments`,
  `ciao-pending-chat-comments`, `ciao-file-comments`, `ciao-pinned-files`,
  `ciao-dismissed-auto-pins`). Staged files go out as a trailing `Attached files:` block (`composeAttachmentBlock`); user bubbles split it back into chips with `splitAttachmentBlock`, which reads both the `ciao-drop:` token form and the engine-expanded path form. **Chat pins are server-owned** (#1119): a chat's
  pinned file lives on the engine (`ChatInfo.pinned_file_path` /
  `dismissed_pin_paths` / `pin_revision`), is hydrated from chat payloads, the
  `chat_pin_changed` event and the `/ws/events` snapshot's `chat_pins`, and is
  mutated only through `PATCH /api/chats/{id}` `{pin:{path,expected_revision}}`.
  The browser never reads or writes a chat id from the two pin keys — those hold
  only legacy *project* pins, which the app no longer shows, and are pruned of
  any chat id a pre-#1119 build left behind. Manual chat pin/unpin awaits the acknowledged
  server state (a 409 adopts the server's truth and surfaces an error, no retry),
  and a per-chat pending flag disables the control while the write is in flight.
  It also composes an outgoing message from that
  material (`prepareMessage`) and clears it once sent
  (`consumePreparedAttachments`) — the send itself stays in the store. It is a
  plain `create*` factory, **not** a second Pinia store: `useProjectStore` calls
  it once in its setup and spreads the result, so the refs it hands over are the
  same refs it mutates and `store.pendingComments` behaves exactly as before. A
  second `defineStore` would have put a proxy and a second `$state` in between.
  `stores/chatAnnotations.test.ts` drives it with a bare `ref` for the active
  chat — no Pinia, no mount.
  **Needs-you actions are engine-owned and transient** (`ChatInfo.actions`, `chat_actions_changed`, the snapshot's `chat_actions`, kept in `stores/projects.ts`'s `chatActions` under the same read-start watermark and clock as the chat reads; `startChatAction`/`dismissChatAction`/`continueChatAction`; a 409 adopts the engine's list). ChatPanel renders every action in the bounded keyed `NeedsYouStack.vue`, and any held action counts as attention along with failed turns, questions, permission and task blockers. When a card appears or changes state the stack scrolls itself (never the page, never the focus) to that card's `data-needs-you-primary` element, else its `.needs-you-btn--primary`; the device code carries the marker. `NeedsYouCard.vue` owns Not now and Continue, a per-kind body in `components/needs-you/` owns the primary control, and `lib/chatActions.ts` owns the copy (`actionCopy` returns null for a kind with no UI yet, and such actions are not shown).

  **Running background shells are engine-owned too** (`chat_shells` and the snapshot's sparse, complete `running_shells` map, kept in `stores/projects.ts`'s `runningShells`, read with `chatRunningShells`). It is the one per-chat source: `ChatSignals.vue` draws the run glyph from it, a collapsed project in the sidebar adds the run glyph when one of its chats runs shells, Home and the chat switcher use `chatIsRunning` (streaming, shells or tracked subagents), and the lazy chat composer's `composerRunningWork` drops shell rows when it is 0. A reply can be unread while a shell runs. The switcher includes it in both filters and shows it once in All. Attention (`chatFailed`, needs-you, notification counts) still reads `chatIsWorking`, which is streaming only.

  **Silent turns are engine-owned** (`chat_stalled` and the snapshot's sparse, complete `stalled` map, kept in `stalledTurns`, read with `chatStalled`, which also requires a live stream). They count as needs-you and not as working in project rollups. `lib/continueStalledChat.ts` (loaded with the cards) posts the stop, then the prompt, so it also works for chats that are not open.

  **Native subagents use live-session counts** for activity: `chat_agents` and the sparse complete `running_agents` snapshot populate `runningAgents`. Home and the sidebar show the owning chat while the provider tracks children. The composer keeps named calls from the current foreground trace and uses anonymous rows for the remaining count; it never substitutes names from history. A provider settle or disconnect clears tracked activity. An idle foreground with tracked work gets a quiet background line; Send, Queue, Stop and attention still follow the foreground stream.

  Pure logic the store hands over whole lives in `lib/`, Vue-free and directly
  testable: `lib/chatHistory.ts` (history normalising, server-row mapping, turn
  grouping, metadata merge, superseded live-tail pruning, tool icons),
  `lib/chatQuestions.ts` (AskUserQuestion and capability-question parsing plus
  the picker signature), `lib/chatWs.ts` (per-chat reconnect policy) and
  `lib/safeList.ts`. The three names that used to be exported from
  `stores/projects.ts` itself — `shouldReconnectActiveChatOnStreamingStarted`,
  `chatWsReconnectDelayMs` and
  `setListIndex` — are re-exported from there, so importers do not move.

  Structured AskUserQuestion forms keep their header and answer actions fixed
  while a named, keyboard-scrollable details region owns long question content.
  Their 60dvh cap yields to the available flex height when a short pane and
  enlarged composer content need more room; if they cannot fit together, the
  chat column scrolls so the controls and composer remain independently reachable.
  The `narrow-viewport.spec.ts` browser tests measure footer visibility, hit
  targets, scroll-body room, font scaling and keyboard focus in real layout.
  The store keeps chats, projects and workspaces, message history and its
  reconciliation, every socket (per-chat and `/ws/events`) with its event
  handlers, unread and attention counts, the send path with its queue, deferred
  and unacked sends, the streaming timeline, toasts and package status.
- **The route contract: Home is unselected.** Reaching Home (`/` or a bare
  `/chat`) shows Home alone — no conversation, no pinned file — whatever was
  selected before it (#1116). `ChatLayout.vue` reconciles the store against the
  *path* (not only `params.chatId`, which is undefined on both sides of a
  secondary-page → `/` move), and calls `store.clearActiveChatView()` there.
  Secondary pages (Settings, Automations, Tasks, Memory, a project) still keep
  the selection underneath them, so a chat left for Automations is waiting when
  you come back; only the bare Home route clears it. Two rules follow:
  **Home navigation is a view change, not a deletion** — the chat, its
  composer draft, its staged attachments, its pin and any running turn survive,
  and the conversation stays in the list. `clearActiveChatView()` is therefore
  deliberately non-destructive (it detaches the selected chat's socket and clears
  the id; the global `/ws/events` awareness socket stays connected), while
  `closeChat()` keeps the destructive policy and remains the only path that
  deletes an empty draft. An explicit Close (or Escape on a chat route) is a
  request to discard that draft; clicking Home is not. **The pinned pane is
  scoped to the route on screen** (`activePinKey` in `ChatLayout.vue`): the chat
  id on a chat route, the project id on a project route, no key at all on Home,
  so Home can never render a retained chat's pinned page for even one frame, and
  reopening a conversation brings back *that* conversation's pin. **On a narrow
  device the same server-owned pin is a compact in-chat opener** (`.narrow-pin-opener`
  in `ChatLayout.vue`): a named, keyboard/touch-reachable button that opens the
  existing viewer, never a forced split pane or an auto-opened modal. It opens
  every kind the tile shows: an image pin goes through `openImage`
  (`fileViewer.openSharedPin`), since the text route refuses images with 415. A
  remote unpin removes the opener and, if its clean shared-pin preview is open,
  closes that preview — a separately opened viewer or a dirty edit is left
  untouched. Closing that preview with its × is an unpin (#1119), the same as the
  opener's own ×; Back only leaves it.
- **Workspace (`/settings/workspace`).** The first item of the
  workspace rail group is the page for `projectStore.activeWorkspace`:
  `SettingsWorkspaceOverview.vue` draws General (name, accent and archive),
  Chats & models (`#settings-chats-and-models`) or Shared brains
  (`#settings-shared-brains`). One Save changes / Discard row follows the
  active page for pending workspace edits. Shared brain actions keep their
  own confirmation and persistence. The
  editor state is not in the component: `composables/useWorkspaceAdmin.ts` owns
  the registry forms, drafts, save, archive and restore, `SettingsView.vue` calls
  it once and `provide`s it (`WORKSPACE_ADMIN_KEY`), and the Overview `inject`s
  it, so the Overview cards, Providers trim card and the All workspaces card share one load. `SettingsAllWorkspaces.vue` renders the saved registry on `/settings/workspace#settings-all-workspaces`, independent of the active draft. Registry changes refresh a clean draft; a dirty draft is kept and may be saved after a successful refresh confirms its baseline is unchanged. A changed baseline requires discard and refresh; pending or failed reads keep saving blocked. Providers and Overview report workspace load failures with a retry action while keeping any draft visible. If the active workspace disappears from the registry, its unsaved draft is shown separately for copying, never applied to the replacement workspace; it remains in memory only while Settings stays open. A workspace switch
  drops the previous draft; one started from the UI while the draft is dirty
  asks first through `projectStore.setWorkspaceSwitchGuard`.
  `SettingsWorkspaceModels.vue` (Chats and models) edits the same form: the
  default provider switch and, for the selected provider, the workspace's
  `provider_overrides` (model, thinking, permission mode, session insights
  model). It loads the engine defaults itself (`/api/settings/routines`,
  `/api/models`) and builds its option lists with
  `composables/useProviderChoices.ts` (shared with the Providers page). The
  first option of every field is `Engine default (<value>)`, and an empty
  choice deletes the override. All edits go through
  `lib/workspaceOverrides.ts` (`normalizeOverrides`, `setOverride`) so
  `JSON.stringify(form)` stays a stable dirty check;
  `effectiveWorkspaceDefaultModel` feeds the schedule forms' "Inherit" label.
- **`SettingsView.vue` ownership boundary.** Settings is being split the same
  way, one section at a time, into `components/settings/`. Keep device-specific
  entries consistent between the navigation and the rendered controls.
  In Ciaobot for Mac, the connected menu bar’s **Settings…** opens
  `/settings/advanced#settings-this-mac`. `ChatLayout` registers `ciaobot-open-mac-settings`
  and sends `{op: 'settingsNavigation', on: true}` through `ciaobotAppSettings`
  while mounted (`false` on teardown). Vue Router handles the event so unsaved
  edits retain their normal navigation guards. **This Mac** offers Start at sign-in, Show in
  menu bar and optional device preferences. **Keyboard shortcuts** opens
  with **New chat from anywhere** when the native `newChatShortcut` block
  is present. A trusted button click sends `setNewChatShortcut` with the
  native choice ID. In-app bindings and reset still use the shared keyboard
  preferences. Each optional boolean in the
  `ciaobotAppSettings` snapshot adds its own switch: `keepAwake` (`setKeepAwake`)
  prevents idle sleep while the app runs, including on battery, without changing
  display sleep, lid or manual sleep behavior. `hideDockIcon` (`setHideDockIcon`)
  hides the Dock icon only with the window closed and the menu bar icon visible.
  Missing or malformed values hide only the corresponding row.
  **Widget workspace** uses the native `widgetWorkspace.choices` when nonempty.
  A trusted click sends `{op: 'setWidgetWorkspace', name}` with the exact name
  or `null` for **Follow Ciaobot**. A saved selection missing from the list
  shows as unavailable until the user picks another workspace or follows the app.
  On a phone (`isPhone()` in `lib/pwaPlatform.ts`: iPhone or Android phone,
  not iPad), Settings hides Keyboard shortcuts and Start at sign-in, and the
  Devices pairing card shows the address to add instead of its QR code.
  The Appearance card holds Theme and Font size rows in `SettingsView.vue`, and
  `settings/SettingsAppearance.vue` (Colour theme with `settings/ThemeEditorDialog.vue` for a person's own themes, which also hold the body font and text contrast; `lib/colorThemes.ts` is the catalogue of named palettes, each with a dark and a light side and one ink per kind of information, it turns a person's theme into a full readable palette, and its test holds every palette to AA text; `lib/contrast.ts` holds the WCAG maths and refuses unreadable pairs). Appearance is engine-wide:
  `composables/useAppearanceSettings.ts` mirrors `/api/settings/appearance`, applies
  it through `lib/appearance.ts`, and keeps `ciao-theme`, `ciao-font-scale` and
  `ciao-appearance` as paint caches only. Devices holds phone pairing
  (`#other-devices`) and the Password card (`#password`); there is no
  bind-address card, because the engine always listens on every interface.
  Server retains `/settings/advanced` for bookmarks. It holds host startup,
  restart, the Ciaobot folder and Developer (source checkout and, on editable
  installations, sync or snapshot). System also holds Workspace health and Backup.
  The workspace switcher menu ends with Workspace settings and New workspace. The workspace
  order is the server registry's list order: Settings → Manage workspaces reorders it with
  `store.reorderWorkspaces` (optimistic, rolled back on failure, `moveName` and
  `moveAnnouncement` in `lib/workspaceOrder.ts`; with no workspace named `personal` the main workspace is pinned first), and every list, the switcher and the
  1-9 shortcuts read `store.workspaceOptions` in that order. Providers includes both
  provider connections and the active workspace's context trimming in Claude Code’s collapsed Advanced menu.
  Connections (MCP) shows one button per installed agent
  (`ProviderMcpButton.vue`). The button is labelled "Open MCP settings in {cli}"
  and starts that agent's CLI (`mcp_command`) in the in-app terminal via
  `composables/useRunInTerminal.ts`, then types `mcp_slash` (`/mcp`, or `/mcps` for OpenCode) once the CLI
  has drawn and gone quiet; the follow-up is never sent before the first output,
  and it is abandoned when the session ends or the wait reaches 8 s with no output.
  It falls back to a copy of the launch command when the terminal is not ready. *Ask Ciao to add one* still starts a chat titled "Add an MCP server".
  Changes apply to new chats; a running chat loads them after `chat {action:'reload'}`.
  The page does not read MCP servers or turn them on or off. The Providers tab
  instead shows generic sign-in commands for the user to copy or type
  manually, and opens the selected workspace's browser terminal without
  sending sign-in input. See [Provider verification](#provider-verification).
  A release-tested CLI update is a separate, explicit action: from Home or
  Settings → Providers, `ProviderUpdateButton` verifies the provider again,
  opens a fresh workspace shell through the browser terminal's normal grant
  flow and sends only the verified update line with Enter. The operator sees
  the updater's output. Closing the pane rechecks the installed version.
  If launch fails the action does not copy a command or retry the update.
  Chat details has no MCP control: its Skills and MCP list shows what the chat
  used (tool use, not health), and there is no health observer, connection
  marker on the details trigger or the ⋯ menu, or sign-in card. A composer draft
  of `/mcp` is an ordinary message.

  Shared settings styling lives in `components/settings/settingsPanels.css`,
  loaded by both sides with `<style scoped src>` — a parent's scoped rules
  never reach a child, and the alternative is silently unstyled markup. New
  panels split out of Settings reuse that sheet rather than copying rules.
  Asset origin badges come from `lib/assetOrigin.ts`, which stays Vue-free.
- Completed chat traces stay collapsed as one compact `Activity` row. A settled active-session turn can hold an earlier explicitly completed reply before a hidden continuation; the server tags that row `phase: 'final_answer'` and the reader renders it as its own bubble, with compact `Activity` segments between it and the closing reply. The closing answer alone keeps the turn footer and `Outputs`. `Outputs` and Chat details `Files` list deliverable documents, images, artifacts and explicit `file_surface` handoffs. Hide both lists when empty. Routine source edits stay in `Activity` even when checkout paths are missing. Newly created files are labelled `new` on the chip. A reply the agent ran on its own while its background work still ran arrives with `phase: 'commentary'` and `background_progress: true` (history rows, and the live `result` frame's `background_progress`), so it is an `Activity` step and not a bubble; unlike other commentary it is a settled row, so the post-result reconcile does not wait on it, and a replayed frame of it is not drawn twice.
- Conversation forks are initiated from the final assistant reply action group (Copy/Fork). The PWA sends the selected message slice up to that reply and redirects to the newly created chat, focusing the composer.
- New PWA actions (state-changing routes) must be documented in `../PWA_API.md` → Agent recipes, or whitelisted in `../tests/test_pwa_api_docs.py`.
- **The embedded terminal screen** (`lib/terminalRenderer.ts`) is a Vue-free primitive that owns one physical xterm bound to one session. The rules it keeps, and why: the session id is fixed at construction and there is no way to rebind it, because a screen that showed two sessions would be two histories at once; xterm's options object never leaves the module, so input is switched only by `setInputEnabled(boolean)` and starts off — a screen nobody has claimed sends nothing; a write is acknowledged only from xterm's own write callback, and the number it carries is the absolute end offset of the bytes just parsed, so a resume can use it and nothing else; a write that is still queued or in flight when the screen is disposed is **rejected, never resolved**, so a disposal never advances an acknowledged offset and the bytes come back on the next replay; the theme is read from the app's own tokens and resolved to the `rgb()`/`rgba()` values xterm can parse, and a `color-mix()` token is refused rather than passed on; one ResizeObserver, owned by the renderer, measures the screen and is disconnected on dispose. A link in the output (an OSC 8 hyperlink, or a plain `http(s)://` URL found by `@xterm/addon-web-links`) opens in a new tab with `noopener,noreferrer`, in the browser the user is on. Every other scheme is refused, and hovering a link names its host in the screen's tooltip (`Open <host>`). xterm and its fit and web-links addons are imported dynamically, so none of them enters the bundle of a page that shows no terminal — Home's payload is unchanged by the primitive existing. The pane that shows a screen is not in this repository yet.

- **Chat loops are a view of one chat's own automations.** A loop is an interval schedule with `owner_chat_id` (set only by the engine's loop creator); `lib/loops.ts` is the pure helper set (`isOwnedLoop`, `loopsForChat`, `loopRunsLeft`, `loopEndsLabel`, `loopSummary`) and tolerates a row from an engine without the loop fields. `lib/scheduleList.ts` gives loops their own group, listed on the Automations **Loops** page (`/automations/loops`) and last on the title rail, and keeps them out of the sidebar's Next up; the detail page hides Edit on When, Where it runs and Model (lifetime and target are fixed at creation), hides Run now, the pause toggle and the ⋯ menu, and offers one **Stop loop** (confirmed). `components/ChatLoopChip.vue` is the composer-bar chip for the chat's own loops: its menu opens each loop in Automations or stops it. Stop is the existing `DELETE /api/schedules/{id}` through `taskStore.deleteSchedule`, with no confirm (the menu is already the second tap); a 404 means the loop already ended and counts as stopped, any other failure reads inline and keeps the menu open. Times are absolute (`ends 14:30`, with the date when it is not today), there is no countdown or timer, and loops are never paused. After a later successful turn in the owner chat, `/api/schedules` sets `loop_error_superseded` and leaves `last_status: "error"` intact. The warning drops out of the inbox and the detail page still shows the failed run.
- **The notification inbox is a derived view, not a source of truth.** The inbox, opened from the bell in `components/NotificationBell.vue` (body in `components/NotificationInboxList.vue`), projects three sources, keyed `chats`, `operator` and `automations`. `chats` is the `projects` chat predicates plus `taskSignals` board review, and carries board-result rows; a memory pass never contributes a row, blocked or not, because its lifecycle stays on Home's memory-insight rows; `operator` is `housekeeping.actions`, package and provider updates included, with `github-star` excluded; `automations` is `tasks.schedules` through `scheduleInWorkspace` and `scheduleNeedsAttention`. `stores/notificationInbox.ts` only adapts those owners and tracks health, and `lib/notificationInbox.ts` is the pure projection. The count is distinct rows, not messages: a chat that needs the user and is unread is one *Needs you* row with an unread marker, a board result owns its review row, and an automation incident suppresses its linked failed chat. `99+` is visual only; the accessible name carries the full number. Reading is not resolving: opening the inbox marks nothing read, opening a chat clears unread through the existing `chat_read` lifecycle, and a pending question or permission stays a row. There is no dismiss, snooze or mark-all-read; resolve at the source. Exact links go to `/chat/<id>`, `/tasks/<id>`, `/schedules/<id>`, `/settings` or `/settings/providers`, and to `/?notice=<key>` for other operator notices. A chat, task or automation whose target has gone re-reads, shows *That item is no longer available* and navigates nowhere. Freshness is per source (`checking`, `ready`, `stale`, `unavailable`); the worst one is the overall status, and an empty list is all clear only when every source is `ready`. Retry calls the owners' read methods only. `init()` runs from `ChatLayout` after bootstrap and `dispose()` on unmount; it installs one focus/visibility listener with a 5-second throttle and a scoped set of watchers, has no timer, and rejects late work with a generation token after a workspace switch. A new source gets a key in `INBOX_SOURCES` and a builder in the store's snapshot table, is seeded in every all-clear test fixture, and never gets a mutation path.

## Testing

**Browser QA before pushing UI changes.** Inspect every new feature in a real
browser. Check keyboard operation and visible focus, zoom and increased text
size, dark and light themes, and desktop and narrow-phone layouts. Measure
44×44 CSS px touch targets (including opened menus and sheets). Use the
actual app for integration and the device checks below for platform behavior
that browser automation cannot establish.

- `npm test` runs vitest. This is where almost every test belongs.
- Mount smoke test: `src/components/__tests__/mountSmoke.test.ts` mounts every top-level pane to catch template / setup errors.
- Pure-function tests live next to the source (`lib/safeMarkdown.test.ts` pattern).

### Browser suite (`npm run test:e2e`)

`e2e/` holds a deliberately small Playwright suite that covers only the things a jsdom mount **cannot**
establish:

| Spec | What only a real browser can decide |
| --- | --- |
| `overlay-motion.spec.ts` | Keyboard focus during a phone menu-to-dialog handoff, exit animations, search dismissal and draft preservation with both motion preferences. |
| `inline-mentions.spec.ts` | Live chat signals, Back focus, narrow transcript layout, task details and description dialogs without draft changes. |
| `undo-page-close.spec.ts` | A reload or page close inside the Undo window still sends a chat archive, an artifact archive and an automation deletion, in Chromium and WebKit. |
| `interface-language.spec.ts` | Browser language detection, keyboard selection, persistence across reload, and the selector’s size and fit on a narrow touch screen. |
| `workspace-shortcuts.spec.ts` | Where a typed character actually lands: the browser’s bare `1`–`9` shortcuts follow visible sidebar order and leave focused text fields alone. The Mac app uses Command for workspace switching and the model picker. On Apple, the default shortcuts leave word and line editing keys to the composer. Also walks Tab through primary navigation to catch click-only controls. |
| `chat-title-rail.spec.ts` | Chat switcher focus and navigation, title alignment with neighbours off-screen, the 61px header, arrow and drag switching, pull-down dismissal and horizontal overflow. |
| `chat-motion.spec.ts` | That a chat opened from Home rises into place, archiving opens the next chat in the rail order rather than Home, and the phone drawer slides out on close with its rows still in it.; Chat details stays closed in the next chat once closed; and a pinned file slides in after the chat |
| `shared-brain-settings.spec.ts` | Shared brains on Settings › Shared brains: folder navigation has 44px touch targets, desktop supports keyboard focus and zoom, the review shows the derived name and Git update consent, mixed Folder and Git rows keep their kinds after reload and saves, local folder availability stays distinct from cloud sync status and setup status, a creation review separates shared text from the private audience, a refused path shows the engine's words inline, and Remove asks first and runs from the keyboard. |
| `settings-rail.spec.ts` | Settings navigation, reflow and deep links, plus the separate Schedule detail layout. |

| `project-decisions.spec.ts` | Project-side decision entry at 390px, with isolated permissions and save responses: shows the standing disclosure and records the decision for the owning project. |
| `managed-memory-queue.spec.ts` | At 390px, approval and cancel do not publish a note; a separate confirmation submits the displayed revision and body, and an uncertain publication can be checked with the same request. |
| `sidebar-overflow.spec.ts` | That the sidebar's chat list never scrolls sideways, with project rows idle or hovered. |
| `sidebar-project-menu-anchor.spec.ts` | That an open project ⋯ menu keeps its anchor while the row loses hover or, opened from the keyboard, focus: opening moves focus into portalled content, so the header is neither hovered nor focus-within, and a fine-pointer row that collapsed only + would drag its trigger and the menu 44px sideways. Measured as relative boxes with the pointer moved away and the menu still open, for pointer and keyboard, plus the touch row's 44px controls. |
| `narrow-viewport.spec.ts` | Layout at 390px. jsdom has no layout engine: every rect is 0x0 and `scrollWidth` is always 0, so neither the unbreakable-flex-child trap nor a tap target under `--touch: 44px` is visible from a mount. The memory-insight journey also measures the row that carries a second control (the retry beside the open control), which is the one place a row can grow past the pane. Selecting a reply measures the opposite case: the action footer is not in the layout until the message is selected, and selection must leave the transcript's `scrollTop` alone; the fixture's opt-in `comment` shape then measures that the selected card's accent outline does not bleed across the turn gap onto the comment-reference card below it. Structured question cases measure the always-visible, hit-testable answer footer and usable scroll region at portrait, landscape and enlarged text, and check composer/keyboard focus. |
| `phone-chat-fit.spec.ts` | At 430px and 390px with a status-bar inset: the chat column (transcript, turn footer, composer) holds nothing wider than itself and refuses a sideways scroll offset, with long inline code, an unbroken string, a wide table and a code block in the transcript, while the table and the code block scroll in their own box; the header is one row (menu button, one-line body-size title with its project beneath, ⋯) in a browser tab, in the iOS app and in an older iOS app that still publishes the in-page server chip; and the ⋯ menu stays 8px inside the screen and truncates a long Back label. |
| `browser-zoom.spec.ts` | Reflow under page zoom and at the largest in-app font scale, and that the viewport meta never disables pinch zoom. |
| `artifact-library.spec.ts` | Home shows update times and a project link only for linked artifacts. Desktop and phone check lazy Add, cancellation, retry, focus return and type filters and the all-saved state. Keyboard and touch open the dedicated chat with a pinned chart. Checks the desktop split, native viewer at 200% zoom and 360px, sideways overflow, 44px phone targets and weekly setup from artifact management. |
| `home-artifact-picker.spec.ts` | Chromium and WebKit check independent keyboard folding, pin ordering, phone review links and draft focus. Only the pin controls move across the pane breakpoint: the native Add dialog stays modal with its search focused. Escape returns focus to Add, and a workspace change resets the search. A late save updates the gallery without closing a reopened picker, moving focus or reporting an earlier error in it. |
| `artifact-actions.spec.ts` | Desktop pins and phone previews: edit or cancel a request, send in this chat or a new project chat, submit a live question, restore selections and refresh data without losing inputs. |
| `task-board-lanes.spec.ts` | That every board lane is 310px wide at 1440, 1100, 900 and iPhone widths (computed flex included), that a review card's state word and action share one line, and that Done sits collapsed behind a 44px tab that expands, hides, persists across a reload, scrolls the Done lane into view and focuses its Hide button when the tab opens it, and accepts a dropped card (opening the completion sheet). The status filter still lists done tasks at full width. Widths and line boxes only exist in a real layout engine. |
| `task-card-alignment.spec.ts` | That every text block under a task card's title (meta line, agent note, archived caption, the band's state word) starts at the title's text column, and the band's dot centres under the Done ring, at 1280px and under iPhone touch emulation where the checkbox box is 44px instead of 28px. The hanging indent leans on both netting 20px, which only layout can confirm. |
| `webhook-actions.spec.ts` | Every trigger control and its delete menu stays within the viewport and passes corner hit-tests at desktop, 390px touch width and 200% page-zoom reflow, with History closed and open. Ancestor clipping can hide controls without causing document overflow. |
| `appearance-settings.spec.ts` | Settings › Appearance is engine-wide. A theme's body font swaps the prose face while code stays monospace, and its Soft contrast dims `--fg` in dark and light, a colour theme repaints `--bg` and `--fg` in both modes and comes back from the engine after a reload, a theme of your own starts from the selected one, refuses unreadable text, is worn on save, survives a reload and can be deleted, the theme and its font survive a reload with the local caches cleared (only the engine can restore them), a theme without inks keeps the accent on links and an untouched side stock, and under Pixel 5 touch emulation every control in the card and in the theme editor is at least 44×44px with no sideways scroll at 390px. |
| `touch-targets.spec.ts` | Home, chat, tasks, automations, every Memory section, the project, schedule and task detail pages and every Settings tab under iPhone touch emulation: every control at least 44×44px. It also clicks each menu, popover and dialog trigger and measures what opens (model pickers, the workspace form, chat details), and checks `.field-info` panels stay inside the viewport and beside their glyph. Measures buttons, links, ARIA widgets, inputs (checkboxes and radios through their label), `summary` and opened `<details>`; inline prose links and visually hidden keyboard controls are exempt. jsdom applies no CSS, so only a real engine under `(pointer: coarse)` can measure it. |
| `events-reconnect.spec.ts` | That the *browser* notices a severed `/ws/events` socket, re-dials, and applies the snapshot the new socket carries. A vitest fake can only close itself. |
| `chat-stalled.spec.ts` | That a silent turn swaps Working for Not responding, offers one decision (disabled while the disk is full), clears itself when the agent speaks, sends its prompt only after the stop, and that Home restarts several silent chats one after another. |
| `chat-shells-mark.spec.ts` | That a chat that is not open shows its running background shells on its sidebar row and its Home row (run glyph, *N shells running*, Home's Working tier) from `chat_shells` frames, and that a reconnect snapshot without the chat (an engine restart) clears both. |
| `archived-chat.spec.ts` | That an archived chat opens read-only from a deep link: no composer, and no chat socket opened for a session the provider has already reclaimed. And that a project's archived list opens the transcript in the file viewer, with its "Continue this chat", instead of the chat's pinned side tile: the split view exists only in a real layout, so jsdom cannot see the tile the project route must not have. |
| `workbench-layout.spec.ts` | That Home’s Pinned list sits beside the command surface, that the expanded sidebar stacks workspace scope, New chat and the destinations without overlap, and that every boundary between Home's sections is the same gap token at desktop and at 390px (a per-section `margin-top` under a shared `gap` reads as a doubled gap, which no unit test can see). |
| `chat-composer-chips.spec.ts` | The chat composer bar at 320px and 360px under touch emulation with the native voice bridge stubbed, so Dictate and (on an empty composer) Start voice mode join the bar: with and without a draft, the model chip keeps its content inside its border, every bar button is a 44px target fully in view, and nothing scrolls sideways. |
| `composer-overflow.spec.ts` | At 240px the chat composer bar measures that its full row does not fit and keeps only the primary action and the options gear, with the hidden model chip inert; the upward menu lists Model, Attach and Dictate (or Start voice mode on an empty composer), attaches from the menu, opens the model picker with its search focused, closes it on Escape without leaving the chat, returns focus to the gear, and restores the untouched full bar at 430px. |
| `home-composer-chips.spec.ts` | Home's composer bar at 320px, 360px and 390px under touch emulation: the project and model chips shrink by ellipsising their labels, so each keeps its icon, label and dropdown arrow inside its border and stays 44px tall, while Attach and Send stay in view and nothing scrolls sideways. A label's minimum width that the bar cannot afford pushes the chip's content past its border, which only a real layout shows. At 320px and 360px with the native voice bridge stubbed, Dictate and (on an empty composer) Start voice mode join the bar: with and without a draft, both chips stay contained with some label showing, every bar button is a 44px target in view, and nothing scrolls sideways. |
| `home-collapsed-sidebar.spec.ts` | On Home, the collapsed desktop rail measures 48px and the accessible heading has no visible header; the phone drawer opens and closes. iOS centers the saved server name in Home and opens the picker in one tap, with no visible sidebar shortcut. |
| `archive-suggestion.spec.ts` | A suggestion arriving over the events socket leaves the phone composer focused. A refreshed dismissal hides it, and renewed activity removes a selected chat from the weekly review. |
| `chat-loading-layout.spec.ts` | That the held history-loading skeleton has separated rows within the chat pane at desktop and phone widths. |
| `chat-open-fresh.spec.ts` | That reopening a chat whose turn finished elsewhere shows the loading skeleton, not the old tail, until the fresh history arrives, and that the reply then shows at once even while the events socket still claims the turn runs. |
| `vault-graph-on-demand.spec.ts` | That a cold chat load issues no `/api/vault/graph` read and opening Memory issues exactly one, which also feeds the sidebar's Map count. Absence of a request across a whole boot is only observable from the page's real network log. |
| `reply-not-folded.spec.ts` | That a short closing reply followed by a reasoning-only step renders as a bubble after a phase-less history replay (OpenCode shape) instead of being folded into the collapsed Activity trace (#630). The fold is a render heuristic, so only a real render shows it. |
| `terminal-renderer.spec.ts` | That the terminal screen really draws. The bytes are written to a real xterm, a keystroke reaches the shell only while input is enabled, a resize changes the window, and a disposed screen leaves nothing behind — no DOM, no listener, no console output. jsdom has no xterm, no layout and no font metrics, so the screen itself can only be judged in a browser. The spec drives the real renderer through a test-only page (`e2e/fixture/harness/`), built into its own tree by `npm run build:harness` and served by the fixture under `/__fixture__/harness/`; the production build writes to a different directory, so the PWA that ships can never carry it. |
| `notification-inbox.spec.ts` | What a real browser decides for the inbox: the bell opens the inbox popover and Escape closes it without leaving the page; a second device's server-side `chat_read` converges over a real socket, and opening the inbox writes nothing; partial failure and stale rows are never all clear; a request still in flight across an A, B, A workspace round trip is rejected; an exact Home notice is revealed without running; a removed target shows *That item is no longer available* and stays; the collapsed-rail bell shows its count and partial ring; at 390px the pane-header bell opens the sheet and following a row closes it; and at 640px with a long hostile title nothing scrolls sideways, every link and button stays in the viewport, and reduced motion stops the inbox's animations. |
| `quick-entry.spec.ts` | The `/quick` page at the Mac panel's 680px width: only the wordmark header and the composer render and it posts `hello` and a real content height; with a file and text, in light and dark at 680px and 320px, the header shows the theme's wordmark above the composer with no focus stop, the text field keeps its width, Send stays in view and nothing scrolls sideways, at 680px, 360px and 320px both chips keep their content (dropdown arrow included) inside their border; Send stays disabled without text; the first message goes over HTTP and `created` is posted without leaving `/quick`; with the native voice bridge stubbed, Dictate and (on an empty composer) Start voice mode fit beside the chips at 680px, 360px and 320px with and without a draft, and Start voice mode creates the chat with no prompt request and posts `created` with `voice: true`; a refused send keeps the text with the inline error in view; the model sheet fits the grown 460px panel; Escape closes the sheet before the bar; and a quick send with an image leaves every seeded `ciao-*` key byte-identical and writes none, the workspace colour included. |

The fixture serves an empty chat history by default. A spec that needs real
turns to select opts in per session with `POST /__fixture__/transcript`, so the
specs beside it keep seeing the empty chat. `POST /__fixture__/needs-you` is the same opt-in for
the housekeeping rows of the "Needs you" list, which is empty by default because the Home gap
journey has to measure the sections around it. `POST /__fixture__/inbox` seeds or moves the chats, tasks, schedules, operator actions and socket frames the inbox reads, and `GET /__fixture__/writes` lists every non-GET `/api/` request the session has made. `POST /api/chats/<id>/read` now persists `last_read_at` and sends `chat_read` to every socket of the session, so two browser contexts sharing one `e2e_session` cookie behave as two devices.

Everything else stays in vitest. Adding to this suite is a trade, not a free
win: each spec is roughly a hundred times slower than the equivalent unit test
and can fail for reasons that have nothing to do with the code.

Ground rules, so the suite stays worth blocking CI on:

- **No sleeps.** Wait on an element or a polled condition. A `waitForTimeout` is
  both slow and the usual cause of a suite that is green locally and red on a
  loaded runner.
- **No retries.** `playwright.config.ts` sets `retries: 0` on CI as well. A test
  that needs a second attempt is broken; fix or delete it rather than masking it.
- **No one-shot reads after a release.** After `mouse.up()`, `dragTo()` or a
  synthetic `pointerup`, the app still has a re-render (and often an
  animation) to finish. Poll DOM state with `expect.poll`, and call
  `settled(locator)` from `e2e/support/app.ts` before reading geometry of
  anything that slides or resizes in. `src/lib/e2eSettleReads.test.ts`
  fails on `expect(await …)` or `boundingBox()` within a few lines of a
  release; a line that is genuinely stable can end in
  `// settle-ok: <why>`.
- **No real backend.** `e2e/fixture/server.mjs` is a dependency-free Node server
  that serves the built PWA out of `ciao/web/static`, answers the API routes with
  the invented workspace in `e2e/fixture/data.mjs`, and speaks just enough
  RFC 6455 to run a real WebSocket. It never reads a vault, holds a credential,
  spawns a model, or touches launchd, so a run cannot reach your own data.
  `/__fixture__/*` is its control surface (rewrite the snapshot, sever the
  socket); fixture state is keyed by an `e2e_session` cookie so specs running in
  parallel cannot see each other's.

```bash
npx playwright install chromium webkit   # first time only, ~170 MB, outside node_modules
npm run test:e2e                  # prehook builds the PWA and terminal harness, then runs the suite
npm run test:e2e -- --headed      # watch it
npm run test:e2e -- --ui          # pick and step through a spec
```

`@playwright/test` is pinned exactly in `package.json`; the browser binary is
downloaded separately, so a contributor who never runs this suite pays only the
package (~18 MB of `node_modules`), not the browser.

CI runs it on Linux for develop PRs whose three-dot diff changes `web/`; the
job checks out the PR merge ref and runs `npm run test:e2e`, whose npm prehook
builds both the PWA and terminal harness from that checkout. The macOS `test`
job runs on release PRs into `main`; because it has already built the PWA for
its own build check, it runs `npm run build:harness` and `npx playwright test`
directly instead of paying for that prehook's second PWA build.

### Still manual

Browser automation does not reproduce iOS PWA suspension, the software
keyboard, or native-shell behaviour. The device checklist in "iOS PWA gotchas"
above still has to be walked by hand on a real phone before a release.

Onboarding's care stage (`components/onboarding/OnboardingCareStage.vue`) explains what Workspace care is, then shows the installed routine's schedule exactly as the engine has it: time, IANA timezone and on/paused. The timing fields start at that stored schedule, so continuing without an edit writes nothing. The optional availability answer proposes a local time in the browser's IANA timezone (for example 07:00 Europe/Zurich), leaving the stored schedule visible; Continue commits a change the person made to that existing row through the schedules API via the stage's exposed `save()`. A 409 adopts the refreshed row and its revision in the Current schedule while keeping the unsaved draft, and the next save is a separate explicit Continue; if that fresh read fails, the schedule is marked Unverified, Continue cannot write, and the explicit Reload schedule must succeed first. Every save presents the displayed row's revision, never the shared store's newer one, so a cache change between load and save becomes a conflict rather than an unseen overwrite. If a reload finds the routine gone, the stage says the unsaved draft and its value were not saved. A row that comes back without a time or zone is shown as unknown rather than guessed, no routine is created when the workspace has none, and no controls are drawn before the schedule read settles.


### Onboarding stages

The bootstrap form and onboarding header share the Settings interface language selector. Auto follows the device. LoginView owns setup restart feedback and slow-start recovery while App keeps monitoring in the background. The local Mac window uses the animated connecting mark and Retry for a lost engine connection; command-line recovery is for browser users running a local service.

The bootstrap form asks for one **Vault folder**. The user can browse to an existing notes directory or create an empty one. The wizard sends the inspected directory as `notes_folder`, with its resolved path and identity, and uses `~/Ciaobot` for `workspace`. It stays in the setup form because finish binds the vault: the onboarding Location stage runs after setup and cannot rebind it. It inspects the location on the host and requires a successful inspection before submitting the resolved location to setup; synchronization remains the cloud client's responsibility.

Access configures the approval mode. Bypass is full user access, Claude
Auto is no safety guarantee, and model instructions are not enforced
OpenCode safeguards. A failed save restores the previous selection and
offers retry. Keep deferral and ordinary chat usable without finishing the
tour. The seeded welcome describes observed workspace state without making
model calls, reading history or claiming it imported conversations.

`components/onboarding/` holds presentation stages that the shell composes; each receives
`OnboardingStageProps` (`context`, `busy`) and emits `state`, plus `renamed` from the location
stage when it moves a workspace to a new name. The shell owns the one sticky
footer (Back, Leave setup, Continue; Finish setup on the last step) and is the scroll container,
because the page and body do not scroll. Stages are built from shared layout pieces that use the
production spacing tokens: `OnboardingStack` (md/xl/2xl rhythm), `OnboardingField` (label, control,
chips, help, error 8px apart, with the described-by ids), `OnboardingChoiceGroup` / `OnboardingChoice`
(labelled radiogroup of native radios, `list`, `cards` or `segmented`, 44px rows), `OnboardingStepFooter`
and `OnboardingButton`. Every choice is written when it is made, so there is no Save or Refresh step.
A stage reports readiness; the shell, never the stage, writes progress through the onboarding store.
Values the installer already set (folder, workspace name, runtime and model) are shown as set with a
Change control rather than asked again.

The onboarding location stage owns the folder-first location choice and workspace name validation; it reports readiness to the shared shell and never writes onboarding progress. Provisioned installs show the current folder and workspace as set; the vault path comes from `vault_root` and the workspace name is asked only after Change. The operational directory move stays in Settings. Continue applies a changed workspace name through the canonical workspace action before advancing — the rename moves the registry key, projects and the onboarding receipt — and a known refusal is shown in place so the same edit can be retried. An unconfirmed rename (a lost response or a 5xx) blocks Continue and says to reload; reloading resets the draft to the engine's current identity, so no name is inferred from the registry.
The onboarding finish stage lists only the summary rows that need attention (built from observed values), keeps the tools and video behind a Tips disclosure, and offers an optional
first task that creates a chat and sends the submitted text; it does not change setup progress
itself.

`OnboardingRuntimeStage` reads provider status and, for the selected signed-in runtime, the model list on mount; choosing a model writes it. It offers every runtime `/api/settings/providers` reports (Claude Code, OpenCode, Codex and Antigravity; a disabled one is hidden) as cards, each with its install and sign-in state in the Settings → Providers wording (`providerStateView`: Ready, Installed, not signed in, Installed, needs setup, Not installed, or Setting up while an adapter installs). With no saved choice it starts on the first ready runtime. It reads model provenance from
`/api/models`: runtime-reported models and configured aliases are rendered in separate groups, both labelled Model, the configured one with the hint that the tool couldn't list its models,
and an unobserved runtime is never described as available. Its copy is user language ("Choose your AI and model"), not runtime or CLI terms.

### Onboarding entry

`onboardingEntryGuard` (`router.ts`) sends a fresh installation into `/onboarding` instead of Home: only on the first page load that lands on bare `/` (the post-login and post-setup landing, including the Ciaobot for Mac window), only on the computer running Ciaobot or in the Mac app, only while the receipt's installation is `in_progress` (a full or a short journey), and only once per browser. It writes `localStorage['ciao-onboarding-auto-opened']` before redirecting, so Leave setup returns to Home for good; a completed, legacy-exempt or unreadable receipt, or unavailable storage, goes Home. `HomeOnboardingResume` remains the way back.

A folder adopted through the setup form reports `installation.journey: 'short'`: `journeySteps()` limits the shell's numbered nav, Continue and Back to runtime, access and finish, Back is hidden on the journey's first step, and the finish stage leaves out the first task.

`/onboarding` composes the stage components by the receipt's recorded step and advances progress only
through the onboarding store; `OnboardingView` never writes progress itself, and the access
screen advances only when its stage reports ready. A completed or legacy-exempt journey is left
alone: the page leaves for its validated return path instead of rendering a stage, and once a stage
is open it refuses its save when the loaded receipt is no longer in progress and asks for a reload. The step write stays
the server's authority, so a journey closed concurrently is refused there rather than by the page.
`HomeOnboardingResume` reads the current
receipt on Home entry and window focus and links into the journey while a target is pending — it is
not a dismissal, and it shows nothing when the receipt cannot be read.
