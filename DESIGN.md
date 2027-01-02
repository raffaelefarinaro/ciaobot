---
version: alpha
name: Ciao Console
description: A calm, terminal-inspired control surface for a personal AI assistant, served as an installable PWA.
colors:
  primary: "#fb923c"
  primary-strong: "#ea580c"
  on-primary: "#1a1a2e"
  secondary: "#6a47b8"
  background: "#1a1a2e"
  surface: "#1f2240"
  surface-interactive: "#2a2e54"
  surface-elevated: "#23264a"
  text: "#e8e8f0"
  text-muted: "#b4b4c4"
  text-subtle: "#8f90a8"
  border: "#2e3258"
  border-strong: "#3a3f70"
  success: "#4caf50"
  warning: "#facc15"
  error: "#f44336"
  error-text: "#ff7f75"
  light-error-text: "#b3201f"
  light-primary: "#c2410c"
  light-primary-strong: "#9a3412"
  light-on-primary: "#ffffff"
  light-secondary: "#512da8"
  light-background: "#f4f4fa"
  light-surface: "#ffffff"
  light-surface-interactive: "#e6e8f4"
  light-text: "#1a1a2e"
  light-text-muted: "#5f607d"
  light-text-subtle: "#66687f"
  light-border: "#d2d4e3"
typography:
  fontFamilySans: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'SF Pro Display', 'Segoe UI', Roboto, sans-serif"
  fontFamilyMono: "SF Mono, Fira Code, Cascadia Code, monospace"
  title:
    fontFamily: "{typography.fontFamilySans}"
    fontSize: 16px
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: -0.02em
  body:
    fontFamily: "{typography.fontFamilySans}"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.6
  body-mobile:
    fontFamily: "{typography.fontFamilySans}"
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.6
  label:
    fontFamily: "{typography.fontFamilyMono}"
    fontSize: 11px
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: 0.5px
rounded:
  sm: 6px
  md: 10px
  lg: 14px
  composer: 15px
  full: 9999px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  2xl: 32px
  touch: 44px
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: 10px
    height: 44px
  button-secondary:
    backgroundColor: "{colors.surface-interactive}"
    textColor: "{colors.text}"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: 8px
    height: 44px
  button-icon:
    backgroundColor: transparent
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    size: 44px
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    padding: 16px
  input:
    backgroundColor: "{colors.background}"
    textColor: "{colors.text}"
    typography: "{typography.body-mobile}"
    rounded: "{rounded.md}"
    padding: 10px
    height: 44px
  modal:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.lg}"
    width: 520px
  composer:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.composer}"
    padding: 7px
---

# Ciaobot Design System

Memory → Queue shows questions, Unsure findings and actionable proposals together.
Use one **Waiting for you** count and a labelled row for every decision. Expand
one row inline at any width. Only that row owns review shortcuts. Keep checked
history below the list. Preserve undo across row changes. **Always loaded** is a
docked window in the page rail, always open. Where the rail stacks, it sits
below the list, closed, and opens from its title bar. State the guide’s token
total once, in that title bar.
**Captured activity** is a separate Memory destination for source excerpts and
review history. It opens by saying that Ciaobot checks the excerpts and the
person need not read them, or that checks are paused with Workspace care. Put
excerpts that cannot be checked automatically first, with the reason, and only
there use the filled button. Title each row with its chat, task or project and
never show an evidence ID. Separate messages with hairlines and show the reply
each one answered above it in secondary text, labelled **Ciaobot** and **You**.
Preview three messages and offer the full text only when something is hidden.
Keep **Review history** last and closed. Excerpts alone never raise the Queue count. Preserve old links,
including the query and fragment, and keep exact 1.10 proposals read-only.

Memory → Changes shows **Learning & improvement** below **This week** in the
rail. Use the workspace’s reported time window, retain measured zeros and omit
unknown counts. Hide the section when no counts are available.

Task completion and approval share one optional **Anything worth remembering?**
field. Explain what to include: “What worked, what you corrected, or what
you’d like done differently next time.” Save feedback as the resolution only.
Keep historical resolution editing separate. When current progress notes
identify one distinct procedure, offer an unchecked **Confirm reuse of {skill}**
checkbox on approval. Only this confirmation supplies a decision reason.
Clear it when the task revision, attempt or procedure changes.

Home’s **At a glance** keeps its accessible region name when docked.
**Today’s activity** and **Usage remaining** have independent Home switches
under Appearance & language. The workspace shares these choices across devices.
Keep the subscription limits compact: provider marks above Session and Weekly
percentages, one accessible link to Usage. Keep zero distinct from a missing
reading. Usage expands those same accounts with names, remaining bars, local
reset times and freshness above the historical range picker. Historical ranges
never change live limits. Dismissing setup removes the Home suggestion alone.
Only the stacked layout needs the visible disclosure. The section shows
Memory Queue for waiting Unsure items, open
questions, actionable proposals or a failed or incomplete read. Captures alone
leave no row or divider. Keep capture counts out of mixed summaries and show
Changes independently.

On wide panes the Unsure and Proposals lists and their named detail regions
scroll independently within the available height, including when the rail stacks
below the queue. At short layouts the page can scroll to keep controls reachable.
Credential-shaped proposals
remain withheld and cannot be approved; explain how their owner can edit the
file and refresh rather than showing generic approval instructions.
Captured activity offers an editable, unsent draft in an ordinary chat in the
same workspace. The engine attaches the selected evidence separately when
the person sends. They save any suggested statement through the Queue. Chat
replies grant no authority to apply a proposal.
An Unsure question offers short suggested answers when provided and always
allows a written answer. Source labels open the vault preview over the current
item. Sending records the answer on that item without approving or applying
anything. The answer stays visible on return; an optional discussion opens an
ordinary chat and sends the question reference. If the original finding changed, the old question
remains readable but cannot accept a new answer.
Linked-note findings from Workspace Care appear in Captured activity. The
Queue shows a source notice until the person chooses **Read linked evidence**.
The exact sampled revision is shown as read-only text in Queue. Approval
records a review without offering note creation for this source.

Workspace care runs stay out of conversation lists, search and archives.
Use **Open run chat** in Workspace care for the latest available run.
Questions, approvals and failures remain available in Notifications.

In Workspace care, **Decide in a chat**, **Fix with a chat** and **Optimize**
send one request for advice and ask for approval before changes. Pin the note,
report or guide beside the conversation. Show **Open chat** while that
discussion is active. Reopening it preserves the conversation and draft.
Keep **Open note** and **See details** available for independent review.
Proposal and Unsure actions still open their Queue sections.
On a wide pane each item and blocked step keeps its one main action at the
trailing edge, centred beside the text as in Settings rows; quieter links stay
under the text. At 520px or less the action sits below the text.

## Overview

After an installed release upgrade, the shared confirmation dialog names the
version and offers **See what’s possible now** in a new tab. **Dismiss** has
initial focus. Setup and active dialogs take priority; the notice appears at
most once per release in each browser.

Settings uses one list and one detail pane, with no search field of its own. Preferences, AI & tools,
the named workspace, System and Help & resources appear in that order. Show
each resource once. The general Search names each matching control and its path.
Open enclosing disclosures, focus the match and highlight it briefly. On narrow
panes keep the path back to the list and the Search button visible. Preserve old section links.

Appearance & language distinguishes shared display preferences from the
device's interface language. The dark, light and system previews are one
keyboard-operated radio group. The type sample follows the applied settings.

Keyboard shortcuts leads with **New chat from anywhere** when offered by the
Mac app. The system-wide shortcut stays local to this Mac. Keep the shared
in-app New chat binding and platform previews separate. This Mac contains the
remaining device preferences. Updates identifies the Mac app and connected
server separately. Use the connected server's display name when available;
otherwise say **Connected server**. On supported Linux servers, show automatic
updates as an opt-in switch and explain that installation waits for idle time.
Confirm the displayed release before a manual update. Keep progress, rollback
and retry in the server card; verify the running version before reloading.

Workspace separates General, Chats & models and Shared brains. Keep drafts
when changing pages. System contains Manage workspaces, Devices & access,
Backup, Workspace health, Updates and Server. Keep source checkout and
program sync or snapshot inside the closed Developer disclosure.

Server starts with the connected machine's health. Label CPU, memory, disk and
engine uptime separately. Missing measurements must never read as zero or as
healthy. Keep the previous readings on a failed refresh and name when they
were checked. Server alerts are opt-in and separate from unread chats. Show
browser push status only in browsers. Explain native delivery on iOS and Mac,
and tell Android users that the app cannot receive health alerts. Keep
diagnostics free of credentials, paths and conversation content. Separate
encrypted recovery copies from Git memory backup and never restore over an
active installation. Show platform controls only when supported by that host.

Devices leads with what a phone needs: with an HTTPS address, one pairing card (QR code with the Ciaobot mark, the encoded address with Copy, the App Store link), and other browser routes behind it with same-Wi-Fi addresses in a closed disclosure. Without one, a three-step setup card with the guide and Check again. The password has its own card. Where a native app serves the device better, install guidance points to it: the iPhone app on iPhone or iPad, Ciaobot for Mac in a Mac browser; other platforms keep the web-app install steps.

Under Providers → Claude Code, **Advanced · Claude context trimming** starts closed. It groups the active workspace’s controls below the CLI inventory and stays out of the page navigation.

In the Mac app, Settings → Notifications warns when macOS blocks delivery and names the settings path, controls to change, and how to turn Chat Notifications back on. The warning includes an **Open System Settings** button and updates when the user returns.

A calm, private workbench: the precision of a developer console, with enough warmth for daily conversation. The work follows **request → run → output → durable knowledge**. Home is top-aligned and prompt-first; the workspace is named once and one **Needs you** area holds decisions. The transcript stays dominant; context, activity and output are available on demand.

Production [CSS](web/src/styles/app.css) and components own values and behavior. The frontmatter is the portable token reference. Use [Storybook](web/README.md#dev-workflow) to see rendered states and [the frontend guide](web/README.md#conventions) and app tests for routes, ownership, recovery and real-device behavior. [PRODUCT.md](PRODUCT.md) records the product commitments.

## Colors

- Layered indigo, warm amber by default, and a light theme with the same tonal hierarchy. Workspace hue means ownership; start neutral when the workspace hue is unknown. Reserve accent for current location, focus, progress and one primary action per region.
- Settings → Appearance → **Colour theme** swaps the surface, text and border tokens for a named palette (the editor families Solarized, Gruvbox, Dracula, Nord, Catppuccin, Tokyo Night, Rosé Pine and One, and the louder Matrix, Amber Terminal, Synthwave, Cyberpunk, Hot Dog Stand and Eight-Bit, where the text itself is coloured); **Ciaobot** is the default above. Every palette has a dark and a light side with the same tonal hierarchy, so Theme still chooses the mode. A palette also gives each kind of information its own ink so a reader can orient at a glance: headings, bold, inline code, links, project names and workspace names (`--ink-*`, each with a fallback to today's colour, so the default theme is unchanged). Use an ink only for its own kind. A palette never sets the accent: workspace hue keeps meaning ownership. **New theme…** copies the selected theme into an editor where a person names it and picks the background, text and inks for both sides, with a live preview per side; the app derives surfaces and borders, refuses unreadable body text and quietly moves an unreadable ink toward the text colour. A person's themes follow the built-in ones in the picker, and **Edit theme…** appears while one is selected. Each option previews its own page and text colour in the showing mode. A theme also holds its body font and its text contrast (Soft dims body text a little); font size stays a separate setting, so changing theme never resizes text. An ink left empty stays automatic and keeps the app's own colour for that kind.
- The area around the page wears the theme too: the iOS app's status-bar strip takes the page's own background colour and its text follows the page's Theme choice; browsers get the same colour through `theme-color`.
- Keep semantic colors independent of workspace hue; red and yellow stay out of the workspace presets. Pair status with words, shape or a labelled icon. Accent fills use `--on-accent` and red text uses `--error-text`. Check AA contrast in dark and light, including hover and custom appearances. A new palette must keep body, secondary and error text and every ink at 4.5:1 on its surfaces, give each ink a different colour, and keep every workspace accent at 3:1 on the page (`colorThemes.test.ts`).

## Typography

- Use `--font` and scaled type tokens for prose and controls so Settings' font and size choices apply. Use mono for commands, identifiers, time, and technical evidence. Keep mobile form inputs at least 16px and browser zoom available.
- Protect titles and reading measure; expose the full value when compact labels truncate. Reuse the shared mark and wordmark. Reserve the blinking caret for terminal-like moments such as login.
- The public website header links home with the supplied full Ciaobot wordmark in both themes.

## Layout

- In the iOS and Android apps, centre the connected server’s name and chevron
  in the Home header. Open the native server picker from that button. On
  Android, keep the switcher on Home only, even when other pages receive
  server status updates. Keep
  browser installation and Web Push reminders off Home in both apps.

- During **Listen**, highlight a continuous passage in the rendered answer. Keep short sentences together and advance through a table one cell at a time, including headers. Playback must leave formatting and layout intact.
- Hovering another passage in that answer previews it with a lighter tint. Click or tap to continue from there, even within a long paragraph or while paused. Preserve links, comments and text selection.
- Keep **Reading**, **Pause** and **Stop** above the reply field throughout standalone playback. While paused, show **Paused** and **Play** in the same positions and keep the highlighted passage visible. Play resumes the same audio. Stop clears the highlight and the playback row. The reply field remains editable.
- The message’s own **Stop** appears with its other actions on hover or keyboard focus. On touch screens, keep the actions visible.
- With a mouse, the **Comment** button sits beside the end of the selection. On touch screens it is centred at the bottom of the reading area, or at the top when the selection is near the bottom, so the system's Copy menu never covers it.
- Quote only the message text, even when the selection extends into the Outputs controls. While composing a comment on selected text, keep the box beside the selection as it scrolls. Clamp the box to the visible viewport and preserve the draft, focus and caret.
- Drop, paste or pick images in the open comment. Pair each thumbnail with `[image: filename]` at the caret. Removing either removes both. Keep uploads local to the draft until Add comment; block submission while uploading or awaiting Retry or Dismiss. Cancel leaves the saved comment intact.

- In a sent message, separate the last chat or document comment from the
  user's new text with one thin rule. Omit it when comments stand alone.
- **Search** comes first in the sidebar and collapsed rail. Match the Home row size. Show the configured shortcut on the right inside the expanded search input and in the rail tooltip. Open the same dialog on mobile. Put focused chat or project commands first, then creation, view and navigation. Keep the dialog top fixed while results change. While the terminal is open, Close terminal replaces Open terminal; it detaches like the pane's ×. Preserve the invoking focus on dismissal. The Projects heading keeps New project (+) and Completed projects.
- In **All**, or the filter preselected for the page, start a query with `>` to select **Actions**. A bare `>` lists all available commands. Skip chat search in this mode. Treat the prefix literally in second-step inputs.
- An ellipsis opens a second step in Search. A text step (Rename, New project) has no submit button: Enter saves, and the field asks phone keyboards for a Done key. Backspace from an empty field returns to the previous query. Rank recent commands among matches only. Store only command IDs locally. Keep tasks and automations scoped to the active workspace.

- Show assistant images only in the file viewer. Use the image description
  or filename as a compact link in chat, even after the viewer closes.
  Keep user attachment chips and images inside documents unchanged.
- Every page must reserve its layout during both code and data loading. Match
  the selected view and pane width. For Artifacts, keep the filters in place
  above square previews or rows, with separate detail and history shapes.
- **Artifacts** lives in the workspace sidebar. Home puts New chat first,
  then decisions, failures and unread replies. Keep pinned chats in these
  attention groups and omit them from ordinary recents. **Pinned** lists
  saved active artifacts, chats and tasks in manual order above **At a glance**
  inside one Home sidebar card. Separate the two visible sections with one
  hairline. With no visible pins, show a single **＋ Pin something** action
  during loading and when empty. While the card is docked beside the chats,
  neither section has a collapse control. Pinned always uses a compact list,
  with a **+** button labelled **Add** as its only header action. Match the
  Pinned heading to Today. Give titles two full-width lines, then a clock
  and timestamp or a written status. Show ⋯ beside the timestamp on hover,
  keyboard focus or while open; keep it visible on touch. Leave 10px above
  Workspace care after the divider. When the pane is 940px or less and the card
  stacks below the chats in one column, keep a collapse chevron on **At a
  glance** that starts collapsed by default, like the phone sidebar. On phones
  hide Pinned and show pinned chats in ordinary recents instead. On Home chat
  rows, align Working to the right above the timestamp. Place other signals
  to its left.
  **Add** searches unpinned items in this workspace with type filters.
  Anchor each pin’s ⋯ menu to its trigger without moving the list. Offer only
  possible moves alongside drag. **Remove from Home** keeps the item itself.
  Keep the picker modal, its search focused and the filter intact when the pane
  resizes. Escape closes it even with a query. Return focus to the visible
  Add button after saving or dismissing the picker.
  Artifacts, Home chats and automations share a flat list, with the same
  rounded hover fill, keyboard focus and stable time column. Keep archived
  artifacts separate, and show the last change summary with any failed refresh
  warning. Project pages open the library with their project filter selected.
- Only on phones, Home shows the search icon in its header, beside the notification bell, as Memory and Settings do. Working and Recent chats each show three by default. **Show all (N)** counts the whole group, including visible chats, and expands only that group. Keep its touch target full height.
- When activity brings a chat to the top of its group on Home or in the sidebar, move it into place over 320ms and shift its neighbors over 260ms. Fade a 13% accent tint by 650ms. Enter from 10px below when previously hidden. Skip motion for reduced motion, changes of view, archiving and updates in place.
- Use one **Search** for every page; do not add a search field to a page. A
  field that narrows the visible view, a form picker and the task filters are
  not search. Sidebar Search and its shortcut select the filter of the current
  page: Settings, Artifacts, Automations, Memory, or Chats on a project page.
  Elsewhere, and on phone Home, select **All** with the placeholder **Search or
  run an action**, and show recent chats, quick actions and recent artifacts
  before typing. Where phones hide the sidebar, give the page a Search button.
- Order the filters **All**, **Chats**, **Artifacts**, **Automations**,
  **Settings**, **Memory**, **Actions**, on one row that scrolls sideways and
  keeps the selected filter in view. Settings lists its sections before typing.
  In All, place settings last, at most three, with **Show all (N)**. Show a
  project limit as a removable chip under the filters. Keep the query when
  switching filters. Search the active workspace; opening an automation shows its details
  without running it.
- Swipe right to toggle read status, Home pin or schedule pause. Swipe left
  to archive a chat or artifact, or delete a removable automation. Leave edge
  navigation and vertical scrolling alone. Provide the same actions without
  a gesture. In the mobile apps, Home gives a selection tick when a read,
  unread or archive swipe reaches the release threshold. Read changes
  update the row without a toast. For other actions,
  use the existing toast for five seconds of **Undo**, with a filled 44px
  action beside the text on one row. On phones it sits below the header. Time spent in the background counts. Ordinary
  archive and automation deletion hide the row immediately and defer the
  request until dismissal, timeout or the page closing; on phones and tablets
  also until the app goes to the background. Keep task decisions, running-chat
  safeguards and permanent artifact deletion separate.
- Label the timestamp **Last updated** and link the folder badge to the
  project when one is assigned. **Create artifact** in chat saves a copy,
  replaces the pin in that conversation and leaves the source file intact.
  Open saved artifacts directly in preview. Only an explicit chat action
  resolves the source or dedicated conversation or starts one if needed.
  Lead managed previews with the artifact title, hide the storage directory,
  and group **Preview** and **Code** beside **Manage**. Ordinary files retain
  their names and paths. Use the full-screen viewer on narrow screens.
- In a final assistant reply, keep a managed artifact ID copyable and link it
  to the same preview as its Files row. When the reply names one such ID,
  link `index.html` and `data.json` to that artifact’s files.
- Workspace images can be pinned beside a chat. Opening one from a pinned
  folder keeps Back available. Images with only a temporary preview URL
  have no file path to pin.
- An artifact can propose a message. Show the editable message and selection
  together below the preview, outside the sandbox. Start at the first line
  so long requests open on the proposed action. Keep Cancel and Send
  (Queue during a turn) in the app. Preserve the chat composer's draft and
  attachments. Refresh subscribed data in place when the layout is unchanged.
  Default to this chat. Offer a new chat in the same project and show a link
  to it without interrupting the preview. Reuse only the exact request the
  user chose to keep, and forget it when the preview closes. For structured
  answers, show the original question in the app. A single-choice button
  submits its own answer; multiple fields require review before submission.
- Lead new routines with the prompt. Separate timing, destination and
  optional details with space. Only show host commands for existing routines
  or when reviewing a proposed command that needs explicit approval.
- Artifact detail keeps one interactive sandboxed preview mounted across
  title edits, Home pin changes and Manage toggles. The compact header groups
  the editable title, project, last update, pin, Open chat and Manage.
  In interactive previews, show a requested web or app link above the frame
  with its destination and Cancel. Only a separate click on that destination
  opens it. Keep fragment navigation inside the artifact and thumbnails inert.
  Dock Manage on the right, or below a still-visible preview in narrow panes.
  Files and Activity expand in place above automatic updates and project
  settings. Separate Archive or permanent deletion in the panel footer;
  restore archived artifacts from the header.
- Archive and restore preserve files and history.
  Restoring an archive leaves schedules paused unless explicitly selected.
  Permanent deletion requires an archived artifact, no linked schedules and
  a separate confirmation with Cancel focused.

- Reflow to **pane** width. Keep the shared page grid, sidebar and header grammar; collapse secondary chrome without removing the action or content. Home keeps its accessible heading without a desktop header, even with the sidebar collapsed; the collapsed desktop rail is 48px wide. Protect the prompt, title and transcript before secondary controls. At phone widths an open item's header is one row with the menu button, the title on one line at body size with its project beneath, and a ⋯ control. In a chat, the title and project align left, and Archive sits next to ⋯ as a 44px icon button that opens the existing confirmation. Chat details uses the same section/row grammar as it docks or becomes an overlay.
- Project panes below 768px move **New chat** and **Complete** into the header’s ⋯ menu and keep a visible **New chat** button by the project description. Center the title between the header controls. This applies with the desktop sidebar open as well as on a phone.
- Project Overview puts chats awaiting a decision before recent conversations. Keep the project note and folder close at hand. Chats holds history, Project automations names the project in its heading, and Details groups context and configuration. Only the workspace-wide automation destination activates Automations in the sidebar.
- Schedule detail uses the page grid and `DockedWindow` for supporting facts and destinations. At 940px pane width or less, the windows follow the main content. The forms and their actions stay in the main column.
- A saved automation opened over chat uses the same detail cards, supporting
  status, links and actions as its routed page, without its navigation rail.
  The modal owns focus and leaves the conversation and composer in place. Its
  own pane width controls the page grid; on a narrow phone it fills the viewport
  and stacks status below the editor rather than squeezing or hiding it.
  Discard confirmation sits above the sheet, and a revision conflict leaves
  the unsaved card visible alongside the changed record.
- Keep overflow in intentional, discoverable regions. Compact tables fit content; wide tables keep labels readable and scroll independently. A phone chat never pans sideways as a whole: wide tables and code scroll inside their own box. Menus stay inside the screen and truncate a long label on one line, with the full text in its tooltip. Long diagnostics start collapsed. Structured questions keep their answer footer visible and long details in a named, keyboard-scrollable region.
- Account for safe areas, small viewports and soft keyboards. At 940px or less, stack **At a glance** below Home’s chats under its own heading, always open. Keep Workspace care, review links, Memory and Today’s usage together at every width. A clean care run takes no row; its report stays in the Memory sidebar. Show pending archives and queued or running memory extractions in one “Archiving N chats” footer scoped to the current workspace. When work finishes, briefly acknowledge local archives in the same footer without a spinner. Memory Queue and Changes show nonzero counts or read failures. Empty groups and initial checks take up no space.

## Elevation & Depth

### Motion and feedback

- Anchor a menu to its trigger using the resolved popover origin. Reveal it over 150 ms. Release menus and the model picker immediately on dismissal so keyboard focus and shortcuts work on the next keystroke. Bring a dialog in over 190 ms with a small lift and a dimmed backdrop. Keep its touch targets at full size. Close toward the source faster than opening. Keep the search field fixed while the results move between action levels. Typing and polling must not replay the entrance.
- Keep toast exits inert. Move neighboring notices into the available space. Highlight a new alert or count once. Preserve the reader’s position and let the user interrupt any transition.
- Fold the terminal to its header without detaching the shell. Keep **Expand** and **Close** available. Do not resize the terminal on each frame of a sidebar transition.
- Keep active controls, status, counts and recovery actions legible with reduced motion. Skip travel, color sweeps and decorative pulses. Never infer success from an animation ending.

Use tonal layers, space and hairlines for hierarchy. Reserve shadows for overlapping layers such as menus, sheets, drawers and toasts. A dialog owns focus and sits above toasts while open. Keep ordinary work surfaces clean; reserve terminal texture for startup, recovery or terminal-themed surfaces.

## Shapes

Reuse production spacing and radius roles. Squared tags label attributes; pills carry counts, selection or a compact status control. The prompt surface (chat, Home and /quick composer, and the archived-chat notice in its place) uses `--radius-composer` (15px; 28px on touch phones, where it sits concentric with the screen corners); its bar controls, attachment chips and the notice's buttons are pills so they stay concentric inside it. Single-line fields, search boxes and other text areas keep the input radius (`--radius`, 10px). Keep borders structural: a slim edge can mark active navigation, while warning callouts and quotations use quiet perimeter or divider lines. Avoid decorative stripes, glass and stacks of nested cards.

## Components

- When timing data is available, underline the closing reply’s duration with dots. Open a compact list below the actions on tap or keyboard activation. Server intervals can overlap. Label the estimated delay from receiving to rendering the first text separately and show it only on the device that observed it live.
- Touch navigation returns to a neutral row after a tap. PostCSS limits `:hover` to hover-capable devices. Keep keyboard focus, press feedback and real selections in separate selectors, outside any `:is()` containing `:hover`.

- Queued messages use the same inline references and live chat titles as sent messages. Keep draft text literal and restore the original tokens on Edit.
- A sent chat mention uses one underlined title link. Put the sidebar’s activity and unread marks inside that link, with the chat header’s archive box alone for archived targets. Idle, read chats need no mark. Include the state in the accessible name and tooltip. Honor reduced motion. Keep task, file, project, agent, command and skill references inline with their type icon, a quiet accent tint and a visible focus outline. The task lane is text. Inspecting a command, agent or skill never starts it. In a composer, show a known chat, task, project or file by icon and name over its token, and tint skills, commands and agents. Keep the token’s width, text and caret. Show the raw token while the caret or selection is inside it, or when it wraps.

- On direct sends from Home and chat, lift the text and image/file chips from the composer into the new user bubble over 230 ms. Fade the bubble in as they land. Home's first optimistic bubble takes the place of the panel rise, even while connecting. For standalone dictation Send, reveal the merged final text in place for 170 ms and hold for 240 ms before lifting. Editing during this pause keeps a draft. Reduced motion skips the pause and travel. A queued message lifts from its own visible row only when the turn starts. Leave the current draft, focus and scroll position alone. Skip travel for ambiguous sources, deferred in-chat sends, conversational voice, comment blocks, clipping and incompatible wrapping.
- Open an attached image from its chip and return to the visible chip on close (310 ms). Keep the viewer modal throughout. An early close reverses the entrance.
- At the end of a live reply, fold the visible Working preview into Activity over 260 ms. Show the answer immediately. Preserve an expanded trace and never replay the handoff on a history refresh.
- On archive, fade and collapse the sidebar chat row over 210 ms so the rows below move up with it. Moving or filtering chats must not suggest an archive.
- When a chat is archived, stop listening and close voice mode. Reopening the conversation must leave the microphone off.
- All four transitions respect reduced motion. Present the destination immediately when motion is reduced.

On iPhone, switching apps or locking the screen lets the current spoken message finish. Keep the microphone off until the person returns and resumes. Switching chats still stops playback.

With Spoken replies enabled in voice mode, automatically read the main assistant’s updates under Working and continue into the final answer without replaying spoken sentences. Keep Listen available for manual replay.

- Chat details **Files** and turn **Outputs** share compact rows for documents, images, explicit file handoffs and managed artifacts. Hide empty lists. Show the filename, action and folder, newest change first. Keep same-named files in different folders separate. Include explicit local deliverable links in final answers. Show managed artifacts by title with an **Artifact** badge and open them in the same chat, like any other file; Files lists each artifact once across revisions. For older chats, use the workspace library’s origin chat when no turn recorded the save. Plain mentions stay in the answer; scratch files, ordinary previews and routine source edits stay in Activity even without repository metadata.
- In Chat details, **uncommitted changes** opens the checkout diff directly. Use **View changes** when the worktree status is unknown. Keep clean and archived status labels static.

- Below a completed answer, show up to three suggested replies when the composer
  is empty. Show the exact text or slash command and wrap its full description.
  **Send** uses that text immediately. The separate **Edit** button puts it in
  the composer. Keep questions and approvals ahead of optional replies. Number
  only one set of choices for a given key; form choices still require submission.
- Offer **Archive chat** below a completed answer only when suggested by the engine.
  **Keep open for now** dismisses the current suggestion. **Never suggest again**
  permanently excludes that chat from both archive suggestions. Home groups
  eligible chats quiet for at least 30 days in one review above Recent chats.
  Start unchecked, skip pinned chats and drafts, and offer **Never suggest again**
  per chat with the same permanent effect. Pause for seven days per
  workspace in this browser after **Next week** or a successful review. Explain
  transcript retention, image removal and the separate Memory Queue decision.

- Above Recent chats, offer one confirmed deletion for unused **New Chat** entries
  as soon as Home loads this workspace. Skip open chats, pins and local drafts,
  warn about other devices, and let **Next week** pause this prompt independently.

- In Ciaobot for Mac, **Settings…** opens **Preferences → This Mac**. Show **Hide Dock icon** and **Keep this Mac awake** only when the app reports each preference. Keep the window and menu bar conditions beside the Dock switch and the battery and sleep limits beside the awake switch. When the app offers widget workspaces, show **Follow Ciaobot** alongside the named choices.

- Offer **Interface language** before the first password, in the onboarding header and in Settings. Default to **Auto (device language)**, following browser preferences in order with English as fallback. List explicit choices in their own languages. Update the interface immediately, preserving regional formats when available. Keep voice settings, conversation content and workspace data independent of this choice. One exception: on Auto, dictation uses Apple when Fluid Speech Pro lacks the interface language. Settings → Voice says when the chosen dictation or voice model does not cover it.
- During automatic setup handoff, show the iPhone connecting C, still under reduced motion. Keep setup recovery available if startup is slow. The Mac app owns its engine and never asks for terminal service commands.
- In the iPhone and iPad app, **Settings → Notifications** controls chat and server health alerts for this device across servers. Read permission without prompting. Offer **Open Settings** for blocked notifications and delivery preferences, and refresh when the user returns.

- Native widget actions open a fresh chat. **New chat** focuses the empty field, **Voice** starts listening in the selected mode, and **Dictate** records into an editable draft that waits for Send. Consume each activation once; never replace a draft or staged files.
- Reuse the closest shared pattern, component, primitive or token. Extend shared primitives with a named variant rather than restyling them per container. Use `AppIcon.vue` for icons and one shared component for a shared fact or action. Keep destructive actions distinct and clearly named; confirm irreversible consequences where appropriate.
- Home and chat use the same composer surface and attachment controls. The closed model chip pairs the model name with the OpenCode, Codex, Antigravity or Claude Code logo. Keep provider names in the picker headings, tooltip and accessible name, and use text when the model or logo is unavailable. Home's additional project chip names where the first message will go; attaching something there does not send it. When the composer bar is tight, its chips shrink by ellipsising their labels (the full name stays in the tooltip and accessible name); the icon and dropdown arrow stay inside the chip's border and the chip stays a 44px target. When even that tightened row cannot keep every chat composer control on one line, measured from the live controls rather than a fixed breakpoint, the bar reduces to its primary action (Send, Stop or Start voice mode) and one gear button; the gear opens an upward menu holding Model, Attach, any active Loop and Running work, then Dictate and Start voice mode. Restore the full bar as soon as it fits. On phones (520px or less) Home's bar gives the project the spare width instead, measured from the live controls: both names whole; then the model as its provider logo alone in a 44px circle, with both arrows gone; then without the project's folder; and only then an ellipsis on the project's name. Home never cuts a model name that has a logo to stand for it. During standalone dictation, keep Cancel, Stop and Send together on one row beside the gear. Conversational voice keeps its own wrapping controls.
- On Mac and iPhone, Dictate inserts editable text at the caret, replaces a selection or appends to the draft. An empty composer also offers Start voice mode. Home's and /quick's composer carry the same controls in the same place: Start voice mode replaces Send (Home's New chat) on an empty composer, creates the chat as Send would and opens it in voice mode (from /quick, in the main window). Keep voice controls on one row, with a compact **End** button. While the agent works or speaks, show the follow-up microphone and hint; tapping it records a follow-up without stopping the running task, and releasing sends it through the queue. Spoken progress uses the output trace only. Draw one waveform at a time: the agent’s voice, in its own colour, while it speaks, otherwise the microphone. Switching chats pauses voice; ending forgets it. Only the native apps show **Listen** beside **Fork**. Reading an individual answer does not start voice mode.
- The quick entry bar (`/quick`, shown in Ciaobot for Mac's New Chat panel) is Home's composer alone: the same project and model chips, Attach button and send button, and no page chrome. Because it floats over other apps, a small header above the composer shows the Ciaobot wordmark at its small size, theme-matched (ink on light, off-white on dark); the image's alt is its one accessible name, it takes no focus, and it stays in the error states. Attached files ride the first message. Send stays disabled until there is text. A failed send shows one inline line above the composer and keeps the text and attachments. Its pickers open as sheets inside the grown panel; Escape closes the open picker or list first, then the bar, and never while a send is in flight.
- The New chat project picker fits inside the available viewport. Its title and workspace hint stay visible while the list scrolls independently; arrow-key focus brings the selected project into view.
- **Listen** softly tints the phrase playing in the answer using the current accent. Follow native playback, never loading or synthesis progress. Keep selection, links and line breaks intact; clear the tint when playback ends or stops.
- On supported iPhones and iPads, standalone **Listen** continues across chats. Away from the source, place a compact player above the current pane, clear of the status bar and composer. Show the source title and Reading or Paused, with 44px targets for returning, pausing or playing, and stopping. Returning restores inline controls without replaying audio. Keep them synchronized with Lock Screen and Control Center actions.
- On Macs and iOS devices with a voice library, **Settings → Voice** lists Apple and local models under **Model**. **Voice** lists only the selected installed model’s speakers. Show a single speaker as a disabled choice and point English users to the nine-voice model when listed. Mac Preview uses the saved voice. Show **Download and use** only for missing playback models. Both control spoken replies and **Listen**. English defaults to Phonon · Toby. Show model preparation in place and offer Skip during preparation and playback. End closes voice mode. Keep the normal turn Stop in the text composer.
- On iPhone and iPad, show the size and licence for each selected model. Playback and dictation run locally after transfer, even when disconnected. Only enable downloads for models installed on the connected Mac. For missing models, name the connected Mac, explain where to install them and offer **Recheck**. Keep Terminal, vendor links and previews on Mac. An older iOS app can remove installed dictation models; direct users to update before downloading.
- Draw audio levels upward from the outer top edge of the composer, leaving the text and attachment rows clear. Reserve the space through silent phases.
- Keep one primary composer action. A staged chat or file comment counts as written text and shows Send instead of Start voice mode. With files alone, keep voice available as a secondary action beside Send.
- On supported Macs, Settings → Voice lists local voices by language. Distinguish the included Apache 2.0 English voice from optional non-commercial downloads. Keep installation, terminal sign-in and model access instructions beside the selected model; never ask for a token in the web UI.
- On Android clients advertising Phonon, **Voice settings → Model** selects **Phonon 31M · Toby (English)** by default or **Android** for the offline system voice. Both support **Auto (detect reply language)** on device. Older clients keep **Auto (device language)** and the system voice hint without a picker.
- On supported Android devices, **Dictation → Model** defaults to Android. Choosing Fluid Speech Pro requests a one-time 801 MB download. Show progress, cancellation, retry and removal in the same picker as iOS. Keep this choice independent of playback.
- Speech is transcribed on device. In **Settings → Voice**, **Voice settings** holds **Spoken replies**, **Listen after replies** when supported, **Language** (defaults to **Auto** and remembers the choice on this device) and **Speech rate**. Keep output selection independent.
- In **Settings → Voice**, use aligned **Model** dropdowns for **Dictation** and **Text-to-speech**. Mark the active dictation option. Apple Dictation is built in. Show the languages and installation status or download size of Fluid Speech Pro (25, 652 MB) and Cohere Nano (14, 532 MB). Selecting a missing model requests native confirmation. Show progress below the dropdown and switch only after verification. Keep the percentage readable with reduced motion. Switching keeps the other models installed. Show Cancel, Retry and Remove in place. A voice model copied to iPhone or iPad fills a matching card in its own row, with Cancel below. **Remove** for a dictation or voice model is a red bin with its label, on the right of the model's details (`ModelRemoveButton.vue`). The native app confirms removal. Tell older Mac clients when they need a local update.
- When a downloaded dictation model is selected on iOS, name the iPhone or iPad as the
  device that transcribes offline. Show Mac transfer guidance during setup.
- When the native app reports preparation, show **Preparing dictation…** and keep Cancel available. Wait for capture to start before showing the meter, insertion marker or Stop, or enabling Send.
- Clicking the Mac **Listen** badge brings the spoken passage into view once. Keep its highlight and click-to-read behavior through history refreshes. Ordinary focus changes leave the reader's scroll position alone.
- On supported Macs, standalone **Dictate** and **Listen** continue when the window or Quick Entry panel loses focus or hides. On Macs with source navigation, switching chats or panes keeps chat audio running without a prompt. Show the native badge whenever the source chat loses focus. Clicking it returns to that chat. Keep the page controls in sync with the floating controls. While dictation is paused, hide recording visuals and keep **Resume** beside **Stop dictation**. Stopping dictation from the overlay leaves the merged text in its original field, unsent. Stopping playback clears the highlight and skips the rest of the message. Voice conversations stay in the foreground.
- For standalone dictation, anchor the waveform above the editor to the original caret or selection start. Show microphone levels and elapsed time during recording. Keep the position in sync with wrapping, edits, resize and scrolling. While the final transcript is pending, sweep orange, rose and violet through the bars, keep Cancel available and announce the state to screen readers. Use stationary colored bars for reduced motion. On success, fold the wave into the marker over 175 ms and briefly highlight the inserted words.
- Insert the final transcript once, preserving manual edits and keyboard selection. Send waits for the transcript, even from an empty field. If the user is composing a character when the transcript arrives, finish the edit first and leave the result as a draft. In forms, replace Stop with Cancel while transcription is pending. Cancel discards the recording and keeps manual edits.
- In a native comment bubble, **Dictate** sits beside Attach. Speech edits the comment at its caret. Stop keeps the text editable; only **Add comment** or Command/Ctrl+Enter saves it.
- Use the same waveform, speech tint and insertion marker in comments, Delegate and other writing fields. Keep the wave in the gap above a multiline field, inside the comment popover padding, or along the top edge of a single line. Keep the text, labels and resize handle clear. In forms, place Dictate inside the right edge and replace it in place with Stop. Leave technical inputs and secrets alone.
- Standalone dictation uses the existing message textarea and toolbar. Never replace the composer or change keyboard focus when the microphone starts. Tint speech and use normal foreground for the existing draft and manual edits. Mark the speech insertion point with a small accent waveform independent of the keyboard caret. Space types and Enter inserts a newline regardless of the send preference; Command/Ctrl+Enter sends. Preserve the caret and corrections as new speech arrives. Keep the editor full width above the controls, with at least 16px text.
- In conversational voice, the composer contracts from the top into one rounded row. Anchor the bottom edge. Keep **End voice mode** on the left, live sound and elapsed time in the center, and options and an upward **Send** arrow on the right while listening. Keep Model, Attach, Loop and activity mounted and accessible through **Composer options**. Keep every touch target at least 44px. Staged attachments stay above the row and require manual Send. An active upload never closes voice mode; Send during it falls back to an editable draft. Only typed text blocks starting voice mode; Quick Actions still require an empty composer.
- In voice turns, mark the phrase being read in the answer, as **Listen** does, instead of repeating it in the composer. Show the spoken words in the status field only when the marked phrase is off screen or the app cannot mark it.
- Dots rise into rounded bars with microphone input or spoken output, returning to dots in silence. Put **Mute** in **Composer options** with a warning that it discards the recording. Keep **Unmute** directly available while muted. During speech a square skips narration. Keep hold-to-talk under the finger. Show preparation, thinking, paused and error states in the center. Voice preferences live in **Settings → Voice**.
- Mac and iOS conversations default to manual turns. Announce recording status and the keyboard or touch hint without live words or a deadline. Between turns, show “Enter or Space to speak”. On iOS, say “Tap the microphone to speak”, with a microphone button for the next turn. When the app supports it, open the microphone again after each spoken answer and close it after a minute without speech. While the agent works or speaks, holding the microphone button (Space on Mac) records and releasing sends; a quick press records until Send. An answer that finishes or is interrupted meanwhile is read after the recording is sent. Keep microphone and playback mutually exclusive.
- On supported devices, **Settings → Voice** offers **Send automatically (experimental)**, off by default and independent of **Listen after replies**. Only ordinary foreground voice turns qualify. Files, images, pending uploads and comments require manual Send. When a pause qualifies, announce **Sending soon…** and replace the waveform with **Keep listening** until native confirms continued silence. Its receding fill indicates the grace period. Respect reduced motion. Speaking again or choosing Keep listening cancels the send. Keep listening through an incomplete hypothesis; recover an incomplete final as an editable draft. If confirmation fails, return to manual Send. Keep Send available throughout recording.
- Reserve the top-edge waveform for standalone dictation.
- Keep Dictate beside Stop when the agent is working; an empty queued composer still needs the microphone. Voice mode reads completed sentences while the reply grows. Skip silences the rest of the turn without cancelling work. Only explicit Listen changes the message action to Stop.
- Standalone dictation stays open through pauses. Tap the active microphone to stop and keep the draft; **Send** sends the combined message. Ask before discarding words or leaving the chat; keep recognized words in the draft on navigation. Keep Cancel away from Send.
- On the host Mac, **Use in place** inserts editable file and folder paths at the composer selection. **Attach a copy** stages an attachment.
- In Home and Quick Entry, give each pending Finder drop one **Remove Finder drop** action. Offer individual removal once the engine returns the attachments. Keep an open image preview visible through confirmation.
- Reserve image references at selection time. Preserve later edits, selections and literal examples. Remove or renumber only references the composer can identify as its own. If ownership or image order is unclear, or a reload interrupted an upload, keep the prompt intact and require confirmation before sending.
- Keep the Home and chat drop hints visible as a file drag moves among controls. Clear them when the drag leaves or ends, without clearing the draft. If Finder sends no exit event, dismiss both hints after three seconds without a file drag event. In chat, dismiss sooner when pointer or keyboard input resumes.
- On touch devices, the chat toolbar itself never takes focus. Keep the keyboard open through the tap and dismiss it only when Send or Queue accepts the message. When a keyboard-focused queue row or action disappears, return focus to a composer control without opening the software keyboard.
- Grow the mint fill from left to right behind each stationary attachment label, with the percentage on the right. Use an hourglass for indeterminate processing and a check only for confirmed attachments. Keep the fill still under reduced motion. Update the same image chip in place through confirmation, preserving focus, thumbnail and the prompt's `Image N` label, including in progress announcements. Number images in selection order, skipping documents and compacting after removal or refusal.
- Highlight the whole chat row on hover in Home and the sidebar, keeping selection distinct. The collapsed rail uses matching rounded 44px square targets with no overlap.
- Home chat rows use the full column, share the same padded rounded hover fill across every tier, and keep their title on the same left edge as the tier labels and other tiers. Let the fill use the page gutter while keeping it clear of the dividers and the title and time stationary on hover and keyboard focus. Pin a chat through **Pinned → Add → Chat**. On hover or keyboard focus, **Mark read** or **Mark unread** and **Archive** replace the time without moving anything; Tab reaches them from the row, arrows continue to the next chat, and a keyboard action hands focus to the next row. Omit Archive while the agent is working. On touch screens, keep the time visible and open the menu on long press. Preserve swipes and keep **More actions** accessible to keyboard and screen reader users.
- In Home’s **Needs you**, a single suggested command or macOS privacy request has one target: the chat row. Show **Review command →** or **Review Microphone →** on the right, below the project in narrow panes. Opening the row only reveals the request in chat.
- Once a command is typed in the terminal, put the review and Enter instruction under the title and the time beside the project. Show a terminal icon and trailing **Open chat ›**; at pane widths up to 570px keep only the chevron and accessible label. Keep mixed requests and task outcomes visible.
- Home and Quick Entry start uploading copies when attached. Keep the draft editable during upload, insert numbered image references at the caret and renumber them on removal. Send waits for the current uploads and reuses their references.
- Home keeps its unsent prompt and staged files for the current app session, scoped to their workspace, when navigating to another chat and back.
- With the empty chat textarea focused and no attachments or blocking cards, Enter or Cmd/Ctrl+Enter invokes **Send now** for the first queued row when available (**Stop reply & send now** during a reply), regardless of the Enter-to-send preference.
- Queued and unconfirmed rows show the same attachment chips as the composer above the typed text: image pills with round thumbnails, comment chips for chat and file references, and file chips. Do not draw square image thumbnails or raw comment/attachment markup in the queued row.
- Sent images and files share one wrapping row above the message, aligned with its text. Use matching pills with round thumbnails or file icons. Only images open the viewer.
- During a reply, queued messages say **Sends after this reply** and need no send action; there is no **Send next**. After an error or a question they run once the next reply finishes. After Stop they wait for the person's next message: during an automated reply those rows say **Waiting for you**. When idle, show **Waiting** and **Send now**.
- An automatic hold says **Waiting for the agent to finish replying**, even without a visible turn. Hide send actions for that entry and **Send all now** until release. If the hold goes unconfirmed for 30 seconds, restore manual retry without sending anything. Background shells and subagents never hold a message, and a message the engine queues shows as a queued row at once, never as a send stuck on Thinking. **Send now** requests delivery when no foreground reply is running. The row’s **More queued message actions** menu holds edit, removal, moves to adjacent entries in the same queue (waiting or live), and, while a reply runs, **Stop reply & send now** for just this message. Sending leaves the composer draft intact.
- From two queued messages, show the next message and use the total (**2 queued**) as the expand and collapse button. Keep **Send now** and the menu beside short messages even at 320px, with full touch targets. Allow wrapping for larger type and longer translations. Show **Send all now** beside the count only when idle and all entries are ready. During a reply, include the hidden held count (**1 waiting for you**) in the button. When a permission or question takes priority, use the shared dock strip instead. The expanded list scrolls independently at 40% of the viewport height. Only text that is actually cut offers **Show more**.
- **Send all now** requests delivery of the waiting messages together, in queue order. Keep one queue error per chat and update it with the latest failure. Clear it once the affected entries leave the queue, even if other messages remain. Ignore late errors for entries already gone. A failed action leaves the messages available to retry.
- File viewers keep Download available for accessible originals even when no preview can be shown. MP4 previews use the browser's playback controls, start paused and preserve playback when a chat turn finishes.
- HTML previews open through 10 MiB. Above that, show the file size, the
  preview limit and **Download Anyway** directly in the pinned or modal viewer.
- File previews display larger text as read-only plain text. Above 10 MiB, offer **Display anyway** when the file is within the 50 MiB preview limit, alongside **Download original**.
- Opening a chat lands on the latest message and follows late transcript layout changes while the reader stays at the bottom. Scrolling up lets the reader keep their place. Only the reader's own wheel, touch, key or scrollbar input away from the end releases the bottom; scrolling down at the end, a row shrinking or the live turn growing does not.
- Scrolling through the transcript or choosing **Show more** keeps the reader's place without opening Activity. When a turn ends, keep an explicitly opened Working trace open as Activity while the reader is away from the end of the transcript or the trace. Returning to the bottom collapses it. Respect an explicit close, and keep each disclosure with its turn when older history loads.
- Beside the chat project name, show compact, tinted status glyphs with plain monospace counts for other chats in the workspace. Omit zero counts and the segmented track on chats. Keep title-rail swipe, arrow navigation and double-click rename available.
- Clicking or tapping the title opens the workspace chat switcher. **All** starts with up to three other chats recently opened on this browser, then groups the rest by status. Show each chat once, with its project and shared live status glyphs. **To read**, **Working** and **Earlier** include matching recent chats too. Put counts in parentheses in the filters only. Option/Alt+R (Command+R in the Mac app) opens it from anywhere in the chat with the first row focused, including from the composer except for the Option default on Apple; Up/Down move with wrap, Home/End jump, Enter opens, Esc returns to the title, and the chord again steps to the next row.
- Lead the sidebar chat menu and the narrow chat header’s ⋯ menu with **Pin to Home** or **Unpin from Home** for chats available in Home’s picker. Update Pinned immediately, keep the draft and current page, and return focus to the menu trigger.
- The phone chat header’s ⋯ menu carries the sidebar’s conversation actions for the open chat alongside Chat details, Notifications and Back. Move lists projects in the same workspace. Archive offers Undo; Delete requires confirmation.
- Chat details shows context occupancy from the provider’s percentage or used and available token counts. If the percentage exceeds 100%, use valid counts. Treat counts exceeding the window as unavailable. Label earlier readings and clear them after compaction. Explain missing readings. Context opens a dialog with the window size, compaction guidance and Always loaded instructions. Compact is a separate bordered action.
- On phones, start the title menu with the filters. Keep the current name and project in the header only.
- In desktop chat panes under 386px, keep Close and the title rail. Show up to two left-aligned lines between Close and ⋯, which holds Chat details and Archive. Opening the title reveals the full name and project above recent chats.
- In chat, keep Model, active Loop, Attach, running work, Dictate and Start voice mode or Send on one row while they fit. Shrink Model and Loop before wrapping, collapse them to icons with full tooltips and accessible names when labels no longer fit, and keep every touch target at least 44px. Only wrap when even the icon row no longer fits (very narrow phones and narrow splits).
- When the phone keyboard leaves too little room for both cards and the composer, scroll the chat column to keep the focused draft and its footer in view rather than squeezing the composer.
- A requested input is a plain-text Needs you form with labelled native choices and text fields. Submit answer supplies information, not consent to another action; Dismiss does not continue the chat. Keep the composer draft intact and make retryable conflicts visible.
- On Home, a chat waiting for an answer has one target: the chat row. Keep question previews read-only. Show fields, choices and submission controls only inside the open chat. Separate the required marker from the field label.
- In Home’s **Working** group, omit “agent is working” from rows. Keep specific activity and retry times.
- Home chat headings keep the same spacing above the divider whether or not they contain Show all.
- While a Home draft owns an attachment upload, keep its temporary chat out of recents, project lists and empty-chat cleanup. Show the chat when the draft is handed over.
- Keep a chat in Working while the agent or its subagents are still working. Progress updates do not count as unread or trigger reply notifications. Independent background shells can run for hours, so they do not hold up a finished reply. Questions, approvals and actionable problems still get attention.
- Ordinary replies appear in the conversation or as unread activity in other chats. Keep the bell and reserve in-app chat alerts for questions, approvals and actionable problems.
- Keep chat visible beside the terminal when the free desktop pane has at least 704px. Focus the shell once its input is ready unless the user moved focus. Keep the host visible. Remind people of the engine account's permissions in the folder picker. **Help** shows the full starting path, the unsandboxed shell warning and keyboard shortcuts.
- Keep the selected session tab in view. **Close** detaches. Offer one destructive action for the selected session: **End** while running or **Remove** after exit. Confirm before discarding output. Keep output readable during connection loss and after exit. If the last session is missing, show **Previous session unavailable** with the folder choices.
- On touch screens and in terminal panes up to 540px wide, keep the prompt and a single row of keys above the keyboard. **More** swaps rows in place. **Paste** opens an editable field. Warn before **Insert** that line breaks can run commands immediately.
- A suggested command and its explanation take the full card width. Type it in a terminal, Copy and Not now share a wrapping action row. Copy success uses the shared toast, and the row reserves room for I ran it so revealing it does not resize the card. I ran it acknowledges the command, continues the chat and closes the suggestion's terminal pane without ending its shell. Dismissing keeps the same command from being offered again in the current chat session.
- Provider handoffs name the registered provider settings destination, never a model-supplied URL or command. Claude.ai account settings open in a separate tab; CLI settings require a host-browser click and a fresh workspace terminal. Opening either is not proof of sign-in. Check connection is a separate, one-time user action; dismissal does not undo input already sent to a terminal.
- Home and Settings → Providers offer the same terminal action for a CLI older than the release-tested version. The Settings notice is visible with sign-in guidance collapsed; copy is secondary. Starting an update is not proof that it finished.
- In the mobile chat model sheet, reserve the initial space for search and model results. The header’s Options button reveals Thinking and Permission mode; desktop keeps those controls visible.
- In the chat model picker, Refresh models is an icon at the trailing edge of the search field. It retains the search query and has a full-size touch target.
- On a phone, tapping the model picker backdrop, including over the top bar, closes the sheet without activating the control underneath.
- Use density to express priority: card for a decision, quiet row for supporting information, disclosure for optional detail. Use real counts for queues and aggregates, not a digit for a binary unread mark. Keep working transient at its source, and a pending decision visible where it can be resolved. Name a memory insight for its source conversation; do not count internal memory work as ordinary unread chat. Metadata marks such as task, code or clock do not stand in for live state.
- A schedule the agent created or updated in a chat appears as a card under that turn's Activity line, visible while it is collapsed. Title, cadence, next run and the pause switch come from the live schedules list. The card says it is checking until a read settles, and says Removed (no switch, no link) once a settled read lacks the schedule. The switch only pauses or resumes.
- Keep intermediate updates in collapsed Activity when a provider repeats the entire turn in its result. Show the closing answer once, preserving multiline replies and sentences that span a reasoning pause.
- Load completed Activity detail on expansion. Keep the answer, Outputs and schedule cards visible while it loads. Retry a failed read inside the disclosure and reuse loaded detail while the turn stays mounted and unchanged.
- A loop wake uses the collapsed system message card. Its summary shows the run number and end time; opening it reveals the loop prompt and a link to Loops.
- When a provider reports an error after a completed reply, keep the answer and its actions visible. A compact **Reply kept** disclosure names the provider and opens to the original warning. Reserve retry controls for failed turns.
- A failed model switch uses the same disclosure with **Could not switch model**. The turn can continue, so keep its progress visible.
- On phones, center search in the space above the keyboard. Keep the focused draft stable until a Send tap activates. An image review warning separates the wrapped message from the Confirm button, which keeps its full touch target.
- The background status line pairs live subagent and shell counts with their composer activity glyphs. Hide each count when it reaches zero.
- Background-run completion notices omit the collapsed verdict badge; details retain known outcomes and diagnostics.
- A reply the agent writes on its own while background work it started is still running (each Monitor event, one of several shells or subagents ending) is progress: it is a step of the turn's Activity, never a message bubble, and carries no footer, Outputs or unread mark. Only a reply that needs the person is a message: the one written once nothing it started still runs (the result), or one that ends on a question. The turn's own answer before such progress stays a message.
- Show **Working** and **Stop** with the first message while the chat connects. Keep the same bubble once sent. Stop cancels an unsent turn locally and leaves separate follow-up messages intact.
- When the engine still owes a reply between turns and no subagent is running, Home and the open chat show **Reply pending**. Keep the composer available.
- A chat with tracked background work and no foreground stream has a quiet background-work line in the same space as **Working**, so switching status keeps the last reply in place. The composer stays available. A background completion waiting to run appears once as a transcript notice when its turn starts. Show it in the queue only if it is parked and needs a decision. Home and sidebar activity reflect the same live-session subagent count. Keep named calls from the current foreground trace in the composer; history cards alone are not liveness evidence. Collapsed Activity counts subagent cards separately from tool calls. A Workflow wrapper is one tool, not another agent. On narrow cards, wrap the child name above its metadata.
- An idle chat with an automatic retry appears under **Waiting to retry** with a clock, timing when known, and the failure reason when available. Live work retains its working mark and mentions any scheduled retry second. Manual retries and failures without an automatic retry appear under **Needs you** when idle.
- The live Working line names the step the main agent is taking now. Once its update has ended, it says what the turn waits on, from live evidence only: the newest step of the subagent whose events are the latest (**Subagent · Reading a.py**, its description instead of *Subagent* when the turn has several), a background agent or shell the engine tracks, or that subagent without a nameable step; otherwise just **Waiting…**. It never repeats a step that has finished. The trace stays one collapsed line; opening it shows that subagent's card as running and open, with its newest steps last and the earlier ones counted above them.
- A running turn the engine reports as silent never looks like work: its line reads **Not responding** with the alert glyph and no step, and a card below holds the decision, **Stop and continue** or **Stop**. Nothing stops by itself. When a step is still open the card says the chat *may* be stuck. While the disk is full, continuing is disabled and the card says why. On Home these chats sit under **Needs you** with the time they went silent; two or more share one **Stop and continue all**, which leaves out chats with an open step.
- The agent's latest text stays readable under the collapsed Working line, drawn as the open trace's newest text step (the trace's gutter rule, message glyph and text style, never as reply prose, so it does not read as an answer), from its first streamed word until the next text replaces it or the turn ends. The Working line keeps naming the current step meanwhile. Keep Working visible until the reply can replace it in the same render or the turn ends without a reply. Draw the reply once and follow it to the bottom even when it is taller than the viewport. A reader who scrolled up stays put. Interim text folds into the finished trace. An open trace shows the text as its newest step, never twice. Text taller than ten lines is clipped with **Show more**; expanding keeps the reader's scroll position. A new text replaces the old one in place with only an opacity fade (none under reduced motion) and is announced politely once, when it is finished.
- Above **At a glance**, keep the highest active CPU, memory or disk warning visible. Link the reading to Server health. Omit unavailable readings and remove the row on recovery.
- **Usage** shows eight totals in four columns on wide panes and two on narrow panes. Keep **Tasks created** last, directly below **Tasks completed** on wide panes.
- On Home, **Today** keeps all five labels visible and shows a small skeleton in each count’s place while the workspace’s usage loads. End with **Tokens used**. Show `0` for zero and a dash only for unavailable counts. Align averages (8px before text scaling, well below the 12px labels) and counts in separate columns. A neutral arrow compares today with the displayed 30-day average; omit it if either value is missing. Explain the period on hover and to screen readers. **Usage** opens Today with exact counts, including completed tasks.
- First-load skeletons mirror the loaded layout and preserve its dimensions. Announce the load once; keep decorative shapes quiet, avoid a second loading message, and keep existing data visible on refresh. Opening a chat is not a refresh: a cached transcript that may be out of date (its turn ended while the chat was closed) stays behind the skeleton until the fresh history lands, while an unchanged one paints at once. The first history response always replaces the skeleton, even when the last turn has no reply yet; a late reply appends. See [loading placeholders](web/README.md#loading-placeholders).
- A disabled button looks unavailable, not just inert: `--fg3` text, no fill, `not-allowed` cursor, and no hover or press feedback (`.btn-primary:disabled`, the chat error card's actions). Say why next to it when the reason is not obvious.
- Prefer visible, named controls. Every drag, swipe or hover action has a keyboard/touch path. Scope gesture capture to the surface that owns it. On Apple, a default shortcut never takes a key that types or edits text in a text field; a shortcut the user recorded may, and Settings says so. A shortcut has one owner; chat choices can claim workspace digits only while showing them on their own controls.
- A rightward swipe from the mobile left edge follows the visible page Back arrow. On the Settings overview and other pages without a Back arrow it opens the sidebar. In the Android app, leave the edge to system Back and start this swipe 32–88 CSS pixels inside the left edge. Row actions yield this area. Android Back closes the open drawer first. Preserve the Settings filter, scroll position and drafts on return.

## Do's and Don'ts

- In Memory Map, show **Confirm** beside each eligible unchecked fact. Wrap the text, keep the note open, and refresh the remaining facts after saving. Confirmation applies only to that fact, independently of the note’s review date.

- **Show what is known.** Distinguish loading, stale, empty, unavailable and failed reads. Do not invent boot progress or call a queue clear before its sources settle. Configured does not mean verified, local availability does not mean synced, and approved does not mean saved. Use live counts on their action; snapshot prose describes the run that produced it. Historical tool use is not a health signal. A seeded welcome can name an import skill; it cannot claim that it imported anything.
- Memory Map opens in **Topics**. Each brain has a named region. Label clusters with representative notes and keep their members reachable by keyboard and touch. Use category colors for notes, solid lines for internal links and dashed lines for citations. Let the user isolate brains, follow the exact citations behind a count, and bring journal notes into view. **Graph** retains the full canvas and local review rings. **List** distinguishes Settings registration and scan status from note links. Shared notes expose read-only metadata and no file actions in any view.
- The Map toolbar pairs the Graph/List switch and notes filter at the same height. **Due for review** filters eligible notes; **with flagged facts** counts notes independently. When the map surface narrows, including beside note details, the counts wrap below the controls within the shared page gutters. Home shows reviewed notes separately from completed Care steps when the report supplies the count.
- **Keep consent explicit.** Selection alone never sends a turn or runs a command. A command offered for review still requires the user to run it. Shared content and optional first tasks wait for explicit action. A care discussion button sends its question; changes still require agreement. Distinguish hiding from ending, stopping from deleting and viewing from marking read. Linking a task delegates it to the existing chat without sending a turn. Show the same status and approval controls as any other delegation. Permission copy states the limits of the CLI's actual safeguards.
- An automation draft is marked **Draft · no runs scheduled** and uses the ordinary creation editor. Opening or discarding it does not activate it; only Create does. A consumed draft links to its saved automation, and discarding local edits leaves the proposal reopenable.
- For a saved automation's prompt proposal, show the current prompt and prefill the editable proposed prompt. **Save prompt** changes only that field and never dispatches a run. Keep local edits on failure and ask for a fresh proposal when the automation has changed.
- An empty chat shows only a centered, muted “Start with a request” until typing begins. Keep the composer as the entry point.
- If an automation leaves an empty chat with a recorded failure, show the failure and a link to the automation in place of the empty hint. Opening the automation does not run it.
- A later successful turn in a loop's own chat clears the loop's attention marker. Keep the failed run visible in its detail history. A conversation in a fixed schedule's chat cannot clear that schedule's failure.
- For provider authentication errors, offer **Sign in via terminal**. Prefill the provider command and leave Enter to the user. Keep the last prompt and key row clear of the phone’s home indicator and software keyboard.
- On a failed turn, **Retry** acts immediately. Warn inline when the original request may repeat work. On eligible failed Home rows, offer **Retry** in place of the read toggle on right swipe, hover and keyboard focus. Keep the confirmation when **Continue** on a handover would replay the original request. Never substitute “continue” for a missing session.
- While a continuation retry waits for a response, show retry progress. Show reconciliation controls only for unresolved outcomes that need attention.
- A task deletion review link opens the signed task editor's confirmation at the linked revision. Opening the link, cancelling it, or following a stale link deletes nothing. After cancelling, **Review deletion again** opens the same revision-bound confirmation without closing the editor.
- Use **Discuss** for an unresolved conflict with no proposed approval. After a discussion starts, **Open discussion** returns to that chat. Archiving it clears its active finding without approving a memory edit. Give the button, keyboard shortcut and swipe the same meaning.
- Unsure distinguishes **Needs an answer** from **Proposed change**. Only a
  complete supported change names its exact text, destination and timing for
  approval; incomplete legacy items start a discussion. New individual discussions
  and proposal approvals send once after navigation. Reopening a linked chat
  never sends again. Sources
  lead the detail on both widths. Previously checked ambiguous items must not
  be described as a specific approved change. Keep previously checked findings
  collapsed by default, even when nothing is waiting. Expanded history retains
  sources and undo without asking for comments. Captured activity uses one
  review window with source, evidence ID and a single-line preview per disclosure.
- Chat details keeps **Unsure discussion** as the chat’s origin after archive
  or a list rewrite. **Open finding** selects only a freshly verified link.
  A missing link never selects a matching line of text or implies resolution.
- **Make recovery plain.** Explain what happened and what the person can do next. Preserve the route, draft and a usable focus target when a write fails; do not steal focus back after the person has moved elsewhere. Back and × take the same save path where both close an editor.
- **Verify access.** Keep core workflows keyboard-operable, with visible focus and 44×44 CSS px touch targets. Honor zoom, font scale and reduced motion; state and progress stay legible when still. Use [browser QA](web/README.md#testing) for verification. Follow native conventions where clearer: Mac setup keeps the wordmark and form, without terminal instructions or the tour.

First run asks for one folder: **Vault folder**. Accept an empty folder or existing notes. Keep the operational path out of setup. Location confirms the vault and lets the user rename the workspace.

On the host Mac, use the system folder chooser for the vault, Shared brains, repository links and Move workspace. Cancel keeps the draft. Selection never confirms a link or move. In browsers and remote sessions, Shared brains and Move workspace use host folder navigation. Shared brains also accepts an absolute path. In the Mac app connected to another computer, say why Finder is not offered. Show the folder's derived name and detected source before linking. For an eligible checkout, Git updates start unchecked, with the case-preserving destination and update cadence shown before the user opts in.

Give **Chat scope** its own line on every linked row. Edit in place, with the same scope controls and optional private guidance as setup. Start new links on **Selected projects** and require at least one selection. Keep selections through searches, distinguish duplicate names by ID, and keep unavailable IDs visible and removable. Confirm additions to a limited scope and any new **Entire workspace** grant, including future projects. Explain that scoped Care reports totals only and file access stays unchanged. Show push permission separately after Git sync approval, unchecked by default, with the exact verified origin.

Shared-brain proposals open a read-only review in the Shared brains pane. Show the workspace, name, full folder path and scope together. For creation, show the shared purpose, conventions and examples, and say that the audience stays private. Explain the files creation adds or unlinking preserves, and that linking adds none. Require an explicit confirmation button for the named action. Cancel returns to the picker without applying the proposal.

Translate review failures in the active interface language. Offer Retry for temporary preview failures only. After interrupted creation, direct the owner to check Shared brains and request a fresh review for the same path and scope if the link is missing. Keep the folder contents intact.

Show setup status separately from folder availability, with the next step in words: empty, unfinished, existing content or unavailable. On enabled, available rows, **Open setup draft** (**Open review draft** for existing content) names the destination project and offers a choice when more than one qualifies. It opens an unsent, editable chat about setting up an empty folder or adopting existing conventions. Keep private settings out of the draft. Writing and publishing wait for a user request.

On iPhone and iPad, Home centers the saved server name in the top bar. Tap it to open the native picker. The sidebar has no server shortcut. Older clients without a saved name bridge show “Servers”. Home Screen and desktop widgets use the unboxed C and widget name at leading, server name at trailing, workspace-coloured metadata, and a count/action footer on larger sizes. Medium Chats uses the same two-line layout for each chat. Android widgets use the same layouts and add rows as they grow.
