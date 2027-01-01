# Changelog

## v2.4.0 - 2027-01-02

**Heads up:**
- **Reload open pages once after updating.** From then on, Ciaobot refreshes itself when it is idle after a server update.
- **Hands-free voice mode is gone.** To have your message sent when you pause, turn on **Send automatically (experimental)** in Settings → Voice. It is off by default (Mac, iPhone and iPad).
- **New shortcuts in the Mac app:** Use Command–Shift–[ and Command–Shift–] to move between chats. In a text field, Command–Backspace deletes text again instead of archiving the chat. Shortcuts you set yourself still work.
- **Daily Workspace care now suggests memories from finished chats.** It makes up to 30 short requests a day to the provider each chat used, which count towards your usage. Nothing is saved until you approve it in Memory → Queue. To stop the suggestions, pause Workspace care in Automations.
- **iPhone and iPad:** Update the companion app to 1.4.0 for Face ID, app lock and the new widgets. Until the App Store offers it, your current version keeps working.

### New features
- **See how much AI usage you have left:** Home and the Usage page can show what remains of your Claude, Codex and other limits, and when they reset. It uses the free [OpenUsage](https://github.com/robinebers/openusage) app. [Download OpenUsage](https://github.com/robinebers/openusage/releases/latest) on the Mac that runs Ciaobot, add your accounts, then choose **Show on Home** in Ciaobot. Pick the accounts in Settings → Appearance & language → Home. [Watch the setup](https://www.raffaelefarinaro.com/ciaobot/releases.html#openusage)
- **Usage widgets:** Add **Usage remaining** to your iPhone or Android Home Screen to check your limits. **Ciaobot Usage** shows today's activity on Mac, iPhone and Android.
- **One search for everything:** Press Command–K, or Ctrl–K on other computers, to find chats, artifacts, automations, settings and memory, or to run an action. It replaces the separate search boxes and opens on the tab for the page you are on. [Watch search](https://www.raffaelefarinaro.com/ciaobot/releases.html#search)
- **Android app:** Chat, dictate, share and get notifications on Android 9 or newer, with widgets and Quick Settings tiles. It is in closed testing on Google Play. [Join the test](https://www.raffaelefarinaro.com/ciaobot/mobile.html#android)
- **Face ID and Touch ID (iPhone and iPad):** Sign in without typing your password, and lock the app when you leave it.
- **Suggested replies:** After an answer, Ciaobot may offer a short reply or command. Edit it or send it as it is.
- **Manage your server remotely:** Settings → Server shows the computer's health and can alert you to problems. You can also download an encrypted backup.
- **Update from the browser (Linux):** Install a new version of a Linux server from Settings → Updates.
- **Retry from Home:** Retry a failed chat without opening it.
- **Mentions stay live:** Mentioned chats, tasks, projects and files become links in your messages, with each chat's current title and status.
- **Images in comments:** Drop, paste or pick an image while commenting on a file.

### Improvements
- **Undo:** You have five seconds to take back an archive or a deleted automation. Swipe rows on Home, Artifacts and Automations for their main actions.
- **Home on a phone:** **At a glance** is always open, and each group shows its three latest chats with a **Show all** button.
- **Questions in chat:** When the answer is free text, Ciaobot asks in its reply instead of showing a card with one empty box.
- **Switch chats from the title:** Counts beside the project name show which chats are working or unread. Tap them for the list.
- **Voice:** Dictation and read-aloud keep going when you switch apps, with floating controls on Mac. On iPhone, listening continues while the screen is locked.
- **Voice mode** fits on one row, highlights the phrase being read and reads progress updates through to the answer.
- **Memory Map** opens on topics, which makes large maps readable, and includes linked shared brains.
- **Memory:** All decisions waiting for you are in one list. Captured activity has its own page.
- **Terminal on phones:** More keys, a check before you paste and an easier way back into a session.
- **Usage page:** See the tasks you created, compared with the period before.
- **Delegate to an existing chat:** Assign a task to a chat you already have, without sending a message.
- **Quieter chats:** Routine updates no longer mark a chat as unread, and scheduled runs that archive themselves no longer notify you.
- **Long chats** show their text sooner when you open them.
- **Sending on a phone** closes the keyboard.

### Bug fixes
- A linked folder that would not open, such as one in iCloud, could freeze Ciaobot or block archiving and notes in every chat.
- Chats could stay marked as working after they had finished.
- An approval request from a background agent could disappear before you answered it.
- Finished chats with a linked task could stay under **Needs you** on Home.
- Scheduled chats were not archived automatically after a successful retry.
- Files dragged from Finder could leave the drop area stuck on screen (macOS).
- Default shortcuts took keys needed to type some characters on a Mac ([#4018](https://github.com/raffaelefarinaro/ciaobot/issues/4018))
- Workspace care ignored a **Manual** permission default and ran without asking ([#4209](https://github.com/raffaelefarinaro/ciaobot/issues/4209))
- Two main notes in one project could not be settled from a chat ([#4242](https://github.com/raffaelefarinaro/ciaobot/issues/4242))

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v2.3.1...v2.4.0)

## v2.3.1 - 2026-12-26

**Heads up:**
- **The microphone opens again after each spoken answer in voice mode.** It still sends only when you choose to, and closes after a minute without speech. To go back to one turn at a time, turn off **Listen after replies** in Settings → Voice.
- **iPhone and iPad:** Update the companion app to 1.3.0 for the new voice mode and the translated widgets. Until the App Store offers it, 1.2.0 keeps working.

### New features
- **Hold to talk:** Add something while Ciaobot is working or speaking. Hold the microphone button, or Space on a Mac, and release to send. [Watch hold to talk](https://www.raffaelefarinaro.com/ciaobot/releases.html#hold-to-talk)
- **Paste in the terminal:** On a phone or tablet, tap **Paste** in the key row above the keyboard.
- **Widgets and apps in your language:** The widgets, menus, notifications, Share extension and Siri phrases are now in Italian, German, French, Spanish and Turkish, and so is most of the interface that was still in English.

### Improvements
- In voice mode, Ciaobot says what it is about to do before it starts working, then gives you a short spoken answer. The stock "I'm working on it" phrase is gone.
- Voice mode shows how long you have been speaking, with the same timer as dictation.
- Voice mode on iPhone and iPad listens until you tap **Send** and uses the speech model you chose for dictation. A pause no longer sends your message. **Hands-free mode for future conversations** brings the old behaviour back.
- Copying a voice to your iPhone or iPad shows its progress in the settings row, with **Cancel**, instead of covering Settings.

### Bug fixes
- On iPhone, Fluid Speech Pro could show an error at 100% and ask to be downloaded again although it was installed.
- On a phone, the menu stayed open after you chose a page.
- Weekly proposal feedback was withheld when a note mentioned an ordinary folder path ([#4221](https://github.com/raffaelefarinaro/ciaobot/issues/4221))

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v2.3.0...v2.3.1)

## v2.3.0 - 2026-12-24

**Heads up:**
- **Moving from 1.x on Mac?** Open Ciaobot 2.3.0 and choose **Use Ciaobot on This Mac**. Supported installations can [upgrade directly](https://www.raffaelefarinaro.com/ciaobot/migrate.html#mac). Finish active chats before choosing **Upgrade now**, or choose **Later**. The app verifies a workspace backup, checks startup and attempts to restore the previous installation if the upgrade fails. The migration also preserves chat transcripts ignored by Git.
- **Voice:** Apple handles dictation by default. Install Fluid Speech Pro (about 652 MB) or optional Phonon voices in Settings → Voice on your Mac first. On iPhone and iPad, use companion 1.2.0 build 11 or later and connect over HTTPS to your Mac running 2.3.0. Open Settings → Voice to copy compatible models. Speech processing stays on the device. You can remove each copy independently.
- **Claude Code:** If you use `/claude-api` or `/plugin-authoring`, turn them back on in Settings → Providers → Claude Code → Advanced → Bundled skills.
- **Waiting messages:** After an error or a question, queued messages now go out by themselves once a reply finishes. They used to wait for you. After you press **Stop**, they wait until your next message.
- **Appearance:** Custom colours, body font and text contrast now belong to a colour theme. If you had changed them, your settings are kept as **My theme** under Settings → Appearance & language → Colour theme.
- **Email drafts:** Agents can no longer open a new email draft card. Ask for the draft in chat and copy it into your mail app.
- **Custom integrations:** Update the web app and engine together. If you built a custom chat client, [switch to AG-UI 1.0](https://github.com/raffaelefarinaro/ciaobot/blob/v2.3.0/PWA_API.md#chat-wire-format-ag-ui-10) for live replies and read `events` instead of `items` in paginated chat history. If your scripts call Ciaobot’s MCP tools by name, refresh the tool list and use the grouped actions.

### New features
- **Shared brains by project:** In Settings → Shared brains, link a team folder to selected projects or the whole workspace. **Open setup draft** prepares a chat to organise it. The agent writes shared notes only when you ask. Publishing to Git stays off until you turn it on, and needs an SSH address for the repository.
- **Colour themes:** Pick one of 14 named themes in Settings → Appearance & language, each with a light and a dark side. Choose **New theme…** to make your own.
- **Stuck replies:** When a reply goes silent, the chat shows **Not responding**. Choose **Stop and continue** or **Stop**. If several chats are stuck, Home can restart them together.
- **Archive suggestions:** After a completed answer, you may see **Archive chat**. Choose **Keep chatting** to stop suggestions for that chat. Home also lets you review chats quiet for at least 30 days. You choose which ones to archive. Archiving keeps the transcript and removes chat images.
- **Switch servers on Mac:** Choose a saved server in the title bar. The buttons turn into a menu when space is tight. The current server stays selected until the new connection is verified. Use the **Manage servers** gear to add or rename a server.
- **Artifacts:** Turn an HTML page into an artifact and keep working in the same chat. The pinned preview switches to the saved copy. Your original file stays intact. [Watch the preview change](https://www.raffaelefarinaro.com/ciaobot/releases.html#artifact-chat)
- **Ask from an artifact:** A page can suggest a message, such as “Find cheaper hotels”. Review and edit it, then choose **Send**. Your own draft stays separate.
- **Wait for a pull request:** Ask a chat to watch a pull request on GitHub. It wakes when the pull request changes, such as a failed check, a review or a merge. This needs GitHub’s `gh` command signed in on the computer running Ciaobot.
- **Voice settings:** Choose Apple or Fluid Speech Pro for dictation and pick a voice for spoken replies. On iPhone and iPad, these controls require the upcoming 1.2.0 build 11 or later. [See the voice controls](https://www.raffaelefarinaro.com/ciaobot/releases.html#mobile-voice)
- **Gemini:** Install Antigravity CLI 1.6.0 or later on the host, sign in and choose Antigravity in Settings → Providers for chats and automations.
- **New Chat shortcut (macOS):** Press Option–Command–K in any app to open New Chat. Press it again to hide the panel and keep your draft. [Watch the shortcut](https://www.raffaelefarinaro.com/ciaobot/releases.html#shortcut)
- **Dictation (macOS):** Click the microphone, speak and stop to edit your words before sending. Your Mac transcribes the recording locally. [Watch dictation](https://www.raffaelefarinaro.com/ciaobot/releases.html#dictation)
- **Voice mode (macOS):** Choose **Start voice mode** in an empty composer. Speak, then press Enter or Space to send, and press it again to answer back. Turn on **Hands-free mode for future conversations** in the voice settings to talk without keys. [Watch voice mode](https://www.raffaelefarinaro.com/ciaobot/releases.html#voice)
- **Listen to a reply:** Choose **Listen** on a reply to hear it. **Pause**, **Play** and **Stop** stay above the reply field, and the passage being read is highlighted.
- **Interface language:** Choose English, French, German, Italian, Spanish or Turkish in Settings → Appearance & language.
- **Keep this Mac awake:** Turn this on to keep your Mac available for remote chats and scheduled work.

### Improvements
- **Home chat rows:** Hover a chat to mark it read or unread, or to archive it.
- **Artifacts in a chat** open beside the conversation and carry an **Artifact** badge.
- **Workspace care:** Each item’s action sits on the right, as in Settings.
- **Voice models:** **Remove** is easier to spot. If a Mac doesn’t have a model yet, the message names that Mac. On iPhone and iPad, a download shows its progress and you can cancel it (1.2.0 build 13 or later).
- **iPhone and iPad:** The area behind the clock and battery matches your colour theme (1.2.0 build 12 or later).
- **Long queues:** From three waiting messages, only the next one stays open above the composer. Expand the strip to see the rest.
- **Long chats** with many tool steps open faster and keep your place while older messages load.
- **First setup** asks for one vault folder. On Mac, folder buttons open the standard folder chooser.
- **Empty chats:** Home can delete unused chats that are at least a day old. You confirm first.
- **Project notes:** New projects keep a short main note for what is true now and a log for what happened. Workspace care asks before it sorts existing notes.
- **Commands in automations:** The optional command now explains what it does, with an example. An agent can propose one in a draft automation for you to review and approve.
- **Suggestions:** The agent can suggest a routine or a follow-up after finishing your work. Nothing is created until you agree.
- **Fix this error** opens a chat that already knows which action failed and where.
- **Back on phones:** Swipe from the edge to go back. Your draft and scroll position stay in place.
- **Chat details:** Check context usage and choose **Context ⓘ** to see what loads each turn. **Compact** requests a summary. If a reply omits usage, the meter labels the last reading. Compaction clears it until the next report.
- **Long chats:** Open a completed turn’s Activity to load its detailed steps. Files and Outputs share a list of recorded deliverables. Repository edits stay in Activity.
- **Artifacts:** Manage files, updates and project settings while keeping your preview open. Use **Open chat** to return to the original conversation.
- **Dictation:** A timer and microphone level mark where the words will go, even while you edit elsewhere.
- **Replies:** Claude progress updates stay in Activity. Queued background notifications resume automatically when the chat is ready.
- **Dependencies:** Updated the CSV parser and added bundled Rust dependency notices to the Mac and iOS packaging steps.
- **Command cards:** When a task needs you to run a command, Ciaobot now asks the agent to show the command in the same reply and request only the access needed for that task. For example, checking an inbox only needs read access.
- **Home:** New Chat stays at the top as questions and unread replies arrive below it. Choose **+ Add** next to **Pinned** to pin chats, artifacts and tasks without leaving your draft. [Watch how to pin an artifact](https://www.raffaelefarinaro.com/ciaobot/releases.html#artifact-home)
- **Pinned and At a glance** share a sidebar in wide windows. In a single column, expand **At a glance** below your chats. On phones, pinned chats appear in **Recent chats**. Completed tasks drop out of Pinned and the picker, and reopening a pinned task brings it back.
- A thin line separates your comments on a document or reply from the message you send with them.
- Closing a pinned file preview keeps it closed when the chat reconnects. Open previews skip reloads when the file is unchanged.
- In narrow chats, titles can use two lines. When the controls no longer fit in one row, the gear opens model, attachment and voice options beside the main action.
- On Mac, the connecting screen shows the server name and address while the first page loads. You can switch servers while you wait.
- Queued messages show images, files and comments above your text, just as they appear while you type.
- Stop dictation to insert the finished transcript where you started, even if you typed elsewhere while recording.
- For chats available in Home’s picker, choose **Pin to Home** or **Unpin from Home** in the sidebar chat menu or a narrow chat’s **…** menu. On Home, drag pins to reorder them or use a pin’s **…** menu to move it or **Remove from Home**.
- Home keeps recent results when you return, so it no longer reloads each time. Memory Queue shows reviews and questions that need attention, while captured activity stays available in Memory.
- Large chat history pages can transfer fewer bytes over slower connections using gzip. The full activity history remains available.
- Image thumbnails now show **Image 1**, **Image 2** and so on in selection order, even when uploads finish out of order. Upload progress fills from left to right. A checkmark means the attachment is ready.
- On Home or in the Mac New Chat shortcut, **Remove Finder drop** cancels a pending group of attachments. If an upload was interrupted or the image numbers are unclear, check the draft, reattach missing images and choose **Confirm** before sending.
- Open images from replies in the file viewer. Pin a workspace image, including a PNG screenshot, beside your chat. On a phone, tap the pin to reopen the image.
- Preview HTML files up to 10 MB. For larger files, choose **Download Anyway** to save the original.
- Search Settings to jump to an individual control. On Mac, search for “new chat” to find the global shortcut and the in-app shortcut under Keyboard shortcuts.
- **This Mac** contains local app preferences. **Server** contains restart and folder controls for the connected server. Set workspace defaults under **Chats & models**.
- Open recently used chats from the keyboard and move through them with the arrow keys.
- Follow Claude workflow agents in live activity and chat history.
- Confirm individual facts in Memory and return to the discussion behind an unsure answer.

### Bug fixes
- **Dictation:** On the automatic setting, Ciaobot uses Apple dictation when Fluid Speech Pro doesn’t support your interface language. Settings → Voice tells you when a model doesn’t cover it.
- **Shared brains:** You can paste iCloud Drive folder paths copied from Terminal.
- On touch screens, the **Comment** button no longer sits under the system’s text selection menu.
- Background commands that ended in a later reply no longer count as running.
- **Shared brains:** In Settings → Shared brains → Choose folder, you can paste an absolute path from macOS Terminal into Open path, including escaped spaces and parentheses.
- On a phone, tapping the reply field no longer pulls you to the bottom if you are already scrolling.
- **Stop** now ends a reply that Ciaobot restarted by itself after a failure.
- The “Network unavailable” card goes away once the loop recovers. It also says which run failed and when.
- File links in replies open in the viewer when you use Ciaobot from another device.
- When OpenCode fails because its session database is locked, the chat now says so.
- Editing a comment keeps the cursor where you’re typing.
- On Home, select a **Needs you** row marked **Review command** to read the suggestion in chat. **Type it in a terminal** opens the terminal beside the chat when there’s room. Press Enter to run the command. Closing the terminal brings back your pinned file.
- If the Tasks page fails to download, the sidebar stops showing a loading indicator and the page offers **Reload Ciaobot**.
- If you stop a first reply before any text appears, Ciaobot keeps the session the provider has already accepted. If the agent requests a chat reload during that first turn, Ciaobot can now resume with the session and model the provider reported.
- If a delayed reply starts while Ciaobot is reconnecting to the provider, your new message waits for that reply to finish.
- A successful reply clears an earlier loop failure warning for that chat. The failure stays in run history.
- If a provider reports an error after finishing its answer, the reply stays visible. Expand **Reply kept** to see the error ([#4108](https://github.com/raffaelefarinaro/ciaobot/issues/4108)).
- Failed first messages keep their retry context, and Automations links back to the relevant run chat ([#4109](https://github.com/raffaelefarinaro/ciaobot/issues/4109)).
- Reading older messages no longer causes periodic jumps in the conversation ([#4003](https://github.com/raffaelefarinaro/ciaobot/issues/4003)).
- Connecting to another server on Mac keeps previously saved servers ([#4043](https://github.com/raffaelefarinaro/ciaobot/issues/4043)).

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v2.2.0...v2.3.0)

## v2.2.0 - 2026-12-10

### New features
- **Recent chats from the chat title:** click or tap a chat's title to jump to one of the five chats you opened most recently in that workspace.
- **Link a repository from chat:** the agent can propose linking a repository to a project; you review and confirm it in the app.

### Improvements
- Your messages reach the agent while background work runs, such as a dev server or a background subagent. They no longer wait until it finishes, and Send now works.
- A message the engine queues shows as queued at once, not as a send stuck on Thinking.
- Background progress updates, including Claude Code Monitor events, go into the activity trace instead of appearing as separate replies.
- When a step needs you, such as a sign-in or an install, the agent offers it as a suggested command you can type into the terminal, instead of only pasting it into the reply.
- A failed Claude turn now says why it failed, for example that the agent process stopped or the turn timed out ([#3995](https://github.com/raffaelefarinaro/ciaobot/issues/3995))
- Text files preview automatically up to 10 MiB, and can be shown read-only up to 50 MiB.
- Chats show whether work is running, a retry is scheduled, or the chat needs you to recover it.
- On a phone, the chat header has an Archive button next to its menu.
- Refresh models now sits in the model picker's search field.
- Ciaobot's agent instructions are shorter, so each turn uses slightly less context.

### Bug fixes
- The Mac app's automatic update no longer stops at the "Quit Ciaobot?" dialog (macOS) ([#3994](https://github.com/raffaelefarinaro/ciaobot/issues/3994))
- Opening a chat no longer shows an old copy that ends at your last message with no reply; the current history loads first.
- An open, idle chat no longer re-downloads its history every 15 seconds.
- The chat no longer jumps away from where you were reading when the connection drops and comes back ([#4003](https://github.com/raffaelefarinaro/ciaobot/issues/4003))
- Command shortcuts work again in the Mac app, and Settings shows the active bindings (macOS).
- The New chat project picker stays inside the window and scrolls long project lists.

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v2.1.0...v2.2.0)

## v2.1.0 - 2026-12-09

**Heads up:**
- **Document attachments reach the agent as the original file.** Ciaobot no longer converts Word, PowerPoint, Excel or PDF uploads to Markdown first; the agent reads the file itself. Files you attached before keep working.
- **Schedules, loops and webhooks have the same authority as a turn you type.** What an action may do now depends only on the chat's permission mode and your approvals, not on who started the turn. Schedules an agent creates are limited to 10 live per workspace, at least 5 minutes apart.
- **Mac: switching servers keeps Ciaobot on this Mac running.** Chats and schedules on This Mac continue in the background while the window shows another server, and notifications arrive from every saved server. Stop or start This Mac from the Servers page. Quitting the app still stops it.

### New features
- **Share to Ciaobot from any Mac app:** the macOS Share menu sends text, links, images and files into a new chat on the server and project you choose (macOS).
- **Schedule cards in chat:** when the agent creates or changes a schedule, the chat shows its cadence and next run with a pause switch. Schedules made from the web form are named for you.
- **See what the agent is doing while it works:** the latest interim update stays visible under the Working line, a subagent's current step shows while the main agent waits on it, and invoked skills are named in the trace.
- **Update a provider CLI from Ciaobot:** Home and Settings → Providers → Chat providers run the approved update in a Ciaobot terminal.
- **Dismiss the engine error notice on Home** once you have read it.
- **Guided onboarding for new installs:** first-run setup asks three questions, then opens the guided onboarding.
- **Open a Workspace Care finding's discussion** directly from the finding, including on phones.

### Improvements
- Agents can now raise "needs you" cards (run this command, sign in) and use the chat, task and project tools from any chat, scheduled runs included.
- OpenCode failures say what went wrong (usage limit, expired sign-in, which upstream provider) instead of "could not complete the turn".
- The chat's model picker can refresh the provider's model list, and the list is cached for an hour so the picker opens faster.
- Use in place inserts file and folder paths at the cursor in chat and Home, and Home keeps an unsent draft and its attachments per workspace.
- Memory Queue suggestions keep outcomes rather than progress updates, and each one says what it is based on. Clean Workspace Care runs archive themselves quietly.
- Faster engine and smaller prompts: turns are appended to a per-chat log instead of rewriting the transcript, and tool descriptions are about a third shorter.
- Phones hide Settings sections that only a computer can use, queued messages are simpler, and checked memory history collapses.
- The Mac window's server button sits at the title bar's trailing edge, and General → Notifications explains how to restore blocked notifications (macOS).
- Mac and iPhone widgets use the app's own glyphs and wording, stay within their bounds, and refresh with the tray. Tasks widgets keep to the server and workspace you picked.
- A schedule run that fails because the network is not back yet after sleep is retried.

### Bug fixes
- A usage-limit retry card stayed after you switched the chat to another model; your next successful message now clears it.
- A chat handed over from one provider to another showed only its last few rows.
- A chat could keep showing "Working · Thinking…" after the reply finished, on iPhone and after the app resumed ([#3949](https://github.com/raffaelefarinaro/ciaobot/issues/3949))
- A Claude background subagent showed as Done right after launch and was missing from the running-work count.
- A finished background run was announced twice, with the wrong exit status, and Claude's consecutive replies ran together in one bubble.
- Messages sent just as a turn finished could be lost.
- An image the engine refused (for example over 10 MB) was dropped without a word; it is now named, and refused files no longer offer a "Fix this error" chat.
- On phones the chat could be dragged sideways and the ⋯ menus could run off the screen; item headers now fit on one row.
- A task delegated with a chosen model could start its first turn on a different model.
- Sharing several images from another iPhone app could silently drop some of them.
- Opening a notification could crash the iPhone app.
- Original file downloads were missing for files without a preview, and chats did not always open at the newest message.
- A routine in a workspace with a capitalised name ran in the wrong workspace, and a failed run was reported as if it had not run.
- Skills, commands and agents left in the install root by older versions shadowed the current ones.
- A Mac engine update could fail with "Bootstrap failed: 5: Input/output error" (macOS).
- Web Push failures logged private endpoint addresses.

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v2.0.0...v2.1.0)

## v2.0.0 - 2026-12-06

**Heads up:**
- **On an engine older than 1.10.0?** Install [1.10.0](https://github.com/raffaelefarinaro/ciaobot/releases/tag/v1.10.0) first, reopen your workspace, then follow the [2.0 migration guide](https://www.raffaelefarinaro.com/ciaobot/migrate.html#bridge). Windows stays on 1.10.0; new Mac and Linux installs can start directly on 2.0.
- **Windows is no longer supported.** Ciaobot 2.0 runs on macOS (the Ciaobot app) and on Linux servers (the one-line installer). Windows installs stay on 1.10 and do not update; move your workspace folder to a Mac or Linux machine to keep using it. **Mac:** Ciaobot is now one app download that includes the engine; after this update, Home shows where to get it. **Linux:** `curl -fsSL https://github.com/raffaelefarinaro/ciaobot/releases/latest/download/install.sh | sh`; existing source installs keep working (docs/LINUX.md).
- **OpenCode needs 2.3.2 or newer.** Older versions are refused with a message that says so.
- **Restarts and updates no longer wait for background work.** Programmatic restarts and updates start without waiting for background agents or shells to finish.
- **The Mac app updates itself** through Sparkle. Installs that stay on 1.x do not get the 2.0.0 hop after 2.0.1: reinstall them by hand to get later releases.
- **Messages always queue.** A message sent while a reply runs waits and runs as the next turn. There is no Steer and no "While a reply is running" setting.
- **No background panel.** Subagents show in the chat's activity trace as their dispatch row, with nested tool lines; on OpenCode only the dispatch row shows for now. There is no running list, no Stop for a background shell, no Move to background, no subagent transcript page and no live agent count. Work interrupted by an upgrade restart is not picked up again.
- **Schedules wait for tracked background subagents** and their follow-up turns for up to 30 minutes before judging and potentially archiving the run. If the wait times out, the run is marked as an error and the chat is kept. A background shell alone does not trigger this wait.
- **Ciaobot no longer limits what the agent can touch.** "File access: Workspace only" is gone. Every workspace has the same file access as your user account, within the agent's permission mode, and bypass means full access, including for schedules and webhook runs. The agent CLI's own permission settings (Claude Code `permissions`, OpenCode `permission`) are the only limit. Ciaobot no longer blocks agent file tools from `.env`, `.runtime/` and `secrets/`.
- **MCP is managed in each agent's CLI.** Settings → MCP servers opens `claude mcp` or `opencode mcp`. There are no Ciaobot sign-in cards, on/off toggles or automatic reloads; servers you turned off stay off. A running chat picks up changes after `ciao chat reload` or in a new chat.
- **Google Workspace is no longer built in.** The Google account card, `ciao gws` and the Google skills are gone. Connect Google through your agent instead: Claude's and Codex's own Google connectors, or the Google Workspace MCP server (see https://www.raffaelefarinaro.com/ciaobot/companions.html#google). Existing `secrets/gws*` folders are left in place.
- **Mac: install the 2.0 app once by hand.** Download `Ciaobot-2.0.0.dmg` from this release, open it and drag Ciaobot to Applications. A 1.x install does not update itself to the 2.0 app; after this one manual install, the app updates itself.
- **Moving from 1.x:** https://www.raffaelefarinaro.com/ciaobot/migrate.html

### New features
- **Ciaobot for Mac:** run the engine inside the app, start it at sign-in, and switch between This Mac and saved servers from the menu bar.
- **Headless Linux:** install the engine as a service with the one-line installer; run `ciao update` to update it.
- **Three agent providers:** run chats with Claude Code, Codex or OpenCode using the CLI installed on your machine.
- **Chat questions and handoffs:** answer scoped questions in a chat card, review a mail draft, or open provider settings when a chat needs your input.
- **Memory Queue:** review evidence from archived chats and completed work, draft a note, and confirm exactly what goes into your vault. Memory → Changes shows what changed without being asked.
- **Workspace care:** see the latest care report, unresolved questions and proposed edits under Memory. Open a discussion before applying a change.
- **Shared brains:** link an existing notes folder or Git checkout for reference. Review a specific note before sharing it outside your workspace.
- **Conversation import:** ask a chat to import past Claude Code, OpenCode or Codex conversations. It reads them only when you ask.
- **Separate notes folder:** keep notes in a cloud-synced folder; a temporary disconnection leaves them in place.
- **Chat search and folder browsing:** search active and archived chats, open a linked folder in a docked tile, and inspect changes in a chat’s worktree.

### Improvements
- Settings now has six pages. On Mac, General lets you choose whether Ciaobot starts at sign-in or appears in the menu bar. Workspace includes health checks and memory backup.
- Home can open a draft about recent engine errors on the host computer. Review the draft before sending; debug mode is retired.
- Change permission mode during a chat and open a browser terminal in the workspace you choose.
- Use the Usage page to see activity by project, time and model.
- Inspect a scheduled run that timed out waiting for background work; its chat stays available.
- Open uploaded images in the in-app viewer and attach other file types from the composer.

### Bug fixes
- A completed reply stays visible across a hidden continuation ([#2753](https://github.com/raffaelefarinaro/ciaobot/issues/2753)).
- A failed turn shows its error card once ([#3092](https://github.com/raffaelefarinaro/ciaobot/issues/3092)).
- Opening a chat no longer takes about 10 seconds or flashes the transcript ([#3091](https://github.com/raffaelefarinaro/ciaobot/issues/3091)).
- The chat title rail no longer sticks halfway or skips several chats on one swipe ([#3090](https://github.com/raffaelefarinaro/ciaobot/issues/3090)).
- Stop recovers a chat stuck in the working state ([#3034](https://github.com/raffaelefarinaro/ciaobot/issues/3034)).
- A chat whose registry save failed no longer stays permanently working ([#2938](https://github.com/raffaelefarinaro/ciaobot/issues/2938)), and chat admission recovers cleanly ([#2946](https://github.com/raffaelefarinaro/ciaobot/issues/2946)).
- A deferred retry that fails no longer stays pending forever, and a memory pass pinned by a retry no longer blocks the workspace queue ([#2647](https://github.com/raffaelefarinaro/ciaobot/issues/2647)), ([#2646](https://github.com/raffaelefarinaro/ciaobot/issues/2646)).
- Files with a narrow no-break space in the name, such as macOS screenshots, open ([#2787](https://github.com/raffaelefarinaro/ciaobot/issues/2787)).
- Folder links in chat open the folder browser instead of a blank window ([#2790](https://github.com/raffaelefarinaro/ciaobot/issues/2790)).
- A turn no longer fails when the context-usage lookup hits a closed OpenCode client ([#2780](https://github.com/raffaelefarinaro/ciaobot/issues/2780)).
- Chat tables no longer squeeze columns when the first column holds prose ([#2914](https://github.com/raffaelefarinaro/ciaobot/issues/2914)).
- The chat column no longer flickers on arrow keys in the slash and mention picker ([#2834](https://github.com/raffaelefarinaro/ciaobot/issues/2834)).
- Renaming a chat in the header no longer clips a wrapped title ([#2758](https://github.com/raffaelefarinaro/ciaobot/issues/2758)).
- The model picker can be closed on iPhone ([#3093](https://github.com/raffaelefarinaro/ciaobot/issues/3093)).
- The mobile decision box shows its submit button ([#2601](https://github.com/raffaelefarinaro/ciaobot/issues/2601)).
- Chat update no longer reports a refused permission escalation as success ([#2824](https://github.com/raffaelefarinaro/ciaobot/issues/2824)).
- Backup merges no longer overwrite git-ignored live files such as schedules ([#2764](https://github.com/raffaelefarinaro/ciaobot/issues/2764)).
- File responses no longer freeze the engine after a request replay ([#2890](https://github.com/raffaelefarinaro/ciaobot/issues/2890)).
- A provider update check no longer calls an unknown version up to date ([#2904](https://github.com/raffaelefarinaro/ciaobot/issues/2904)).
- A conversation no longer fails on mixed encrypted provider history ([#2602](https://github.com/raffaelefarinaro/ciaobot/issues/2602)).
- An invalidated provider sign-in names its provider and the fix ([#2648](https://github.com/raffaelefarinaro/ciaobot/issues/2648)).
- Chat details lists OpenCode skills loaded by ID ([#2863](https://github.com/raffaelefarinaro/ciaobot/issues/2863)).
- A note left unverified by an unattended run can be re-verified in an attended chat ([#2848](https://github.com/raffaelefarinaro/ciaobot/issues/2848)), ([#2928](https://github.com/raffaelefarinaro/ciaobot/issues/2928)).
- Existing vaults adopted per root are not offered relocation ([#2845](https://github.com/raffaelefarinaro/ciaobot/issues/2845)), and onboarding into an existing vault repo registers the right vault ([#2619](https://github.com/raffaelefarinaro/ciaobot/issues/2619)).
- Task delegation refuses an unknown model before creating a chat ([#2509](https://github.com/raffaelefarinaro/ciaobot/issues/2509)).
- A stored font scale of 1.2 moves to the new default ([#2715](https://github.com/raffaelefarinaro/ciaobot/issues/2715)).
- A workspace audit reads only that workspace's MEMORY.md ([#2501](https://github.com/raffaelefarinaro/ciaobot/issues/2501)).
- Concurrent schedule writers no longer overwrite each other's changes ([#3068](https://github.com/raffaelefarinaro/ciaobot/issues/3068)).

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v1.10.0...v2.0.0)

## v1.10.0 - 2026-11-06

### New features
- **Needs-you cards:** when a chat needs a decision from you, a card appears above the composer — approve a wider permission mode for that chat, or finish signing in to an MCP server — instead of the agent stalling or describing what to do.
- **Side-by-side chats:** open a second chat in the right-hand tile and keep both live, with ⌘\ (Ctrl+\ on Windows and Linux) to open or close the split.
- **A swipeable title rail:** the chat header is a strip of the workspace's chats. Swipe or use the arrow keys to move between them, and pull the title down to close the chat and go Home.
- **Attachment chips with an upload bar:** files you add show as chips, each with *Loading … N%* then *Processing …*, and Send waits until they are done.
- **Edit a queued message** in the composer before it is sent.
- **New chat shortcuts:** ⌥[ and ⌥] step to the previous or next chat, and a chat can be split, swapped and focused from the keyboard. Option shortcuts now work while you are typing.

### Improvements
- Home lists unread replies before chats that are still working, and the "Continue where you left off" heading is gone.
- The title rail is centred on the chat column with a state track for each chat, and it no longer flashes the previous title after a mouse swipe.
- Chats rise into place when opened, archiving moves you to the next chat, and the sidebar slides out instead of snapping.
- On a phone, a pinned file opens as a compact opener under the chat header, and the header no longer jumps.
- Chat details shows **Compacting** while the provider compacts a long conversation, then refreshes itself.
- Background work no longer raises notification popups outside its own workspace, and automatic memory passes stay silent.
- Each workspace keeps its own `Logs/`, which its agents can read but not write; existing logs are moved into place once, automatically.
- The Memory Map opens without the one-second stalls, and vault review scans links much faster on a large vault.
- A provider that rejects a turn because your credits are exhausted now says so, instead of a generic failure.
- Links in the terminal output open in a new tab.

### Bug fixes
- An open chat keeps its last reply when the engine starts the next turn ([#2557](https://github.com/raffaelefarinaro/ciaobot/issues/2557)).
- A file whose image fails to load now says why, instead of showing a blank box ([#2600](https://github.com/raffaelefarinaro/ciaobot/issues/2600)).
- The HTML Preview no longer says "refused to connect" when the page failed to render; it shows the error ([#2599](https://github.com/raffaelefarinaro/ciaobot/issues/2599)).
- Explicit-only slash skills are invoked again in Claude chats ([#2527](https://github.com/raffaelefarinaro/ciaobot/issues/2527)).
- Notification popups appear only in the workspace they belong to ([#2540](https://github.com/raffaelefarinaro/ciaobot/issues/2540)).

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v1.9.0...v1.10.0)

## v1.9.0 - 2026-11-02

**Heads up:** Macs set up by the Ciaobot Mac app's native installer on 1.8.x cannot update from Settings → Update (the updater cannot find uv). Run **Repair** in the Mac app once it offers it; Repair re-provisions uv and the update path works from then on. Installs made with the one-line `install.sh` are not affected.

### New features
- **Repair for Mac app installs:** the Mac app can repair a broken engine install (tool environment, service, server host, install record) without touching your workspace, chats or vault, and brings the service back on its configured port.
- **Pick the model when delegating a task:** the task board's Delegate sheet now lets you choose the provider and model the new chat runs on.

### Improvements
- The signed release manifest now lists the installer scripts, so the Mac app can verify and install the latest engine itself instead of a pinned version.
- New "How we measure" page on the website with the task-eval results for each release.

### Bug fixes
- Engines installed by the Mac app could not stage an update from Settings or `ciao update` ([#2484](https://github.com/raffaelefarinaro/ciaobot/issues/2484))
- A Mac app install could finish with a service that never started when another process (such as `tailscale serve`) held the service port; it now stops and reports the port instead ([#2480](https://github.com/raffaelefarinaro/ciaobot/pull/2480))

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v1.8.1...v1.9.0)

## v1.8.1 - 2026-11-02

### Bug fixes
- The native Mac install mode (`install.sh --native-install`) failed on a real Mac in two places, both found by a hands-on run on a fresh machine ([#2477](https://github.com/raffaelefarinaro/ciaobot/pull/2477)):
  - Preparing the installer's private environment failed to resolve dependencies, because `http-ece` (needed by `pywebpush`) ships only as source. The environment now stays binary-only except for that one package.
  - The service could start while the setup wizard was still releasing its port, so the engine refused to bind and the install ended with `service_not_ready`. The installer now waits for the wizard and everything it started to exit and for the setup port to be free before it starts the service. It never touches another program's process, and refuses instead if one holds the port.

## v1.8.0 - 2026-11-02

**Heads up:**
- **`ciao run` is gone.** Background commands now use the shells your AI tool already runs in the background, so the `ciao run start|status|cancel` commands, their MCP tools and the old run rows are removed ([#2205](https://github.com/raffaelefarinaro/ciaobot/issues/2205)). Ciaobot deletes the old background-run folder at startup. Anything of yours that calls `ciao run` needs to start a background shell in a chat instead.
- **Schedules made from a chat now use the Automations page's default time zone, not UTC** ([#2449](https://github.com/raffaelefarinaro/ciaobot/issues/2449)). "Every Saturday at 09:00" asked for in a chat now means 09:00 local, like the same schedule made on the Automations page. Pass a time zone explicitly if you want something else. Schedules with a weekday value other than Mon to Sun (full names such as Saturday are accepted) are now refused when you create them, where before they were saved and never ran ([#2442](https://github.com/raffaelefarinaro/ciaobot/issues/2442)).
- **Chats interrupted by a restart now resume on their own.** The switch is on by default; turn it off in Settings → General ([#2128](https://github.com/raffaelefarinaro/ciaobot/issues/2128)).
- **Agents and schedules see only their own workspace's diagnostics** ([#1717](https://github.com/raffaelefarinaro/ciaobot/issues/1717)). `ciao context logs` lists only failed jobs from the asking workspace and leaves out the engine's error and debug logs. In your own schedules, `{{ERROR_LOG}}` becomes a short omission notice and `{{ISSUE_REPORT}}` covers only that schedule's workspace.

### New features
- **Native Mac installer mode:** `install.sh` has a new opt-in mode for the native Mac client: `sh install.sh --version V --native-install --events-fd N --run-id UUID`. It installs a fresh engine and reports progress as bounded NDJSON events on a private file descriptor (`--events-fd`) that only the client holds, not on stdout or stderr, and it never receives credentials. It refuses any existing or partial install instead of repairing, migrating or reloading it, and it takes a machine-wide lock so two runs cannot overlap. It downloads the pinned `uv` as a digest-verified archive instead of piping a downloaded installer into `sh`, checks its downloads before running them, and ends by proving the new engine is up and handing over to the browser setup wizard ([#2337](https://github.com/raffaelefarinaro/ciaobot/issues/2337), [#2338](https://github.com/raffaelefarinaro/ciaobot/issues/2338), [#2339](https://github.com/raffaelefarinaro/ciaobot/issues/2339), [#2340](https://github.com/raffaelefarinaro/ciaobot/issues/2340), [#2401](https://github.com/raffaelefarinaro/ciaobot/issues/2401), [#2402](https://github.com/raffaelefarinaro/ciaobot/issues/2402), [#2403](https://github.com/raffaelefarinaro/ciaobot/issues/2403), [#2404](https://github.com/raffaelefarinaro/ciaobot/issues/2404), [#2405](https://github.com/raffaelefarinaro/ciaobot/issues/2405)). Existing install behaviour is unchanged: without `--native-install` the installer works as before.
- **Notification bell:** a bell in the sidebar header, the collapsed rail and the phone chat header opens a popover of what needs you: failed or waiting automations, tasks to review, update tasks and memory passes that need an answer, and new replies. Its count shows on the bell. Memory suggestions and notes to revisit stay on Home's At a glance.
- **Drag to reorder tasks and projects:** drag task cards within a lane and across lanes (including full ones) on the board, and drag projects in the sidebar. The order is saved per workspace and shared by every device. Touch and keyboard users get Move up/down and a position picker in the actions menu.
- **Resume after restart:** a chat whose turn an engine restart cut off continues by itself and shows a "Continue after restart" notice. Switch it off in Settings → General.
- **Edit a linked task in place:** a task link in a chat reply, a task note or Chat details opens the board's full task editor over the current screen, with no page change. Back closes it, and Back now also closes the file viewer.
- **Running background shells in Chat details:** each native background shell appears with its elapsed time and a Stop button, and a running shell gets a mark on its chat in the sidebar. Claude shells can run up to 24 hours instead of stopping after 30 minutes, and a Claude chat can read its own background task's output.
- **Link to a single memory proposal:** each proposal in review has a stable link, also available from the CLI, that opens the review at that entry in the right workspace.
- **`.ciaoignore`:** list generated files in a `.ciaoignore` in your vault to keep them out of vault lint, the audit and the Memory Map.
- **`ciao note create`:** agents create vault notes with the canonical frontmatter stamped from your category registry, instead of writing YAML by hand.

### Improvements
- Memory review is quieter: proposals that differ only in case or punctuation from ones you already handled are dropped, and the memory pass queues only repository facts the code cannot already tell an agent. Each proposal row says each thing once, names the right heading, and review explains a fact's context ([#2410](https://github.com/raffaelefarinaro/ciaobot/issues/2410), [#2411](https://github.com/raffaelefarinaro/ciaobot/issues/2411), [#2261](https://github.com/raffaelefarinaro/ciaobot/issues/2261), [#2251](https://github.com/raffaelefarinaro/ciaobot/issues/2251)).
- Status marks use one accent colour and tell states apart by shape: working, subagents and background shells are small pixel animations. Home's working status counts only the visible chats of the selected workspace, and the chat and composer edges line up at wide and narrow widths.
- Opening the browser terminal from a chat or project starts a shell. When a linked repository sits beside the workspace, you choose Repository or Workspace first. The terminal's open or closed state follows the chat, and on touch the arrow keys follow what the running program expects ([#1894](https://github.com/raffaelefarinaro/ciaobot/issues/1894), [#2374](https://github.com/raffaelefarinaro/ciaobot/issues/2374)).
- Terminal output is about ten times faster on macOS, and a renderer that stops drawing is reported as such instead of blaming the shell ([#2257](https://github.com/raffaelefarinaro/ciaobot/issues/2257), [#2258](https://github.com/raffaelefarinaro/ciaobot/issues/2258)).
- Context compaction summaries and provider handovers show as compact notice cards, and a handover now truncates an oversized message instead of dropping it ([#2322](https://github.com/raffaelefarinaro/ciaobot/issues/2322), [#2397](https://github.com/raffaelefarinaro/ciaobot/issues/2397)).
- A finished turn collapses its reasoning unless you scrolled away, chat errors show as a compact notice card, and a retried automation or message shows as a "Retry started" notice instead of the full prompt ([#2299](https://github.com/raffaelefarinaro/ciaobot/issues/2299), [#2300](https://github.com/raffaelefarinaro/ciaobot/issues/2300), [#2301](https://github.com/raffaelefarinaro/ciaobot/issues/2301)).
- A failed background run's collapsed card shows why it failed, and Claude and OpenCode background completions draw the same background-run card ([#2197](https://github.com/raffaelefarinaro/ciaobot/issues/2197), [#2202](https://github.com/raffaelefarinaro/ciaobot/issues/2202), [#2204](https://github.com/raffaelefarinaro/ciaobot/issues/2204)).
- Workspace settings and Manage workspaces are one page, Settings → Overview ([#2298](https://github.com/raffaelefarinaro/ciaobot/issues/2298)).
- When a chat offers to add an MCP server, the command is offered in that chat with a link to MCP servers and the next sign-in step, and it targets the active workspace folder ([#2265](https://github.com/raffaelefarinaro/ciaobot/issues/2265)).
- Home's unread preview and the push notification show the final answer the chat shows, as plain text ([#2139](https://github.com/raffaelefarinaro/ciaobot/issues/2139)).
- Opening a chat no longer waits on a registry rewrite, and the proposals list no longer scans the whole vault each time it loads ([#2349](https://github.com/raffaelefarinaro/ciaobot/issues/2349), [#2350](https://github.com/raffaelefarinaro/ciaobot/issues/2350)).
- Agents get vault-relative paths and the full schedule and proposal command reference in their system prompt, which saves exploratory round-trips ([#2441](https://github.com/raffaelefarinaro/ciaobot/issues/2441)).
- The installer announces a generated password only when setup actually created one ([#2162](https://github.com/raffaelefarinaro/ciaobot/issues/2162)).
- Slow requests and event-loop stalls are logged with what was in flight, to make performance reports easier to diagnose ([#2357](https://github.com/raffaelefarinaro/ciaobot/issues/2357)).

### Bug fixes
- A chat opened from a push notification showed your last message instead of the finished reply ([#2214](https://github.com/raffaelefarinaro/ciaobot/issues/2214)).
- Completing or moving a project left its backlinks broken, including in notes without frontmatter or a heading ([#2218](https://github.com/raffaelefarinaro/ciaobot/issues/2218), [#2359](https://github.com/raffaelefarinaro/ciaobot/issues/2359)).
- Vault lint reported false broken links when text contained `] (` ([#2219](https://github.com/raffaelefarinaro/ciaobot/issues/2219)).
- Claude chats lost their claude.ai connectors when the connector list timed out, and recovery was off after every restart ([#2292](https://github.com/raffaelefarinaro/ciaobot/issues/2292), [#2318](https://github.com/raffaelefarinaro/ciaobot/issues/2318)).
- An engine restart killed OpenCode background subagents and never woke the chat; wakes into a chat waiting out a usage limit started doomed turns and overwrote the pending retry ([#2334](https://github.com/raffaelefarinaro/ciaobot/issues/2334), [#2372](https://github.com/raffaelefarinaro/ciaobot/issues/2372)).
- An OpenCode chat could not reload itself because its own foreground shell counted as background work ([#2272](https://github.com/raffaelefarinaro/ciaobot/issues/2272)).
- A background shell on a Claude chat was stopped after 30 minutes ([#2216](https://github.com/raffaelefarinaro/ciaobot/issues/2216)).
- A failed save at the end of a turn left the chat streaming forever ([#2361](https://github.com/raffaelefarinaro/ciaobot/issues/2361)).
- A live question picker in a Claude chat appeared only as a raw trace row ([#2394](https://github.com/raffaelefarinaro/ciaobot/pull/2394)).
- An engine-started chat opened mid-turn showed the empty state instead of its Automation card ([#2285](https://github.com/raffaelefarinaro/ciaobot/issues/2285)).
- Two "continue" bubbles appeared after switching model following a usage-limit error ([#2297](https://github.com/raffaelefarinaro/ciaobot/issues/2297)).
- Chat details "Always loaded" showed a partial total after an engine restart and never recovered ([#2303](https://github.com/raffaelefarinaro/ciaobot/issues/2303)).
- A memory pass left "done" by a restart was never archived and its Home row stuck ([#2291](https://github.com/raffaelefarinaro/ciaobot/issues/2291)).
- Resolving a skill draft from the review queue did not settle the draft, a reworded re-filing of the same skill queued a new row, and no-op note updates reached the proposal queue ([#2412](https://github.com/raffaelefarinaro/ciaobot/issues/2412), [#2413](https://github.com/raffaelefarinaro/ciaobot/issues/2413), [#2414](https://github.com/raffaelefarinaro/ciaobot/issues/2414)).
- Home hid a pending chat retry that the sidebar showed, and the sidebar said "Run failed" when nothing had failed ([#2194](https://github.com/raffaelefarinaro/ciaobot/issues/2194)).
- Chat comment quote cards nested and gained large gaps when a quote spanned a blank line ([#2228](https://github.com/raffaelefarinaro/ciaobot/issues/2228)).
- Running `opencode` or another full-screen program in the browser terminal showed a blank screen and a misleading error ([#2256](https://github.com/raffaelefarinaro/ciaobot/pull/2256)).
- Background runs lost their virtualenv Python and the file-tool guard crashed on a path it could not resolve ([#2188](https://github.com/raffaelefarinaro/ciaobot/issues/2188), [#2208](https://github.com/raffaelefarinaro/ciaobot/issues/2208)).
- Interface fixes: the Google sign-in dialog's buttons were misaligned with two Cancels; small primary buttons were the wrong size and disabled ones turned brown; the chat task note's Mark done was misaligned; toasts covered open dialogs; the closed mobile drawer left its rail focusable; the HTML artifact preview left the phone file viewer half empty; the installed app added the top safe area twice; the queued-message chip ignored the text-size setting ([#2259](https://github.com/raffaelefarinaro/ciaobot/issues/2259), [#2260](https://github.com/raffaelefarinaro/ciaobot/issues/2260), [#2262](https://github.com/raffaelefarinaro/ciaobot/issues/2262), [#2263](https://github.com/raffaelefarinaro/ciaobot/issues/2263), [#2180](https://github.com/raffaelefarinaro/ciaobot/issues/2180), [#2311](https://github.com/raffaelefarinaro/ciaobot/issues/2311), [#2312](https://github.com/raffaelefarinaro/ciaobot/issues/2312), [#2313](https://github.com/raffaelefarinaro/ciaobot/issues/2313)).

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v1.7.0...v1.8.0)

## v1.7.0 - 2026-10-26

**Heads up:**
- **Session insights are always on** ([#1889](https://github.com/raffaelefarinaro/ciaobot/issues/1889)). The Settings toggle and `CIAO_INSIGHTS_DISABLED` are gone, so an install that had turned insights off now runs the memory pass when a chat is archived. Pick the model that runs it in Settings → Overview.
- **Theme and font size are now shared by every device** ([#1896](https://github.com/raffaelefarinaro/ciaobot/issues/1896)). They used to be set per browser; the first browser you open after updating keeps its current values for all of them. Change them in Settings → Appearance.
- **Settings moved.** Settings is split into a Ciaobot group (General, Appearance, Access & devices, Providers, Advanced) and a workspace group (Overview, Skills, Subagents, Commands, MCP servers). Models & providers is now Providers, and Workspaces left the Settings list: use the workspace switcher → Manage workspaces ([#1879](https://github.com/raffaelefarinaro/ciaobot/issues/1879)).
- **The global Google Workspace card is gone** ([#1907](https://github.com/raffaelefarinaro/ciaobot/issues/1907)). A Google account is now linked per workspace in Settings → Overview; accounts no workspace links are no longer health-checked.
- **Agents can no longer complete or delete a task on their own** ([#2068](https://github.com/raffaelefarinaro/ciaobot/issues/2068), [#2069](https://github.com/raffaelefarinaro/ciaobot/issues/2069)). They need you to ask for it and must give a reason, which shows on the task.
- **Updating the Ciaobot Server host (macOS)** ([#1642](https://github.com/raffaelefarinaro/ciaobot/issues/1642)). This release replaces the host with revision 4. Because the app is ad-hoc signed, macOS may ask you to approve Accessibility and Automation again, and possibly the Documents, Desktop or Downloads folder prompt if your workspace lives there. Approve them once after the update.

### New features
- **First-run setup:** a new install opens a guided setup (Location, Runtime, Access & memory, Care, Finish) in the browser. It asks for your main folder first, then the AI tool and an explicit model, file access separately from approval mode, when Workspace care should run and how memory is handled, and ends with an honest summary and a first task. Leave setup at any point and resume it from Home; each new workspace gets its own setup. The macOS and Windows installers now hand over to it on a fresh machine.
- **Browser terminal:** open a real shell on the computer running Ciaobot from any chat or project, from a laptop or a phone. It docks beside the chat like a pinned file, has session tabs, and shows Esc, Tab, Ctrl+C, Ctrl+D and arrow keys on touch screens. It needs only your signed-in session, and it is not sandboxed by File access.
- **Suggested commands:** when the assistant wants you to run something (a login, an install), it shows a "Suggested command — review before running" card you can copy into the terminal. Settings → MCP servers now has a command builder, per-CLI tabs and Run in terminal.
- **Memory handover:** Workspace care records what it would do with each proposed memory or profile fact, and Settings → Overview shows how often that matches your own decisions. Switch handover to Dismiss and accept to let it settle those itself, and undo any of its decisions from History, which shows predicted against actual. Setup offers it for a new workspace; existing workspaces keep their choice.
- **Reasons for decisions:** accepting or dismissing a memory proposal, and completing, deleting or closing a task, asks for an optional "why". The weekly Workspace care run distils your reasons into review rules that the memory pass and task delegation then follow.
- **Settings → Overview:** per-workspace Google account (one row and a Connect dialog), Workspace health, and a Chats and models card with this workspace's model, thinking level, permission mode and insights model.
- **Appearance:** Settings → Appearance sets theme, font size, text contrast, body font (System, Serif or Mono) and your own background and text colours with a contrast check. Four more workspace accent presets sit behind a + swatch.
- **Reorder workspaces:** drag them in Manage workspaces; the order drives the switcher and the 1-9 shortcuts.
- **System prompt in Chat details:** Ciaobot's own system prompt now appears under Always loaded.

### Improvements
- `ciao service start` now waits until the engine is actually up and reports a taken port or macOS folder denial, instead of saying it started ([#1714](https://github.com/raffaelefarinaro/ciaobot/issues/1714), [#1938](https://github.com/raffaelefarinaro/ciaobot/issues/1938)).
- The composer shows background commands as one "N shells" count, like "N agents", with each one's name and age in the popover.
- Chats linked to a task by hand now show the task link in Chat details and the task badge in the sidebar and Home, without implying an agent is working on it.
- Model pickers, including Settings, show readable names such as "GPT-5.6 Luna"; the technical id stays in the tooltip and in search.
- A failed turn's Switch model or Continue with... now retries immediately with the model you pick, and a retried turn appears as a collapsed "Retry started" notice with the original request behind a disclosure.
- Chat details separates context usage from loaded files, collapses Always loaded, and shows branch details at full width; on a narrow pane the details button sits in the header.
- Chat references like `chat-1a2b3c4d` link to that conversation's title, and a URL written in backticks is clickable.
- Completing a task or closing a project is one action with an optional note, in the chat rail, the archive dialog and the closure sheet.
- Proposal review tells entries apart (each row names its bullet and note), shows a live band for an open Discuss chat, and titles those chats "Discuss: ...". Verified entries that only lack a stamp are stamped instead of filed for review.
- The sidebar gives each signal one colour role, uses a compact code badge and clearer glyphs (code mode, tasks, shell runs), and lets project names use the room their idle buttons left.
- Queued-message chips are compact, with Steer all in a header row.
- Memory has a "How memory works" explainer.
- Google setup shows only the next step and labels its account fields; the workspace editor and setup reminder are tidier.
- Workspace-only file access no longer blocks `ciao gws`, `gh` (its config is readable) or the `ciao` CLI's own workspace state, and it hides other Google accounts' secrets from the agent's shell ([#1945](https://github.com/raffaelefarinaro/ciaobot/issues/1945), [#1959](https://github.com/raffaelefarinaro/ciaobot/issues/1959), [#1961](https://github.com/raffaelefarinaro/ciaobot/issues/1961), [#1968](https://github.com/raffaelefarinaro/ciaobot/issues/1968)).
- Setup no longer creates Git history until you ask for it, and unattended memory backup stays off on a new install until you turn it on.
- The installer adds `~/.local/bin` to your shell profile so `ciao` is found; pass `--no-modify-path` to skip it (macOS, Linux).
- Scheduled turns that hit a quota or connection error retry less often (1, 2, 4, then 8 hours) and stay unattended; Workspace care chats no longer trigger their own memory pass.
- Stricter checks on the engine's own surface: scheme-aware origin check, request-size limits on `/api` that leave uploads alone, settings routes that only accept their own keys, and a credential-path guard that also covers nested paths and `.env.*` files.

### Bug fixes
- A resend or reconnect could run a message twice or show it twice: a resend of a queued, steered or sent-now message started a second turn, a duplicate echo cleared the live answer, a message deferred over a dead socket showed two bubbles, and a turn that died before reaching the provider duplicated your next message and lost its own ([#1715](https://github.com/raffaelefarinaro/ciaobot/issues/1715), [#1716](https://github.com/raffaelefarinaro/ciaobot/issues/1716), [#1794](https://github.com/raffaelefarinaro/ciaobot/issues/1794), [#1861](https://github.com/raffaelefarinaro/ciaobot/issues/1861)).
- A Claude connection that hung while starting was never retried and the turn simply timed out ([#1860](https://github.com/raffaelefarinaro/ciaobot/issues/1860)).
- Running background subagents did not show until you reopened the panel, and the composer counted OpenCode background shells as agents ([#1664](https://github.com/raffaelefarinaro/ciaobot/issues/1664), [#2044](https://github.com/raffaelefarinaro/ciaobot/issues/2044)).
- Per-turn numbers were wrong or missing: the context meter vanished after a reload, an archived chat lost each turn's usage, model and duration, a stopped turn showed 0 in / 0 out, and OpenCode chats counted their tokens several times over ([#1992](https://github.com/raffaelefarinaro/ciaobot/issues/1992), [#2052](https://github.com/raffaelefarinaro/ciaobot/issues/2052), [#2053](https://github.com/raffaelefarinaro/ciaobot/issues/2053)).
- OpenCode shell commands such as `ciao file surface` never added files to the chat's Files list ([#2030](https://github.com/raffaelefarinaro/ciaobot/issues/2030)).
- `ciao` was "command not found" after install on a shell without `~/.local/bin` on its PATH ([#1741](https://github.com/raffaelefarinaro/ciaobot/issues/1741)).
- Ciaobot could not be installed on Windows on Arm; the engine now runs as x64 there ([#2058](https://github.com/raffaelefarinaro/ciaobot/issues/2058)).
- Moving a workspace into Documents could roll back after a two-minute wait with no explanation; macOS access denial is now detected and reported (macOS) ([#1756](https://github.com/raffaelefarinaro/ciaobot/issues/1756)).
- Stopping Ciaobot Server while it was starting could still launch the engine (macOS) ([#1642](https://github.com/raffaelefarinaro/ciaobot/issues/1642)).
- Settings → Workspace health stayed on "Scanning workspace health..." when you opened Settings directly ([#1748](https://github.com/raffaelefarinaro/ciaobot/issues/1748)).
- A deleted vault-backed project that failed part-way could restore links to notes that were already gone ([#1713](https://github.com/raffaelefarinaro/ciaobot/issues/1713)).
- Links to local files that Ciaobot refuses to open looked clickable but did nothing; they are now plain text, or open the file through the engine.
- The chat details button covered the transcript on a phone, and moving focus off a queued message opened the keyboard on narrow screens ([#2031](https://github.com/raffaelefarinaro/ciaobot/issues/2031), [#1867](https://github.com/raffaelefarinaro/ciaobot/issues/1867)).
- A scheduled turn retried after an error was replayed as if you had sent it, which queued a memory pass ([#2035](https://github.com/raffaelefarinaro/ciaobot/issues/2035)).

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v1.6.1...v1.7.0)

## v1.6.1 - 2026-10-21

### New features
- **Sign in on this computer:** forgot the dashboard password? The login page on the computer running Ciaobot now signs you straight in, and Settings → PWA password there lets you set a new one without the current one.
- **Provider updates on Home:** a housekeeping tile tells you when Claude or OpenCode is behind the version this release was tested with, with Copy and Update in Terminal buttons (also in Settings → Models).
- **Welcome card:** a one-time "Your Ciaobot" card on Home shows your workspace folder, password and AI tool, plus a "Use on your phone" link to Other devices.
- **Task peek:** task links in a chat open the task in a read-only peek over the current view instead of leaving the chat.
- **Delete a vault-backed project with its notes:** deleting a project can now remove its vault folder too, cleaning up links to it from other notes.
- **Workspaces in Desktop, Documents or Downloads (macOS):** these folders now work as workspaces when the engine runs under Ciaobot Server.app.

### Improvements
- The live "Working" activity in a chat is a single row you can expand, instead of a growing list.
- Setup warns when your workspace sits inside iCloud Drive, Dropbox, Google Drive or OneDrive.
- If macOS denies folder access or another program holds the port, Ciaobot says so on startup instead of restarting in a loop; the installer names the port that is taken.
- Links the assistant writes to pages inside Ciaobot open in the app, and the File access settings have a direct link.
- Completing a task is one action with an optional note, and the assistant can delete a task when you ask it to.
- The assistant knows which workspace it is in and what it may change, and agent shells no longer stop to ask for git or GitHub credentials.
- Recently used chats keep their Claude process warm, so replies start faster after a pause.
- Opening a chat shows a placeholder while it loads, and only files opened from a chat are docked beside it.

### Bug fixes
- When several permission or question prompts were waiting, approving or answering them could deliver only one ([#1616](https://github.com/raffaelefarinaro/ciaobot/issues/1616), [#1619](https://github.com/raffaelefarinaro/ciaobot/issues/1619)).
- Permission and question prompts from OpenCode sub-agents never appeared ([#1617](https://github.com/raffaelefarinaro/ciaobot/issues/1617)).
- A reconnect could send the same message twice or repeat a finished answer ([#1645](https://github.com/raffaelefarinaro/ciaobot/issues/1645)).
- An answered permission stayed in the live step label ([#1618](https://github.com/raffaelefarinaro/ciaobot/issues/1618)), and a second answer to an already-answered prompt reported success ([#1624](https://github.com/raffaelefarinaro/ciaobot/issues/1624), [#1635](https://github.com/raffaelefarinaro/ciaobot/issues/1635)).
- A wrong current password in Settings → PWA password signed you out ([#1583](https://github.com/raffaelefarinaro/ciaobot/issues/1583)).
- A fresh install showed "Workspace care did not run when expected" on Home and listed the General project note to revisit ([#1578](https://github.com/raffaelefarinaro/ciaobot/issues/1578), [#1579](https://github.com/raffaelefarinaro/ciaobot/issues/1579)).
- A slow remote connection was shown as the engine being offline.
- Chats with many sub-agents slowed down while they ran ([#1652](https://github.com/raffaelefarinaro/ciaobot/issues/1652)).
- A failed engine update or workspace move did not say which step failed ([#1571](https://github.com/raffaelefarinaro/ciaobot/issues/1571), [#1596](https://github.com/raffaelefarinaro/ciaobot/issues/1596)).

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v1.6.0...v1.6.1)

## v1.6.0 - 2026-10-20

**Heads up:**
- **The critique panel is gone.** `/critique`, `ciao critique` and the Settings → Models & providers → Critique panel were removed ([#1552](https://github.com/raffaelefarinaro/ciaobot/issues/1552)). The bundled `/critique` command is removed from your workspace on the next sync; a copy you edited yourself stays and will no longer run. Ask Ciaobot for a second opinion in chat instead.
- **The bundled `visual-plan` skill is gone** ([#1553](https://github.com/raffaelefarinaro/ciaobot/issues/1553)). Plans are still written as local Markdown; use a workspace skill if you want the old approval-gate workflow.
- **The task board no longer has "Changed since delegated" or Send update** ([#1365](https://github.com/raffaelefarinaro/ciaobot/issues/1365)). A task the agent reports done goes straight to review, and done tasks are never shown as overdue.

### New features
- **Link a project to a local git repository:** the project page links a checkout, and chats in that project then know its branch, uncommitted changes and `AGENTS.md`.
- **Code mode:** a chip beside the chat title loads the linked repository's skills, instructions and write access. It stays on once the chat has messages, and the agent can switch it on itself and continue the turn.
- **Steer a running turn:** queue a message while Ciaobot is working, then choose Queue or Steer. A steered message reaches the running turn; Send now releases waiting messages after a Stop.
- **Move a running OpenCode call to the background:** the composer control keeps a long tool call or subagent running after the turn ends.
- **One-click engine update:** Settings → General replaces Stage then Apply with Update & restart.
- **Link a chat to a task** from the CLI or the board; archiving a delegated chat asks whether the task is complete.
- **Open in Terminal on the host:** Run and Open in Terminal buttons for a browser on the computer running Ciaobot.
- **Automations retry a transient network outage** instead of recording a failure, and show Retrying until the next attempt ([#1525](https://github.com/raffaelefarinaro/ciaobot/issues/1525)).
- **Home rail:** alerts sit beside the composer, and failing automations appear in At a glance.
- **A new orange default accent**, with a yellow warning color and a neutral accent while a chat loads.

### Improvements
- **One Chat details panel at every width**, with repository, code mode and "Always loaded" context in one place, and turn facts on one line under each reply.
- A chat shows only the final reply: the live Activity stays open while the turn runs and collapses to "Worked for…" when it lands.
- Background agents and shell runs get distinct glyphs, one composer status, and their own rows; subagents appear as one trace row each.
- The task board uses fixed 310px lanes with Done behind a tab, calmer cards with a project · date line and one agent action, and a near-full-screen editor with in-place description and note bubbles.
- The Settings pane header names the current tab, and touch targets across menus, dialogs and detail pages meet 44px.
- OpenCode chats stop re-sending the 12K Ciaobot instructions after an engine restart or idle reclaim ([#1428](https://github.com/raffaelefarinaro/ciaobot/issues/1428)).
- The Claude CLI now stays alive between turns, so reconnects no longer stall for up to a minute or lose context usage ([#1402](https://github.com/raffaelefarinaro/ciaobot/issues/1402)).
- `ciao chat reload` restarts the provider, so changed MCP servers, plugins and skills actually load ([#1531](https://github.com/raffaelefarinaro/ciaobot/issues/1531)).
- Google Workspace skills now confirm before sending a reply or forwarding, mark mail and files as untrusted, and drop the dead `--sanitize` and `gmail-watch` commands ([#1468](https://github.com/raffaelefarinaro/ciaobot/issues/1468)).
- A workspace with no linked Google account no longer reaches the personal account ([#1467](https://github.com/raffaelefarinaro/ciaobot/issues/1467)), and `ciao gws` in a chat is locked to that workspace's account ([#1483](https://github.com/raffaelefarinaro/ciaobot/issues/1483)).
- Shipped prompts now agree on memory writes, categories, `updated:`, schedule targets and the local API, so the assistant stops giving conflicting instructions ([#1461](https://github.com/raffaelefarinaro/ciaobot/issues/1461)).
- `ciao-capabilities` is now an index with reference files, so "what can it do?" answers stay current ([#1472](https://github.com/raffaelefarinaro/ciaobot/issues/1472)).
- Archived chats in a linked project can file repository-scoped facts and learnings.

### Bug fixes
- The file panel no longer reports success when you dismissed the file ([#1425](https://github.com/raffaelefarinaro/ciaobot/issues/1425)).
- `ciao project create` now scaffolds the project's vault note ([#1350](https://github.com/raffaelefarinaro/ciaobot/issues/1350)).
- Frontmatter containing `---` no longer truncates a note, and writes emit valid YAML ([#1352](https://github.com/raffaelefarinaro/ciaobot/issues/1352)).
- A native permission or question form whose provider died no longer leaves the chat deadlocked ([#1513](https://github.com/raffaelefarinaro/ciaobot/issues/1513), [#1516](https://github.com/raffaelefarinaro/ciaobot/issues/1516)).
- Restart and Stop now count chats holding an open question or permission card ([#1512](https://github.com/raffaelefarinaro/ciaobot/issues/1512)).
- Scheduled runs that hit a transient network outage recorded "ok"; they now retry ([#1525](https://github.com/raffaelefarinaro/ciaobot/issues/1525)).
- An automation failure in one workspace no longer turns the sidebar icon yellow in another ([#1376](https://github.com/raffaelefarinaro/ciaobot/issues/1376)).
- Moving a workspace now rewrites vault paths in schedule prompts ([#1414](https://github.com/raffaelefarinaro/ciaobot/issues/1414)).
- The stale-`.env` tile no longer asks the agent for values it cannot read ([#1457](https://github.com/raffaelefarinaro/ciaobot/issues/1457)).
- Startup triage no longer proposes public GitHub issues from unattended runs ([#1455](https://github.com/raffaelefarinaro/ciaobot/issues/1455)).
- Skill-proposal decisions no longer suppress later unrelated findings ([#1380](https://github.com/raffaelefarinaro/ciaobot/issues/1380)).
- The system automation model picker now loads its catalog ([#1383](https://github.com/raffaelefarinaro/ciaobot/issues/1383)).
- Debug logging no longer writes the session cookie to the server log ([#1388](https://github.com/raffaelefarinaro/ciaobot/issues/1388)).
- An unauthenticated local route (`/api/open-chat/{id}`) is gone ([#1520](https://github.com/raffaelefarinaro/ciaobot/issues/1520)); loopback-only routes now check the Host and same-origin ([#1518](https://github.com/raffaelefarinaro/ciaobot/issues/1518)); Settings → Connect only opens a terminal for a browser on the engine's computer ([#1508](https://github.com/raffaelefarinaro/ciaobot/issues/1508)).
- OpenCode tool results no longer appear twice, and failed tools are marked failed ([#1416](https://github.com/raffaelefarinaro/ciaobot/issues/1416)).
- OpenCode 2.x inventory reads no longer go through a shared background service that can be an older version ([#1393](https://github.com/raffaelefarinaro/ciaobot/issues/1393)).
- Home stays on reload and when switching workspace.

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v1.5.0...v1.6.0)

## v1.5.0 - 2026-10-12

**Heads up:**
- **Settings → MCP is now read-only.** It lists the MCP servers Claude Code and OpenCode are configured with, and shows their live status in running chats. It no longer adds, edits or deletes servers or their keys. Add and sign in to a server with the provider's own CLI from the workspace folder: `claude mcp add` / `claude mcp login`, or `opencode mcp add` / `opencode mcp auth`. Servers you already set up keep working.
- **Schedule commands:** an agent can now attach a shell command to a schedule only from a chat in bypass mode. In any other mode, add the command yourself in the schedule's edit card ([#1284](https://github.com/raffaelefarinaro/ciaobot/issues/1284)).

### New features
- **Compact a chat on demand:** a Compact button beside the context meter (Work details, and the side rail on wide screens) shrinks the chat's history when it is getting full.
- **Install help from Home:** when your browser does not offer an install prompt, the Home setup card links to the install steps for every platform, and it marks the step as done once the app is installed.

### Improvements
- A chat limited to its workspace now knows which folders it can use, and tells you where to change that (Settings → Workspaces → Edit → File access) when something is out of reach.
- Ciaobot opens faster: the first page loads less up front, and the archive and Settings load their data when you open them.
- A chat that stops on a weekly or monthly usage limit now retries once a day (up to a week), and it shows under "needs you" on Home with the error and what to do next. A newer run of the same routine replaces the old one.
- Uploaded documents keep their original file in the project folder next to the Markdown version, and the agent can read the original PDF too.
- Settings → MCP shows one status row for each running chat, instead of starting servers to check them.
- Sandboxed MCP servers launched through `npx` now start.
- When a project is closed, its memory pass runs on the model of the project's last-used chat, as archived chats already do.
- On narrow panes the chat title sits above the project name instead of both being cut off. On phones the chat header is a single row.
- Settings shows one scope badge per row, puts the capability card near the top, and keeps the side rail at 1280px wide ([#1294](https://github.com/raffaelefarinaro/ciaobot/issues/1294)).

### Bug fixes
- Memory backup's "Set up in Ciaobot" chat could not reach the Ciaobot data folder when the workspace's file access was Workspace only, so it could not create the backup repository ([#1328](https://github.com/raffaelefarinaro/ciaobot/issues/1328))
- Provider usage-limit errors showed "Unknown error — The operation did not complete" instead of a quota card ([#1292](https://github.com/raffaelefarinaro/ciaobot/issues/1292))
- Stopping a turn sent "Background agents finished" when no background agents had run ([#1290](https://github.com/raffaelefarinaro/ciaobot/issues/1290))
- After Stop, the spinner could start again on a turn that had already finished, for up to 10 seconds on OpenCode
- Your first message showed twice after switching a chat to another provider or forking it
- Creating a project from the sidebar left you on Home instead of opening the project ([#1293](https://github.com/raffaelefarinaro/ciaobot/issues/1293))
- When a schedule command timed out, the processes it had started kept running and its partial output was lost ([#1283](https://github.com/raffaelefarinaro/ciaobot/issues/1283))
- An in-app update from v1.3.0 did not move to the new Ciaobot Server login item, and a failed rollback could leave no server host at all (macOS) ([#1281](https://github.com/raffaelefarinaro/ciaobot/issues/1281), [#1282](https://github.com/raffaelefarinaro/ciaobot/issues/1282))
- A memory pass that you stopped and then continued was never archived
- A tool error that mentions a quota, such as "disk quota exceeded", was shown as a provider error

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v1.4.0...v1.5.0)

## v1.4.0 - 2026-10-10

**Heads up:** on macOS, the background service now shows as "Ciaobot Server" in System Settings → General → Login Items. The update replaces the server host, so if you had granted it Accessibility or Automation access, macOS asks once more.

### New features
- **Command schedules:** a schedule can run a shell command first and only opens a chat when the command prints something or fails, so routine checks with nothing to report cost no model time. Set it in the schedule's Command field.
- **claude.ai connectors per workspace:** turn your Claude account's connectors (Slack, Jira and the rest) off for a workspace in Settings → Workspaces. Claude chats there then start lighter and faster.

### Improvements
- Lower token use across the board:
  - OpenCode chats no longer resend Ciaobot's instructions on every turn.
  - The end-of-chat memory pass is skipped for fully automated runs, and never loads claude.ai connectors.
  - The schedule attention check runs on a small model.
  - Agents page through long chat and proposal lists instead of loading them whole.
- Archived chats now list the tools each turn used.
- Automations defer editing application code or Ciaobot's runtime files to you, and never print secret values into a chat.
- Agents wait for CI or other agents in the background instead of polling in the chat.
- Delegating a task now needs at least a sentence of description, so the agent does not have to come back and ask what to do.
- `ciao service status` shows the interpreter the service is actually running, and `ciao service restart` picks up an edited service definition (macOS).

### Bug fixes
- Chats that hit a provider's weekly usage limit no longer retry every hour for the rest of the week ([#1259](https://github.com/raffaelefarinaro/ciaobot/issues/1259))
- Vault commands run by automations could write to a different workspace's vault than the chat's own; they now follow the active workspace and refuse a conflicting target ([#1265](https://github.com/raffaelefarinaro/ciaobot/issues/1265))
- A stopped reply with several steps reloaded with its paragraphs run together ([#1246](https://github.com/raffaelefarinaro/ciaobot/issues/1246))
- Some older archived chats hid the reply when the message contained a code block and a pasted heading ([#1247](https://github.com/raffaelefarinaro/ciaobot/issues/1247))
- `ciao service restart` kept running the old service definition after it was edited (macOS) ([#1270](https://github.com/raffaelefarinaro/ciaobot/issues/1270))

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v1.3.0...v1.4.0)

## v1.3.0 - 2026-10-09

**Heads up:**
- **The agent works inside the workspace folder by default ("Workspace only"):** it can no longer read or change other files on your computer. If a workflow needs more, switch it in Settings → Workspaces → File access. On Windows the default stays "Whole machine". On Ubuntu 23.10 and later, follow the one-time sandbox setup in the Linux guide.
- **Webhook triggers no longer have their own permission mode:** events now run in the mode a new chat starts in (Settings → Models & providers), so if that default is bypass, webhook events run in bypass too. If you created a webhook trigger before this release, webhooks, workspace archive and rename will fail until you delete `.runtime/webhooks.json` in your workspace and create the trigger again.

### New features
- **File access per workspace:** confine the agent and its shell to the workspace folder, or allow the whole machine. Each workspace row in Settings shows which one it uses.
- **Rename a workspace** from Settings → Workspaces → Edit. Projects, automations and chats follow the new name.
- **Task resolutions and progress notes:** marking a task done asks how it was resolved, and an in-progress task keeps a log of progress notes from you or the working agent. Ciaobot learns from both, and can propose a reusable skill for you to review.
- **Project closure notes:** closing a project asks whether it was completed or stopped and records a short note in the project document for Ciaobot to learn from.

### Improvements
- Settings → General opens with Updates (a compact "Up to date" when there is nothing to install), followed by app install, notifications and keyboard shortcuts.
- The task board has horizontal lanes and refreshes on its own, with no manual Reload.
- Google Workspace setup is a step-by-step checklist, with sign-in first and terminal commands under Advanced.
- Accepting a project or people note folds the change in as one edit instead of rewriting the note.
- Update task history collapses finished rows.
- Schedule times on the Automations page and in the sidebar are shown in your local time, like Home; a schedule's own timezone is named in its detail.
- The message action reads "Fork" instead of "Fork from here".
- The send button says what it does ("Send" or "New chat") for screen readers.
- The website links to these release notes.

### Bug fixes
- An archived chat showed a reply only up to its first code block ([#1241](https://github.com/raffaelefarinaro/ciaobot/issues/1241))
- Links to files in a chat failed to pin, and the viewer closed ([#1167](https://github.com/raffaelefarinaro/ciaobot/issues/1167))
- Answering an OpenCode permission request after it expired showed "not found" ([#1170](https://github.com/raffaelefarinaro/ciaobot/issues/1170))
- Accepting a category proposal failed when one of its notes was missing ([#1157](https://github.com/raffaelefarinaro/ciaobot/issues/1157))
- The background service showed the wrong app identity in macOS settings ([#1156](https://github.com/raffaelefarinaro/ciaobot/issues/1156))
- `ciao setup` repeated folders in the service's `PATH` ([#1199](https://github.com/raffaelefarinaro/ciaobot/issues/1199))
- Stopping a reply kept it on screen, but part of it was missing after a reload ([#1223](https://github.com/raffaelefarinaro/ciaobot/issues/1223))
- The message footer could name the helper model (Haiku) instead of the model you picked ([#1224](https://github.com/raffaelefarinaro/ciaobot/issues/1224))
- An archived chat still offered "Archive chat" ([#1225](https://github.com/raffaelefarinaro/ciaobot/issues/1225))
- An Update task history row said "Since Ciaobot 0.0.0" ([#1228](https://github.com/raffaelefarinaro/ciaobot/issues/1228))
- Settings → General's "On this page" list could leave out Main workspace ([#1227](https://github.com/raffaelefarinaro/ciaobot/issues/1227))

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v1.2.1...v1.3.0)

## v1.2.1 - 2026-10-08

### Bug fixes
- Re-running the installer to update or repair a v1.2.0 install stopped with "Ciaobot.app manages the engine on this Mac"; it now runs normally (macOS) ([#1141](https://github.com/raffaelefarinaro/ciaobot/issues/1141))

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v1.2.0...v1.2.1)

## v1.2.0 - 2026-10-07

**Heads up:**
- **Password protection is always on:** `PWA_AUTH_REQUIRED` is gone, so an install that ran without a password now asks for one. Set it in Settings → PWA password.
- **Some `.env` settings moved to Settings → General:** `PWA_HOST`, `CIAO_LOG_LEVEL`, `CIAO_DEV_MODE` and `CIAO_APP_REPO`. Your values are imported once at startup; after that `.env` is ignored for them.
- **Claude sign-in:** a set `ANTHROPIC_API_KEY` no longer counts as signed in. Sign in from Settings → Models & providers or with `ciao auth`.
- **First-run setup** now works only from the machine Ciaobot runs on, not from another device.
- **Moving an install:** editing `CIAO_WORKSPACE` in `.env` never moved it; use Settings → Main workspace → Move.

### New features
- **Workspace task board:** a To do / In progress / In review / Done board for each workspace, with drag between columns, an autosaving task editor, and `/tasks/<id>` links that open the task in place; the same tasks are available from the `ciao task` command.
- **Delegate tasks to an agent:** hand a task to an agent in an ordinary chat, follow its progress and log from the task, review the result, and mark it done; approved tasks feed what Ciaobot learns. Delegated chats and task tags also show on Home and in the sidebar.
- **Webhook triggers:** under Automations, create a trigger with its own URL and secret so an external system (a failing build, for example) starts a chat in your workspace. Each trigger keeps a history of the events it accepted.
- **Import past conversations:** bring in Claude Code and OpenCode history from onboarding or Memory, choose what to share, and review the extracted memory proposals before anything is saved.
- **Move your main workspace:** Settings → Main workspace → Move... relocates the whole install, with a dry-run plan first and automatic rollback if anything fails (macOS, Linux, Windows); `ciao workspace-move` does the same from a terminal.
- **Customizable keyboard shortcuts:** turn workspace shortcuts off or rebind them in Settings, and choose whether Enter sends a message. Preferences are shared across your devices.
- **Pinned files follow you across devices:** the files pinned beside a chat stay in sync between browsers.
- **Insights model per provider:** choose the Session insights model separately for each provider in Settings.

### Improvements
- Message actions (Copy, Fork from here, time, model, tokens) appear on hover instead of on click, and fit on one line on a normal-width pane.
- The login page now says it wants your password, shows where to find it, and explains failed or rate-limited attempts in plain words.
- Background runs have names, and Work details shows each one's log with a Stop button; the Work details panel is easier to read.
- A chat that stops because the provider login lapsed shows how to sign in again; a missing OpenCode shows an install step, like Claude does.
- Settings lists the skills each CLI ships.
- Project chats are listed newest first, and an unread chat that needs you shows one dot instead of two.
- Esc closes an open dialog or menu before it leaves Settings or Automations.
- A loading skeleton replaces the blank screen on first loads.
- Restarts finish faster when a provider turn is still running.
- On macOS, the service now runs under a signed Ciaobot Server host, installed during setup and kept in step by updates.
- Memory curation replaces superseded notes instead of piling on annotations.
- `gws` in a chat uses the workspace's Google account.

### Bug fixes
- A Stop pressed just as a turn started was lost, and a stopped turn could replay its retry later ([#1109](https://github.com/raffaelefarinaro/ciaobot/issues/1109))
- A whitespace-only queued follow-up re-ran the previous prompt ([#1102](https://github.com/raffaelefarinaro/ciaobot/issues/1102))
- Queued follow-ups parked after an error or a question had no chip to edit or remove and were sent silently with the next message ([#1108](https://github.com/raffaelefarinaro/ciaobot/issues/1108))
- Clicking Home after visiting Settings or another page reopened the previous chat and its pinned file ([#1116](https://github.com/raffaelefarinaro/ciaobot/issues/1116))
- A `ciao` command run inside a background command could pick up a stale install ([#1013](https://github.com/raffaelefarinaro/ciaobot/issues/1013))
- An "After this update" card kept offering an archived chat as open ([#1052](https://github.com/raffaelefarinaro/ciaobot/issues/1052))
- The "legacy env ignored" housekeeping tile could not be cleared ([#1134](https://github.com/raffaelefarinaro/ciaobot/issues/1134))
- A scheduled run on an OpenCode free-tier model logged an error trace on every dispatch ([#1066](https://github.com/raffaelefarinaro/ciaobot/issues/1066))
- `ciao setup` told Windows users to add the wrong folder to PATH, and `install.ps1 -NoStart` printed a command that broke on a profile path with a space (Windows)

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v1.1.0...v1.2.0)

## v1.1.0 - 2026-10-03

**Heads up:**
- **Settings → Automations tab removed:** the Session insights switch is now in Settings → General.
- **Built-in subagents removed:** researcher, secretary and memory are deleted on upgrade. Your own subagents are kept.
- **Web-research skill removed:** web pages are read with your provider's own web fetch.
- **Fewer stock memory categories:** Person, Project, Place, Idea, Resource, Journal and Note. Categories your notes already use stay available.

### New features
- **Windows 11 (preview):** install with a one-line PowerShell command, run the engine as a per-user sign-in task, and update it in place. Windows 11 only; see the Windows guide in the docs.
- **After this update:** a Home card group offers short, per-release tasks for your workspace (for example cleaning up Learnings or re-homing people notes). You can start, resume, hide and reopen them, and finished ones are marked done from their own evidence. Task history is kept.
- **Note verification:** the nightly care run now checks stale notes against evidence, applies fixes it can back up, and files the rest as proposed edits you can preview. Memory review, history and the memory map show each note's and each fact's verification state, and note changes are revision-checked with undo.
- **Complete a project:** in vault review, a project note has a Complete button that archives it and repoints links to it.
- **Lessons into skills:** lessons learned in a chat are routed to your own skill, a stock skill or a new skill proposal, with the originating chat linked, and settled findings clean up Learnings.md.
- **Start at sign-in:** Settings → Home shows and controls whether the engine starts when you sign in.
- **Memory-first onboarding:** the welcome chat explains your memory categories, asks the workspace's purpose and your working style, and seeds what it learns.
- **Use Ciaobot as an app:** a permanent Settings → Home card explains installing the web app on each platform.

### Improvements
- The engine no longer needs Node.js to install or run.
- Home actionable notices open in separate closable windows, with a control to bring them back. Memory To decide states each reason once per note and shows facts as plain prose without repeated neighbours.
- Selecting a chat message draws a thin accent outline and no longer scrolls the transcript. The comment box is tinted per workspace and Home sections are evenly spaced.
- Settings asset tabs follow the selected workspace, and the critique panel and extension settings are explained in place.
- The new-chat project picker is skipped when the project is already known, and an automatic memory pass no longer pops a toast when it ends.
- The Update tile points at Settings, where the update runs.
- OpenCode in bypass mode runs glob and grep without an approval card, and the install message now points at OpenCode 2.x.
- Backups cover schedules.json and vault Logs notes explicitly, and a coverage gap is no longer reported as a backup failure.
- Agents no longer get per-turn entity hints in the prompt; recall uses search.
- Credentials are kept out of the snapshot taken before a workspace re-root.

### Bug fixes
- The closing reply of a chat was folded into Activity after reloading history, hiding the answer ([#630](https://github.com/raffaelefarinaro/ciaobot/issues/630))
- A chat could stay stuck on "streaming" after a reply finished, and messages could arrive out of order ([#781](https://github.com/raffaelefarinaro/ciaobot/issues/781))
- A message queued behind a running turn showed its answer under the previous turn's bubble.
- The engine ran out of file descriptors (Errno 24) and stopped accepting connections ([#972](https://github.com/raffaelefarinaro/ciaobot/issues/972))
- Stopping a Claude reply showed an unknown error, and the archive kept an internal diagnostic instead of the partial text ([#952](https://github.com/raffaelefarinaro/ciaobot/issues/952), [#967](https://github.com/raffaelefarinaro/ciaobot/issues/967))
- An idle chat's connection was dropped and reconnected every 14 seconds ([#847](https://github.com/raffaelefarinaro/ciaobot/issues/847))
- Literal HTML typed in a user message rendered as markup and the text disappeared ([#867](https://github.com/raffaelefarinaro/ciaobot/issues/867))
- Agent turns and background commands could run an older `ciao` from PATH instead of the running engine ([#989](https://github.com/raffaelefarinaro/ciaobot/issues/989), [#995](https://github.com/raffaelefarinaro/ciaobot/issues/995))
- Settings → Restart (from source) failed when git had no user identity ([#851](https://github.com/raffaelefarinaro/ciaobot/issues/851))
- Settings → MCP servers ran a stdio server's command and arguments together with no space ([#850](https://github.com/raffaelefarinaro/ciaobot/issues/850))
- A workspace's own `.mcp.json` servers were never added to its allowed MCP servers ([#863](https://github.com/raffaelefarinaro/ciaobot/issues/863))
- A memory-curation run that could not start was recorded as ok ([#866](https://github.com/raffaelefarinaro/ciaobot/issues/866))
- `ciao setup` reported success when the memory step failed, and `python -m ciao` did nothing ([#790](https://github.com/raffaelefarinaro/ciaobot/issues/790), [#791](https://github.com/raffaelefarinaro/ciaobot/issues/791))
- The comment popover could run off the right edge of the screen.

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v1.0.1...v1.1.0)

## v1.0.1 - 2026-09-28

### New features
- **Automatic memory backup:** Ciaobot commits and pushes your vault and workspace data to your Git repository every five minutes while it is running. Set it up, pause it, check status or back up now from Settings → Memory backup, with a guided setup chat or a copyable setup prompt.
- **Skill improvement suggestions:** after a conversation is archived, the memory pass can propose evidence-backed improvements to the skills you own. Accepting one opens an improvement chat that edits the existing skill, and the suggestion tracks whether it is in progress, interrupted or applied.
- **Share into Ciaobot:** on the installed app, send text, links or files from the OS share sheet into Ciaobot; nothing reaches an agent until you add it to a draft and send. The app icon also gains New chat, Memory and Automations shortcuts, and the file viewer can share a file natively where the device supports it.

### Improvements
- Memory's Suggested and To revisit pages are now one **To decide** page with All, Suggested and To revisit filters.
- Settings → Other devices detects your Tailscale Serve address automatically, so you no longer need to type the trusted HTTPS address.
- Skill suggestions come only from the memory pass; the weekly skill-reflection schedule is retired.
- The actions under a selected message now sit as a footer attached to that message, including on phones.
- Starting a chat shows an honest connection state with plain-language startup phases instead of a 0% boot screen.
- The Agent context panel shows the project brief the model actually receives, and the Work details panel scrolls without a visible scrollbar.
- The model picker refreshes its list each time it opens.
- Requests that arrive through a proxy are no longer treated as local, so local-only controls (such as the menu-bar feed and setup-token redemption) are refused to them.
- Open in default app is shown only when you use Ciaobot on the machine it runs on.
- The mobile chat header is tidier: the Archive button is an icon and the breadcrumb stacks on narrow screens.
- The memory map starts from the same layout on every load.

### Bug fixes
- A chat answer sometimes stayed blank until you opened Activity ([#630](https://github.com/raffaelefarinaro/ciaobot/issues/630))
- Git sync, conflict resync and backup could run at the same time, and a failed commit was reported as success ([#674](https://github.com/raffaelefarinaro/ciaobot/issues/674), [#680](https://github.com/raffaelefarinaro/ciaobot/issues/680))
- One archived conversation appeared twice on Home, as a memory pass and again under "tidying up" ([#687](https://github.com/raffaelefarinaro/ciaobot/issues/687))
- Safari and iOS never received push notifications because Apple rejected them; the Settings test-notification button is removed.
- Sending from Home asked for the project again even though the project chip already named it, and left the sent text in the new chat's composer.
- Chats started from Home did not get a Claude-generated title.
- Opening a project link directly showed "No files yet".
- On a narrow window between 600 and 768px the menu button printed over the page name.
- Sidebar chat and project menus could open off the bottom of the window.
- The model picker could show no OpenCode models when the engine was under load.
- Notes under automations, and notes sharing a common file name, were matched as unrelated entities.
- The selected chat row showed a second accent bar on top of its highlight.
- Chat file lists no longer show temporary files.

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v1.0.0...v1.0.1)

## v1.0.0 - 2026-09-28

Ciaobot 1.0 is a single terminal-installed engine that you use from the browser: workspaces, projects and chats, durable vault memory, schedules, subagents and a task board on Claude Code or opencode, reachable from your phone over Tailscale or a VPS. This release retires the macOS app and adds in-app updates.

**Heads up:**
- **macOS app users:** Ciaobot.app is gone and is no longer built or updated. Migrate once with `curl -fsSL https://github.com/raffaelefarinaro/ciaobot/releases/latest/download/install.sh | sh -s -- --migrate`. It moves your service to the engine, keeps your workspace and runtime data, and removes the old app. The one-liner without `--migrate` refuses to run while the app manages the engine.
- **Client/host (node) mode is removed:** there is no longer a separate client app, a Device page or a connected-clients list. Open the engine's address in a browser on any device (Settings → Other devices lists the addresses).
- **OpenCode users:** OpenCode 2.0.16 or newer is required. Older servers are no longer supported.
- **Environment variables removed:** `CIAO_WORKSPACES` (the workspace list now lives only in Settings), `CIAO_ALLOWED_ORIGINS` (a reverse proxy must forward `X-Forwarded-Host`) and the `CIAO_INSIGHTS_*` variables. Remove them from `.env`; the model for insights is still chosen in Settings.
- **Removed features:** read-aloud and voice dictation, Apple on-device models (an "Apple" insights model now reads as Automatic), and the Home review-queue tile.

### New features
- **In-app updates:** Settings shows an update with progress. Running chats are drained first, the swap runs detached, and a failed update rolls back; an interrupted one resumes on restart. Chats that were waiting resume after a cancelled update.
- **One-line engine installer and `ciao service`:** install or migrate with a single command, then start, stop and restart the service with `ciao service`. A Home setup card walks through install and notifications.
- **Engine offline screen:** when the engine is unreachable the PWA shows a recovery screen and reconnects without a reload.
- **Push to every device:** notifications reach all your devices, with a test-notification button and an Other devices card (Settings) listing the engine's addresses.
- **Memory categories:** Memory → Categories lists the note types in your vault and lets you edit them. Ciaobot can also propose new categories from clusters of similar notes, and agents write typed notes using them.
- **Memory pass as a chat:** each workspace has a Memory project where the memory pass runs as an ordinary chat you can open, follow and answer, with its own guardrails, replacing the one-shot insights pipeline.
- **Archive workspaces:** Settings → Workspaces → Archive sets a workspace aside without merging anything into your primary workspace; restore it from Archived workspaces.
- **Open archived chats read-only:** archived chats open with their summary and "Continue in new chat".

### Improvements
- Memory is redesigned: its sections (Suggested, To revisit, Map, Retired, History) are in the sidebar, the map fills the pane with a docked note tile, and each suggestion states its change (new note, add to a note, merge, move) with an inline diff.
- Accepting a people fact for an existing person note folds it into that note instead of asking you to merge by hand.
- "Talk about it" on a suggestion keeps a link to its chat and shows an open chat button.
- Settings merges providers into one models & providers tab, with the long connector and skill lists collapsed.
- The core interface gets a layout pass: page grid, docked pinned file, back and forward navigation, a cleaner Work details rail and flat Google Workspace account rows.
- Dialogs, menus and popovers handle focus and dismissal more consistently.
- OpenCode runs on the V2 server API, with explicit approval for search tools and retryable permission and form prompts.
- Remote access is hardened: same-origin checks on every connection and stricter handling of local-only controls.
- The update tile on Home leads with the update button.
- Workspace-reroot refusals now say which vault folders block them.

### Bug fixes
- Claude chats often showed 100% context in the message footer when the chat was far from full.
- Background-agent notices could mark the wrong tasks as finished, or lose context after `/compact` ([#502](https://github.com/raffaelefarinaro/ciaobot/issues/502)).
- A chat repeated a full report after a background agent finished and the parent had already written it.
- An archived chat opened to a blank page ([#619](https://github.com/raffaelefarinaro/ciaobot/issues/619)).
- Selecting text in the file viewer and pressing Comment left Add comment and Cancel unclickable.
- Deleting a workspace silently moved its projects and notes into your primary workspace; it is now Archive.
- A workspace added or archived in Settings could revert after a restart when `CIAO_WORKSPACES` was set.
- Long critique model names ran outside their card on phones, and Option-key shortcut labels were wrong on Mac.
- The re-root plan could refuse without saying why ([#521](https://github.com/raffaelefarinaro/ciaobot/issues/521)).

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/v0.18.1...v1.0.0)

## v0.18.1 - 2026-09-23

### Changed
- Merge pull request #518 from raffaelefarinaro/chore/sync-develop-v0.18.0 (`bc111da0`)
- Exclude completed projects from vault review queue (`64df3422`)
- Require frontmatter on every vault note the agent writes (`3f47e499`)
- Show the model that did the turn's work in the chat footer (`4f23a23e`)
- Improve memory proposal quality: route known entities, drop session noise (`49951935`)
- Remove clusters and bridge notes from the memory map (`50435cdd`)
- Release review fixes for the proposal routing and vault review changes (`a2c7d10d`)
- Keep review rows and unresolved project names instead of dropping them (`3f300486`)
- Address Codex review on #522: keep facts reviewable instead of guessing (`e2c0de47`)
- Check session-write evidence in the named file only (`ec6ac33a`)
- Narrow the stem shortcut and recognise completed-project moves (`9e831b38`)

### Fixed
- Fix silent drops and edge cases found reviewing the release fixes (`228b0148`)

## v0.18.0 - 2026-09-22

### Added
- feat(recall): close the negation and abstention gaps in the evidence drill-down (`9fdd5821`)
- feat(memory): preview a proposal's exact change before accepting it (`505b0e80`)
- feat(insights): wire the structured extraction path to fact candidates (`d92e79cc`)
- feat(memory): make an edited accept undoable from History (`f7dd0398`)
- feat(linux): add VPS hosting support (`6ed6ef00`)
- feat(agent-surface): add the ciao agent CLI and its loopback dispatcher (S0) (`11489026`)
- feat(agent-surface): delete three operations and land the post-experiment fixes (S1) (`59cf1ba9`)
- feat(agent-surface): migrate the rare admin group to the CLI (S2) (`bbdc8955`)
- feat(agent-surface): migrate the chat lifecycle group to the CLI (S3) (`30ed3b22`)
- feat(agent-surface): migrate background runs and schedules to the CLI (S4) (`1a20f246`)
- feat(agent-surface): empty the MCP catalog by migrating the hot-loop group (S5) (`56ceab3f`)
- feat(agent-surface): rewrite hot-loop callers to ciao command wording (S5) (`69fc902f`)
- feat(control-plane): file_surface suggests nearest paths on a miss (Q-08) (`d1af1480`)
- feat(agent-surface): add GET /api/agent/status and drop the /mcp mount (S6) (`4cd29182`)
- feat(settings): replace the ciaobot-fastmcp row with an Agent CLI status panel (S6) (`8b552b97`)

### Changed
- Merge pull request #478 from raffaelefarinaro/chore/sync-develop-v0.17.0 (`0c7d6486`)
- refactor(web): extract the proposal action result type and decision recorder (`fcc1810c`)
- Merge pull request #479 from raffaelefarinaro/fix/issue-452 (`9b783774`)
- Merge pull request #480 from raffaelefarinaro/fix/issue-460 (`eab1d234`)
- Merge pull request #484 from raffaelefarinaro/fix/issue-446 (`7caa47cb`)
- Merge pull request #483 from raffaelefarinaro/fix/issue-456 (`c2ed1388`)
- Merge develop into fix/issue-459 (`a010d916`)
- Merge pull request #482 from raffaelefarinaro/fix/issue-459 (`2f61fb2c`)
- Merge branch 'develop' into fix/issue-453 (`c6ab81d1`)
- Merge pull request #481 from raffaelefarinaro/fix/issue-453 (`999f89e4`)
- Merge pull request #487 from raffaelefarinaro/fix/issue-485 (`095cdbf9`)
- Merge pull request #488 from raffaelefarinaro/fix/issue-486 (`7b4feac6`)
- Merge pull request #489 from raffaelefarinaro/fix/catch-up-client-node (`0d3938c7`)
- refactor(web): type the proposal accept outcomes (`d71e02c9`)
- refactor(web): extract the chat composer and completed-turn Activity row (`9e37971f`)
- Merge pull request #492 from raffaelefarinaro/fix/453-outcomes (`6985a113`)
- Merge pull request #493 from raffaelefarinaro/fix/490 (`341b2822`)
- Merge pull request #494 from raffaelefarinaro/fix/453-chatpanel (`fb7104f8`)
- Merge pull request #495 from raffaelefarinaro/fix/loose (`fab0e71e`)
- refactor(web): split annotations and pure chat helpers out of the projects store (`22e41538`)
- refactor(web): extract the Settings MCP tab into a composable and a panel (`5bba165c`)
- Merge pull request #496 from raffaelefarinaro/fix/453-stores (`5fe7bee3`)
- Merge remote-tracking branch 'origin/develop' into fix/453-settings (`77b5982b`)
- Merge pull request #497 from raffaelefarinaro/fix/453-settings (`d3ff3b04`)
- refactor(web): extract the chat transcript read path out of routes_api (`1c96e3dc`)
- Merge pull request #498 from raffaelefarinaro/fix/453-routes (`5d1cef41`)
- Merge pull request #491 from raffaelefarinaro/raffaelefarinaro/linux (`028887fb`)
- Merge branch 'develop' of https://github.com/raffaelefarinaro/ciaobot into develop (`240f7db5`)
- perf(web): stop rebuilding the known-path rules once per text span (`bbd04cf3`)
- refactor(chat): extract the subagent completion watcher from ProjectChatManager (`8f4e7d18`)
- Merge pull request #504 from raffaelefarinaro/docs/sync-and-port-accuracy (`bb593fd5`)
- Merge remote-tracking branch 'origin/develop' into fix/499-500-501 (`6e1b48cb`)
- Merge pull request #503 from raffaelefarinaro/fix/499-500-501 (`c441a359`)
- refactor(workspace): make AGENTS.md the only workspace guide (`a5c6470e`)
- Merge pull request #505 from raffaelefarinaro/fix/vault-lint-memory-root (`f934bfc7`)
- Merge pull request #506 from raffaelefarinaro/raffaelefarinaro/issuereach (`4e6271f4`)
- Merge pull request #507 from raffaelefarinaro/feat/agents-md-guide (`18fb6dc4`)
- Remove the re-entry chat summary feature (`b2a3cd10`)
- Merge origin/develop into raffaelefarinaro/removeSummary (`83bf3dad`)
- Merge pull request #509 from raffaelefarinaro/raffaelefarinaro/removeSummary (`65d60c2d`)
- memory-curation: add weekly guide-body review to Workspace care (`b5b5830c`)
- Use the on-device Foundation Model for a backfill pre-filter and dictation correction (`6eb9cfd6`)
- refactor(agent-surface): move operations into a shared module-level table (S2a) (`cf8a4265`)
- refactor(agent-surface): collapse the core prompt to the single CLI-first file (S5) (`6fcc7649`)
- refactor(agent-surface): remove the MCP transport and rename the shared core (S6) (`2ffc7cbe`)
- Merge pull request #508 from raffaelefarinaro/raffaelefarinaro/mcpvscli (`c527400d`)
- Merge pull request #510 from raffaelefarinaro/raffaelefarinaro/mcpvscli-s1 (`0a29944f`)
- Merge pull request #512 from raffaelefarinaro/raffaelefarinaro/mcpvscli-s2 (`9b93a455`)
- Merge pull request #513 from raffaelefarinaro/raffaelefarinaro/mcpvscli-s3 (`9a5eeddd`)
- Merge pull request #515 from raffaelefarinaro/raffaelefarinaro/mcpvscli-s5 (`02e840bc`)
- Merge pull request #516 from raffaelefarinaro/raffaelefarinaro/mcpvscli-s6 (`ca9a08ca`)

### Fixed
- fix(mcp): label the usage aggregation window and harden telemetry writes (`c01e6ee4`)
- fix(memory): type the reconcile decision and offer a retry from review (`37d2efb1`)
- fix(memory): validate evidence against a fact-candidate v1 record (`a9b40116`)
- fix(memory): reach the reconcile retry from the review queue (`c9a1fb3d`)
- fix(triage): gate startup triage on the report's own has_issues (`09cabc82`)
- fix(schedules): treat an interrupted run as a missed slot (`61c4a022`)
- fix(schedules): skip startup catch-up on a client node (`aaa48fac`)
- fix(linux): address review findings on update guidance and unit quoting (`fca05116`)
- fix(schedules): correlate a run's outcome with the dispatch that produced it (`9084c989`)
- fix(memory): byte-exact undo, learning source on accept, card strip at phone width (`3ec9083c`)
- fix(linux): pin bundled-app test to macOS and make workspace private (`6134715b`)
- fix(linux): keep WorkingDirectory literal, refuse backslashes (`fdeea17c`)
- fix(linux): fail closed when server type is unknown before restart (`e9ed309f`)
- fix(linux): stage systemd unit in a root-owned private directory (`da7521de`)
- fix(linux): skip macOS desktop rebuild in Linux dev deploys (`e9363fe3`)
- fix(linux): keep application code administrator-owned (`ceb1ba60`)
- fix(preflight): tighten OpenAI key regex to avoid INDEX.md false positive (`da618020`)
- fix(chat): give the CLI-envelope vocabulary one home (`666f20e7`)
- fix(chat): key the notification summary on the record's opening tag (`cd6f649d`)
- fix(chat): a completion is a record that opens with the notification tag (`4616660a`)
- fix(workspace): commit the guide rename, and stop telling agents to write CLAUDE.md (`d1c83580`)
- fix(client): settle a stopped turn and surface a lost host connection (`5ee44cc2`)
- fix(vault): count a root-level MEMORY.md as a memory root (`3323533e`)
- fix(chat): dedupe the Outputs list and collapse it into links (`73b01881`)
- fix(settings): repair the Google account card layout (`5740c89b`)
- fix(ui): keep the model picker inside the viewport (`8f5c5c70`)
- fix(workspace): commit every guide change, and stop fuzzy-resolving the guide probe (`ad9d54cc`)
- fix(workspace): fix the injected prompt and stop the merge corrupting regions (`a918f77b`)
- fix(client): keep a stopped turn unread-free and the outage notice single (`872a799c`)
- fix(workspace): never follow a symlink when writing the guide backup (`2d799ce6`)
- fix(client): key the banner on a mounted ChatPanel, not the URL (`88d52671`)
- fix(agent-surface): apply the S0 review and security-review findings (`eb93917e`)
- fix(agent-surface): address the PR 508 review comments (`80bc020d`)
- fix(agent-surface): address the second PR 508 review round (`eec5c81e`)
- fix(agent-surface): address the third PR 508 review round (`8a6fc8d2`)
- fix(agent-surface): make --chat optional on send/stop/continue, defaulting to the calling chat (`929ab392`)
- fix(agent-surface): recall guidance abstains when a narrower search cannot recover an omitted qualification (`e5eb2333`)
- fix(agent-surface): fail closed on compound CLI commands and preserve pre-existing memory on cleanup (`5afe0c82`)
- fix(agent-surface): address S2 code-review findings (`66fbe9d4`)
- fix(agent-surface): default chat surface is CLI, keeping migrated ops reachable (`65847b7b`)
- fix(agent-surface): keep MCP default and inject the CLI token on both surfaces (S2 security review) (`e2807c21`)
- fix(agent-surface): keep the still-MCP-exposed destructive tool gated in opencode auto (`e00b10dc`)
- fix(agent-surface): address S5 code-review findings (`71572b59`)
- fix(agent-surface): preserve the file-surface event and harden suggestions for the CLI surface (`c65ed2a2`)
- fix(agent-surface): keep lifespan shutdown cleanup in a finally block and retarget the renamed doc (`9acb05e5`)
- fix(agent-surface): remove the argv auto-approval (security P1, S6) (`829fea43`)
- fix(agent-surface): require the ciao prefix for the CLI file-surface touch (`784e21db`)
- fix(agent-surface): keep chat stop/continue target-explicit and harden the comparison runner (`d40e77cc`)
- fix(agent-surface): address the S6 review round (`4fb68e3e`)
- fix(agent-surface): let explicit ciao file surface paths bypass the shell heuristic; retire INTEGRATIONS MCP runtime notes (`fa9d60da`)
- fix(agent-surface): recognize newline-separated surface commands and evaluate opencode's effective bash action (`aa9f0c86`)
- fix(release-gate): scope file_surface, gate agent route to loopback, harden preview/guide/proposal paths (`baf8b9e8`)
- fix(workspace): keep the live side's regions when merging guides (`24fdca78`)
- fix(tests): mock the dictation gate in the correct() fail-open tests (`e22882ef`)
- fix(release-gate): no write-through on external guide links, quote-aware MCP args, order-tolerant slug test (`46fce8e0`)
- fix(pwa): tokenize mid-argument quotes in MCP server args (`8b7cab8d`)
- fix(release-gate): skip correction when the fit truncates, merge non-alias agent links (`968cd614`)
- fix(release-gate): two-way polarity, figure agreement, cited corrections, empty argv (`2ebcd62f`)

### Maintenance
- docs: correct skill-sync targets, runtime port and skill-owned data (`41098c41`)
- docs(capabilities): catalog the memory-proposal preview and edited-accept undo (`b0f77813`)
- docs(chat): name the notification-reading limits left to #502 (`84bae2e3`)
- docs: correct three claims the PR review caught (`f2728b84`)
- docs: three more overpromises, including one the last commit added (`fcc559d4`)
- docs(architecture): describe both stages of the notification rule (`b0551ea9`)
- docs(stock): correct the Claude model list and warn against pinning it (`74dcb4ee`)
- test(agent-surface): relax a source-grep assertion for the S2a operation-table indentation (`9fc13be5`)
- test(agent-surface): update the opencode test for the dropped _chat_system_instructions parameter (`2c8c0b3a`)
- test(agent-surface): port tests to the CLI-only surface and delete the MCP-transport suite (S6) (`9ef094ea`)
- test(eval): port the approval contract to the CLI ask-class invariant and document /api/agent/status (`2d89aeee`)
- docs: rewrite MCP.md as AGENT_CLI.md for the CLI-first model and update references (S6) (`0305ffd1`)
- test(docs): point the proposal-CLI doc contract at AGENT_CLI.md and restore the exception note (`adcda9fe`)

## v0.17.0 - 2026-09-18


- **Agent surface is now CLI-only (S6 of the MCP-to-CLI migration).** Ciaobot's own control plane is `ciao <noun> <verb>` in the managed provider shell; the MCP adapter and `/mcp/` mount are removed. `McpSessionRegistry`/`McpPrincipal` become `AgentSessionRegistry`/`AgentPrincipal` (a one-release `McpPrincipal` alias is kept), `McpUnavailableError` becomes `AgentSurfaceUnavailableError`, and the Settings "ciaobot-fastmcp" row becomes an "Agent CLI" status panel fed by `GET /api/agent/status`. The D-13 argv allow/ask rules and the server-side control-plane floor are the permission model.
### Added
- feat(security): deny the agent its own workspace credentials and runtime state (`f25482b2`)
- feat(providers): reclaim a chat's provider once it has been idle (`bb42e7b9`)
- feat(review): talk about a retirement candidate before deciding (`30b86eff`)
- feat(curation): compute the nightly worklist, then budget and serialize it (`39f15fbc`, #461)
- feat(recall): add a scoped evidence drill-down for truncated snippets (`8d93ef22`, #460)
- feat(memory): flatten Review to one navigation level and lead with the decision (`3246108b`, #447)
- feat(security): deny the agent its own workspace credentials and runtime state (`d8b61bbb`)
- feat(providers): reclaim a chat's provider once it has been idle (`2460894b`)
- feat(review): make the retirement queue precise enough to act on (`68be35aa`)
- feat(review): retire the improve_link disposition (`63eac1be`)
- feat(review): send an unlinked row hunting for its missing links (`c86ed809`)

### Changed
- Merge pull request #439 from raffaelefarinaro/chore/sync-develop-v0.16.1 (`2df522a4`)
- Merge pull request #442 from raffaelefarinaro/raffaelefarinaro/fix-issue-440-deepseek (`6bbb2996`)
- Merge pull request #443 from raffaelefarinaro/raffaelefarinaro/fix-issue-441-deepseek (`0a76bd73`)
- SYS-03: isolate FTS database by install (`55658067`)
- UX-02: separate proposal queue states (`47d5f667`)
- AI-05: fail safe on lock loss (`5e4351f9`)
- UX-01: make memory map keyboard and touch accessible (`28ce7f38`)
- AI-01: document memory and unattended execution policy (`3d125949`)
- SYS-01: bound heavy vault reads off loop (`6cc43925`)
- AI-04: add behavioral evaluations (`8ccee63b`)
- AI-02: make archive processing resumable (`b5a17cb2`)
- Merge pull request #475 from raffaelefarinaro/raffaelefarinaro/retirement-discuss (`2498929d`)
- style(desktop): cargo fmt the empty-drop guard (`06478e50`)
- refactor(web): extract the proposal queue's domain logic from routes_api (`e07b93f6`)

### Fixed
- fix(schedules): log classifier parse failures as warnings, not tracebacks (`b4215148`)
- fix(config): align auto_sync_on_start fallback with disabled default (`576110c5`)
- fix(config): fail closed on non-affirmative auto-sync values (`f7987ec9`)
- fix(review): resolve General before switching workspace, and put it back (`b3b55497`)
- fix(review): restore the chat, not just the workspace, on a failed switch (`1c56cdc9`)
- fix(git): stop leaking file descriptors when a git command times out (`68ba7326`)
- fix(memory,archive): release review fixes, with regressions (`a11664c4`)
- fix(archive): make deleting an archived chat stick (`1bb511e6`)
- fix(archive): repair jobs already stuck, not just new ones (`2ea1c053`)
- fix(review): stop "Still true" from damaging the note it verifies (`357581c7`)
- fix(review): finish the "nothing to stamp" signal and the list sorting (`2eb53562`)
- fix(review): make the stamp failure message true, and the guards reach (`23a958dd`)
- fix(receipts): keep a redone resolution from erasing the one it replaced (`00b6f09c`)
- fix(review): make the retirement workflow keep the promises it prints (`e8d4cce6`)
- fix(eval,archive): close the approval-bypass holes the evaluator missed (`d167c8ac`)
- fix(review): stop the ledger recording notes that never left (`434cfd78`)
- fix(receipts): settle a removal by count, and check the journal before promoting (`795dd48b`)
- fix(archive): keep job manifests private, and block the stage being resumed (`04e19aa6`)
- fix(triage): stop re-reporting old failed job runs forever (`6d694415`, #476)
- fix(mcp): bound the tool-call telemetry log and cache the usage aggregate (`5bc926c4`, #452)
- fix(memory): queue uncertain reconciliation instead of appending (`168b5225`, #459)
- fix(memory): defer when the reconcile planner itself raises (`d8e2d6ea`)
- perf(search): make the per-search index pass and the graph scan proportional to the work (`f7b691fb`, #450)
- fix(chat): stop dropping a message queued as the turn ends (`c63539bb`)
- fix(memory): require source evidence before auto-saving a region fact (`59fc2365`, #456)
- fix(review): rename the section computed off the prop's name (`fe95bb93`)
- fix(review): keep the review panels' promises when a step fails (`5fed1b90`)
- fix(memory-map): stop a stale return-focus target and a one-note path (`39506b23`)
- fix(review): bound the temp-file prefix in bytes, and stamp from one parse (`2697deaf`)
- fix(receipts): settle the row a failed region write opened, drop dead code (`8f8f7010`)
- fix(tests): stop the auto-sync config tests writing the developer's ~/.ciao (`dbb852cb`)
- fix(tests): stop 51 tests minting a token in the developer's ~/.ciao (`5447a649`)
- fix(curation): make the nightly lease actually serialize its run (`69075538`)
- fix(proposals): guard promotion ordering on both accept paths (`23e2b6c6`)
- fix(review): keep a failed provider teardown observable, refuse undecodable notes (`f3b4c40d`)

### Maintenance
- chore(mcp): retire the deprecated loop tools and compatibility surface (`08d9a6b0`)
- chore(deps): patch sharp and vitest for the open advisories (`debf4519`)
- docs(pwa): drop the retired defer disposition from the review route (`0ffaebf3`)
- docs(capabilities): qualify what keep actually stamps (`d229f0b2`)
- docs(mcp): correct the tool count the loop retirement left stale (`362be562`)
- refactor(web): extract the chat workflow's domain rules from project_chats (`c75ba217`, #453)
- test(web): add a small real-browser regression suite (`57c83de5`, #448)

## v0.16.1 - 2026-09-05

### Changed
- Merge pull request #436 from raffaelefarinaro/chore/sync-develop-v0.16.0 (`add97fec`)
- perf(setup): stop spawning a login shell on every wizard poll (#432) (`4f8960e1`)
- perf(vault): one row decision no longer costs three vault scans (#431) (`fa9cb822`)
- refactor(web): one TabBar, and one age ladder (#433) (`47b0c987`)

### Fixed
- fix(desktop): identify the ciao shim by resolved path, not substring (#434) (`343ce3fc`)
- fix(chat): hand the result announce back, stop predicting the nudge (#430) (`153b7fc4`)
- fix: release-gate review findings on the five issue fixes (`6d67b9d9`)
- fix: second-pass review findings, with the tests the fixes needed (`656972bc`)
- fix(chat): bound how long a result announce can stay parked (#437) (`9267c6cd`)
- fix(chat): cancel the deadline with its drain, and stop conflating decline with supersession (`f7749b96`)
- fix(chat): make supersession actually stay quiet, and release on Stop (`7d12fc71`)
- fix(chat): put the live-turn guard in the release, not at each call site (`d1c2f8fe`)

### Maintenance
- docs(chat): stop overstating what the drain's release covers (`e6ff55d2`)
- docs(chat): drop the dead guard and stop overstating the trade-off (`0862117e`)
- docs: record what v0.16.1 changed in the module map (`09ab6e53`)

## v0.16.0 - 2026-09-05

### Added
- feat(skills): warn instead of rejecting an oversized SKILL.md on import (`9f625395`)
- feat(memory): attended retirement UI for stale vault notes (`9322d372`)

### Changed
- Merge pull request #419 from raffaelefarinaro/chore/sync-develop-v0.15.0 (`ecbffd0f`)
- Merge pull request #422 from raffaelefarinaro/raffaelefarinaro/claudecontext (`24f27230`)
- Merge pull request #423 from raffaelefarinaro/fix/subagent-transcript-and-skill-size-cap (`e0cf42db`)
- Merge pull request #426 from raffaelefarinaro/raffaelefarinaro/onboarding (`c7a924a6`)
- Merge pull request #425 from raffaelefarinaro/raffaelefarinaro/background-run-workspace-root-and-indicator (`931546d6`)
- Merge pull request #428 from raffaelefarinaro/raffaelefarinaro/issue-424-orphaned-agents-skills (`8fd61b10`)
- Merge pull request #427 from raffaelefarinaro/raffaelefarinaro/issue-417-vault-review-ui (`97ec71e8`)
- merge develop into issue-421-vault-doc-path-stale (`b38c55d9`)
- Merge pull request #429 from raffaelefarinaro/raffaelefarinaro/issue-421-vault-doc-path-stale (`e2a8c0ec`)
- refactor: release-gate cleanup pass (`d2ca9494`)

### Fixed
- fix(release): stage the dependency lock, and record the v0.15.0 lessons (`5844e7f4`)
- fix(subagents): fall back to local transcripts on an empty SDK read (`6f142d30`)
- fix(chat): keep the model and context % on hydrated turn footers (`46cb2cfc`)
- fix(subagents): only skip an empty render on the narrowed fetch (`9c9a946e`)
- fix(background): root runs in the owning workspace, and show them in the chat (`0bc6b277`)
- fix(background): fail closed on a missing workspace root; scope the interim announce gate (`16cf3f91`)
- fix(setup): hand out runnable commands and put `ciao` on PATH (`841c9eef`)
- fix(chat): keep background_run_counts typed for mypy (`439ef619`)
- fix(setup): base the PATH advice on the user's real terminal PATH (`d53c3752`)
- fix(setup): refresh terminal PATH per poll, show path_command in Settings, tolerate trailing-slash shim (`5b9fe8a2`)
- fix(background): harden workspace rooting and dock agent links (`364b356b`)
- fix(sync): prune orphaned .agents/skills symlinks, drop unfixable health check (`f878d18a`)
- fix(projects): recompute vault_doc_path on vault_folder update (`60a1e6e6`)
- fix(sync): scope .agents/skills prune to workspace catalogs (`117000ff`)
- fix(memory): scope retirement badge, harden workspace fetch, clean review panel (`92b710f5`)
- fix(projects): tolerate invalid vault root when resolving project doc (`86308d13`)
- fix(sync): raise the git network ceiling to 60s (`479c1efc`)
- fix: release-gate review findings (`21651fd1`)
- fix: second-pass review findings on the release-gate changes (`41832c3a`)
- fix: third-pass review findings on the uninstall orphan path (`9d76366d`)
- fix(chat): signal a background run in the row, not just the dock (`6ca1899c`)

### Maintenance
- docs(agents): list every blocking CI gate, not just the tests (`c71b10a6`)
- docs: stop claiming sync writes .agents/skills (`e2226af7`)

## v0.15.0 - 2026-09-03

### Added
- feat(web): focus the composer when a chat opens (`92774e15`)
- feat(web): show full provider-filtered picker for image-capability prompt (#387) (`a4d63c16`)
- feat(schedules): allow model/provider and archive overrides for system routines (`faff6ea5`)
- feat(cli): keep proposal text and payload out of the shell command (`566de56e`)
- feat(hooks): deny Monitor and detached shell commands, point at background_run_start (`4bf9333f`)
- feat(subagent_tracking): record CLI Monitor/background tasks by taskId (`0c227fc6`)
- feat(dag): opt-in requires post-conditions for subagent nodes (`96ed9ce9`)
- feat(chats): wake the chat when the CLI owning a tracked task is gone (`b5f705dd`)
- feat(chats): sweep CLI tasks orphaned by a restart; mark woken tasks lost (`bc5eebce`)
- feat(web): move archive shortcut to Cmd/Option+Backspace (`d3289d65`)
- feat(memory): add decision history to the proposal review page (`9c776d26`)
- feat(web): comments on rendered HTML artifacts (`5ecd1719`)

### Changed
- Merge pull request #385 from raffaelefarinaro/chore/sync-develop-v0.14.0 (`cbcb5946`)
- Merge pull request #386 from raffaelefarinaro/release/v0.14.0 (`0a68003c`)
- refactor(vault): give the shared link primitives a public home (#382 P1) (`8de07f8d`)
- refactor(insights): one retry policy, typed outcomes (#382 P3) (`12cf6259`)
- refactor(web): extract a pure layout module from MemoryMapView (#382 P4) (`812fd298`)
- refactor(web): proposal-kind descriptor registry (#382 P2) (`c0a11966`)
- Merge pull request #391 from raffaelefarinaro/refactor/vault-link-primitives (`03cd5693`)
- Merge pull request #393 from raffaelefarinaro/refactor/insights-retry-policy (`d4642534`)
- Merge pull request #396 from raffaelefarinaro/fix/insights-text-overflow-no-retry (`12b2e4db`)
- Merge pull request #394 from raffaelefarinaro/refactor/memory-map-layout (`4012bd49`)
- Merge pull request #401 from raffaelefarinaro/fix/accept-guarded-region-write (`e367320b`)
- Merge pull request #388 from raffaelefarinaro/feat/focus-composer-on-chat-open (`036b7d09`)
- Merge pull request #395 from raffaelefarinaro/fix/bounded-drain-test-flake (`e8b176f7`)
- Merge pull request #400 from raffaelefarinaro/fix/dismiss-text-file (`243eabe4`)
- Merge pull request #392 from raffaelefarinaro/refactor/proposal-kind-registry (`9a0351bc`)
- Merge pull request #390 from raffaelefarinaro/fix/claude-session-glob-stall (`d795114b`)
- Merge pull request #397 from raffaelefarinaro/docs/stock-command-updates (`14311cd2`)
- Merge pull request #404 from raffaelefarinaro/raffaelefarinaro/issue-402-stock-commands (`05f549aa`)
- Merge remote-tracking branch 'origin/develop' into raffaelefarinaro/issue-398-background-steering (`e207d8f2`)
- Merge pull request #405 from raffaelefarinaro/raffaelefarinaro/issue-389-pwa-host (`d38736bc`)
- Merge remote-tracking branch 'origin/develop' into raffaelefarinaro/issue-399-cli-task-tracking (`2a323999`)
- Merge remote-tracking branch 'origin/develop' into raffaelefarinaro/issue-398-background-steering (`96b042a5`)
- Merge pull request #403 from raffaelefarinaro/raffaelefarinaro/issue-398-background-steering (`b1a38d5a`)
- Merge pull request #406 from raffaelefarinaro/raffaelefarinaro/issue-399-cli-task-tracking (`b5896106`)
- refactor(mcp): list the whole ciaobot tool catalog again (`a13fd056`)
- Merge pull request #410 from raffaelefarinaro/raffaelefarinaro/removelazymcp (`399fe86e`)
- Merge pull request #409 from raffaelefarinaro/raffaelefarinaro/send_attachments (`46dca850`)
- Merge pull request #412 from raffaelefarinaro/fix/issue-411-launchagent-repoint (`02449961`)
- Merge pull request #408 from raffaelefarinaro/fix/issue-407-schedule-dead-target (`61829f02`)
- Merge pull request #414 from raffaelefarinaro/fix/proposal-history-review-findings (`e3850cdd`)
- Merge develop into feat/artifact-comments (`f4e49cff`)
- Merge pull request #413 from raffaelefarinaro/feat/artifact-comments (`52384fe7`)
- refactor(operator-actions): drop the unrehomed-people tile (`6df5c6bb`)

### Fixed
- fix(memory): extract real user turns from system-schedule chats (`94f96f99`)
- fix(web): mobile lane header truncation and composer scroll button overlap (`cc7f3c1d`)
- fix(web): make re-authenticate usable from clients and fix manual popup (`8cfe208f`)
- fix: cache cross-cwd Claude session lookup to stop event-loop scandir storms (`0a0a60dd`)
- fix(insights): refuse a context overflow on the paths that cannot shrink (`9fa7d531`)
- fix(web): stop the projects store leaking timers and listeners (`e91e840b`)
- fix(memory): route an accepted region fact through the guarded write (`69e1ab0c`)
- fix: resolve cross-cwd session lookups against live directory entries (`38f2601c`)
- fix: let single-shot session lookups bypass the rescan gate (`24367033`)
- fix(memory): normalize proposal decision text (`5f890238`)
- fix: keep the miss path cached and preserve every cross-cwd match (`ac7b57c9`)
- fix(sync): refresh unmodified stock commands on every sync (`2f8de903`)
- fix(config): align pwa_host dataclass default with the .env fallback (`0062b02c`)
- fix(commands): make dismissed fact recovery explicit (`2659aa25`)
- fix(sync): do not prune managed stock commands when the package is unreadable (`247981bf`)
- fix(hooks,dag): address review — deny before rewrite, nested shells, raw regex (`06694cbd`)
- fix(claude): mark CLI disconnected when the between-turns drain loses it (`71c9579b`)
- fix(sync): adopt unmarked stock commands that match a previously shipped revision (`fcd9d45d`)
- fix(chats): bound the orphaned CLI task sweep to recently active chats (`72407491`)
- fix(hooks,dag): catch mid-line & jobs; run subagent in payload cwd (`5f969666`)
- fix(chats): let task-only watchers exit when a restart drain begins (`723925d9`)
- fix(sync): never follow symlinked stock-command markers; write markers atomically (`c19785d9`)
- fix(hooks): ignore escaped ampersands, comments and heredoc bodies (`602f763f`)
- fix(subagent_tracking): detect the CLI-task wake behind the context capsule (`d554d39d`)
- fix(claude): only transport errors mark the drained CLI dead (`399b43f8`)
- fix(hooks): inspect command substitutions for detached launches (`e951bef2`)
- fix(chats): never re-arm a CLI task wake within one process (`2a7902c3`)
- fix(schedules): never dispatch into a dead chat, make failures observable (`20839d06`)
- fix(schedules): narrow the schedule store before replace (mypy) (`83ac1a2c`)
- fix: send attachment-only messages with Cmd+Enter (`8fa6f659`)
- fix(config): discover the installed workspace for bare-shell CLI probes (`754a7c14`)
- fix: keep Cmd+Enter out of open comment popovers (`a9bed374`)
- fix(schedules, config): apply review findings on PR #408 (`0bb26c5b`)
- fix(schedules): clean legacy bindings on retarget, report recoverable targets (`9817a52e`)
- fix: guard setup_workspace against silently repointing live LaunchAgent (`7909767c`)
- fix: make repoint guard non-mutating (`55dd7415`)
- fix(schedules): pin the dispatch provider on a rehomed wall-clock target (`d02b57d8`)
- fix: keep guard when CIAO_LAUNCH_AGENTS_DIR is set but target is real (`a5d97d3b`)
- fix(schedules): record unsettled subagents as skipped, not ok (`c10ce38d`)
- fix: honor CIAO_ALLOW_LAUNCH_AGENT_REPOINT in CLI preflight (`4b475c07`)
- fix(memory): correct decision-history paging, ids, and a broken import (`6765a38e`)
- fix: close the review findings on the decision history (`4d3d011c`)
- fix(web): make artifact comment highlights survive a frame load (`f58eb699`)
- fix: address the Codex review comments on the decision history (`0708b20d`)
- fix(web): consume artifact highlight clicks, keep shared-element ids (`70f5af8c`)
- fix: resolve session blobs against the chat's own agent root (#415) (`bae78521`)
- fix(schedules): hold packaged system definitions across a bundle swap (`722830eb`)
- fix: apply the v0.15.0 release review findings (`438d929f`)
- fix(config, artifact): stop the dotenv export leaking; close two review gaps (`6783f197`)
- fix: close the remaining three review findings (`6918164d`)

### Maintenance
- docs: credit the post-prepare fixes in the v0.14.0 changelog (`f67e4657`)
- docs(license): canonical Apache-2.0 text for GitHub detection (`928861bf`)
- test(web): align system-routine card test with editable Engine/Advanced cards (`501e266b`)
- docs(commands): tighten critique, interrogation, and remember stock commands (`80355a08`)
- test(chats): accept force_refresh in patched session lookups (`49ec8193`)
- docs: document CIAO_ALLOW_LAUNCH_AGENT_REPOINT in INTEGRATIONS.md (`b3b5648a`)
- chore(deps): bump pip to 26.2.1 in uv.lock (`8c93ebae`)
- docs: document vault_review and artifact comments (`db67d249`)

## v0.14.0 - 2026-08-31

### Added
- New-chat picker on Cmd+T (Desktop) / Option+N (Web): opens on the active workspace's projects, `1`-`9` previews another workspace, arrows and Enter pick (`1982ed8f`, `20ec8fdb`)
- Switch top-level sections with Cmd+Arrow on Desktop, Option+Arrow on the web PWA (`00907737`)
- Let Claude pick a default model from the Providers tab in Settings (`8f19745b`)
- Glanceable workspace status moved into the lane header, with the star ask mirrored in Settings (`61e149f9`, `1a018f27`)
- Vault note review workflow (`6c9d8044`)
- Convert document attachments to Markdown (`5cf5bc11`)
- Reviews hygiene auto-archive for helper chats (`51e42758`, `13f9dc5a`)

### Changed
- Routines consolidated into Workspace care + Skill reflection (`6fc7dd01`)
- Startup sync stages untracked files, so notes and whole project folders reach the backup instead of sitting outside it forever (`b3983d41`)
- README, provider setup, and workspace-model docs clarified; CLAUDE.md is now a symlink to AGENTS.md (`88ef4d36`, `a49330db`, `d04d3523`, `59db48dd`)

### Fixed
- Startup sync no longer commits provider credentials: the ignore guard is verified with `git check-ignore` rather than by reading .gitignore, untracked files are listed individually so their names reach the guard, and credential filenames are refused wherever they sit. direnv's `.envrc` is protected too (`a3e4fab9`, `fdaea8f3`, `27b457a3`, `235a3808`)
- Chat stop is instant and reliable on both providers, and a force-stopped turn is persisted to the transcript instead of being lost (`7258e676`, `235a3808`)
- Long messages are read in full, split on real sentence boundaries, with a character-boundary fallback for a token too long to split on words (`68514196`, `27b457a3`, `235a3808`)
- Already-applied memory proposals are no longer re-queued into Review by a neighbouring negated bullet (`ce568170`, `cfcc637b`, `95c1c986`, `235a3808`)
- Completion notifications are counted once, so the synthesis nudge cannot steer into the CLI's processing window (`afb0ccfd`, `d7ab187b`, `235a3808`)
- Token usage and context % show on Claude chat history, attributed to the right turn in resumed sessions and while a turn is still streaming (`4b038949`, `27b457a3`, `235a3808`)
- Chats get a title when the provider's native one never lands (`75662382`)
- Answers display without opening the Activity view (#378) (`93454cd7`)
- Schedule runs whose subagent synthesis never ran are not archived (`b3983d41`)
- Failed insights extraction reports as a failure, not as active tidy-up (`9471a182`)
- Picker workspace browsing no longer moves the app, and its keys are claimed ahead of global shortcuts; section chords no longer navigate underneath the open picker (`031cc305`, `fdaea8f3`, `27b457a3`)
- Unsaved pinned-file edits are confirmed before navigating to the memory map (`fdaea8f3`)
- A failed chat creation restores the previous workspace and socket (`fdaea8f3`)
- Desktop app relaunches after updates (`401f78d1`)
- Claude SDK telemetry dependency included in the bundled runtime (`4ed42319`)
- Memory navigation added; assorted review races and post-merge findings closed (`f9d8e750`, `c13cc79e`, `3f04511e`, `8dccfb38`, `70191885`, `58c8ad0d`, `d573c4fe`)

## v0.13.0 - 2026-08-30

### Added
- feat(schedules): add Reviews hygiene auto-archive for helper chats (`51e42758`)
- feat: convert document attachments to Markdown (#376) (`5cf5bc11`)
- feat: add vault note review workflow (#377) (`6c9d8044`)

### Changed
- Merge pull request #375 from raffaelefarinaro/chore/sync-develop-v0.12.0 (`b71f8dc3`)
- Merge pull request #374 from santogioia/fix/archive-already-applied-guard (`a1dd21bd`)

### Fixed
- fix(review): address PR #373 post-merge review findings (`d573c4fe`)
- fix(memory): suppress already-applied proposals before review queue (`cfcc637b`)
- fix(review): tighten already-applied guard and unify doc path resolution (`95c1c986`)
- fix(runtime): include Claude SDK telemetry dependency (`4ed42319`)
- fix(chat): ensure answer displays without opening Activity view (#378) (`93454cd7`)

### Maintenance
- test(schedules): include reviews hygiene system routine (`13f9dc5a`)
- docs: catalog release features (`59db48dd`)

## v0.12.0 - 2026-08-29

### Added
- feat(mcp): lazy tool discovery to cut per-chat schema injection (`b1a51f6f`)
- feat: make the MCP control plane mandatory and remove the legacy surface (`ced87eb8`)
- feat: add PKCE to the manual GWS OAuth flows (`dd97e728`)
- feat: replace delegate subchats with read-only subagent subchat views (`de29119c`)
- feat: replace delegate subchats with read-only subagent subchat views (#369) (`9ac5c920`)
- feat(settings): use provider model and permission defaults (`eb7e19ac`)
- Give bounded memory a temporal model: learned-at stamps and an aging audit (`7c385670`)
- Add a retrieval eval suite and a live-vault probe runbook (`f8b1fd58`)
- Move the nightly curation procedure into a memory-curation stock skill (`6328b359`)
- Fact-augmented insight extraction: feed region entries and an entity roster to the one-shot (`9c56a46c`)
- Document the memory system's design rationale; plain-language user surfaces (`e078fafd`)

### Changed
- Merge pull request #364 from raffaelefarinaro/chore/sync-develop-v0.11.0 (`3430c6d6`)
- refactor: merge loops into schedules as an interval cadence (`935a060e`)
- Merge pull request #365 from raffaelefarinaro/raffaelefarinaro/mcp_lazy (`c00bc725`)
- Merge pull request #367 from raffaelefarinaro/fix/client-mode-notification-backlog-replay (`5c27520d`)
- Merge remote-tracking branch 'origin/develop' into raffaelefarinaro/merge_loops (`b22d041e`)
- Merge develop into subagents_subchats; drop delegate tools from _TOOL_GROUPS (`f3423e35`)
- Merge remote-tracking branch 'origin/develop' into raffaelefarinaro/mcp_mandatory (`448d25ce`)
- Merge remote-tracking branch 'origin/develop' into raffaelefarinaro/mcp_mandatory (`78ddba68`)
- Merge pull request #366 from raffaelefarinaro/raffaelefarinaro/mcp_mandatory (`14b1d797`)
- Merge remote-tracking branch 'origin/develop' into raffaelefarinaro/merge_loops (`ed04d1e9`)
- Merge remote-tracking branch 'origin/develop' into raffaelefarinaro/merge_loops (`76922d17`)
- Merge pull request #370 from raffaelefarinaro/raffaelefarinaro/merge_loops (`409fc4b6`)
- Remove opencode plugin mention (`390cd8ce`)
- Apply v0.12.0 release review findings (`f7f8320e`)
- Restore the subagent subchat views dropped by merge ed04d1e9 (`d3debf20`)
- Narrow the subagent poll, drain stale rows, add a merge replay (`6c753bc0`)
- Merge fix/restore-subagent-subchats into develop (`c504b79a`)
- Structure learnings entries so recurrence and citations are mechanical (`34273c24`)
- Reconcile new region facts against existing entries at write time (`ee6a022f`)
- Centralise the re-home fallback instead of stamping it per call site (`9b486bfa`)
- Collapse the five copies of the fixed-chat rule; nine review findings (`fd7193b6`)

### Fixed
- Restore the subagent subchat views dropped by merge `ed04d1e9`: the sidebar
  rows, the read-only `/chat/:chatId/subagent/:agentId` transcript view, and the
  running-subagent polling. Their backend half had shipped with no caller.
- Chat-bound automations created from the PWA were stored without a workspace,
  so the first archive of their chat disabled them permanently instead of
  forking a replacement.
- Editing an interval automation to a daily/weekly/monthly cadence could save it
  with no time, leaving it enabled but unable to ever fire.
- `ciao gws-auth-helper --redirect-url` always failed with `invalid_grant`: it
  generated a fresh PKCE verifier instead of using the one that produced the
  authorization URL.
- The read-only subagent view re-fetched every subagent the chat ever spawned on
  a 4s timer; it now polls only the agent being viewed.
- Sidebar subagent rows could keep spinning after their work finished.
- fix: require project docs for project memories (`a7c819ca`)
- fix(web): fail closed on the GWS one-click guard when node status is unknown (`88b5cff4`)
- fix: validate record() inputs and guard the tally cache in proposal_outcomes (`73a8ff3a`)
- fix: stop proposing merges between two-character vocabulary tags (`c7d4c205`)
- fix(desktop): stop the notification tail replaying the host backlog (`bd2ab83a`)
- fix(desktop): say which engine lookup failed, not just that one did (`02c78bdd`)
- fix: persist MCP failures and repair test imports (`fd502a4a`)
- fix(web): ignore stale subagent polls (`b84e7a7d`)
- fix: keep concurrent GWS PKCE flows isolated (`bdb04b36`)
- fix: satisfy GWS OAuth mypy check (`1fe9f4e0`)
- fix: make tests a package for conftest imports (`f23052b1`)
- fix(desktop): name the real Start tray item in the splash hint (`0745d1f5`)
- Fix deferred v0.11.0 review findings (#351, #352, #353, #354) (`8071ccf8`)
- fix(schedules): hold system-routine catch-up for 24h after first setup (`4e4c419d`)
- fix(deps): address security advisories (`2c1e2e67`)
- fix: adapt shutdown hooks to starlette lifespan (`1f2f8666`)
- fix(desktop): add macOS microphone entitlement (`d3b9880e`)
- Fix subagent-view navigation and drop the stale ctx-attn rule (`9222dda4`)
- Restore the stale-subagent-poll guard; make check-merges fail loudly (`c4609abe`)
- Close the MCP twin of the schedule-time guard; keep the verifier on retry (`3204b329`)
- Keep a migrated loop's project as a re-home fallback; reject unknown flow IDs (`21828dcb`)
- Do not let a finished interval run revert a mid-run target edit (`fbb77f51`)
- Apply the operator's Claude default; stamp the fallback on new legacy loops (`eedd3665`)
- Retire a spent PKCE flow; stamp the re-home fallback on current creation (`0e1ffb71`)
- Backfill the re-home fallback; cover the MCP paths; harden the helper (`38f9dd04`)
- Fix the release-blocking GWS connect, 14 more review findings, and two UX bugs (`216b004e`)
- Stop offering auto-archive where the dispatcher refuses to honour it (`ddfb2f51`)
- Make Manual mode actually ask; validate the loops route before deleting (`3af8d125`)
- Stop system-schedule chats writing memory; fix idx-0 and add temporal tags to extraction (`615b1466`)
- Sweep empty proposal-batch headers; keep memory bookkeeping out of the search index (`df3941d4`)
- Close the paraphrase-recall gap and log retrieval for decay-by-disuse (`9ff91afd`)
- Repoint the two remaining curation-contract tests at the skill file (`9fa2b710`)
- Fix mypy: don't reuse the Literal-typed region name in the reconcile loop (`0150453f`)
- Classify "not logged in" provider errors as auth (`b749d3f2`)
- Center the unread dot on the card heading centerline (`1d40d0a3`)
- Keep personal names and local paths out of public fixtures and docs (`113d8b92`)
- Extraction bullets are final statements: no mid-bullet self-correction (`2cc1698b`)
- Apply v0.12.0 post-cut review findings: reconcile safety, audit correlation, mode carve-out sharing (`21ac3e08`)
- Second review pass: fit context block into the model budget, settle opted-out FTS rows, scope reserved names, harden disuse matching (`d2a689e2`)
- Scrub remaining personal names from public sources and fixtures (`73652390`)
- Third review pass: fail-closed key prefixes, reserve-aware Apple budgets, drop the counter commit gate (`9a90d823`)

### Maintenance
- test: stop the rotation fixture racing the clock (`6430e8ba`)
- build: let the desktop gate run without a bundled runtime (`00d2f1f3`)
- test: pass PKCE flow ID through expiry case (`5a46c4a2`)
- docs: add sanitized PWA overview screenshot (`c84e3fb8`)
- docs: record the migrated-loop re-home fallback in ARCHITECTURE (`da99199f`)

## v0.11.0 - 2026-08-27

### Added
- feat(memory): record proposal promoted/dismissed outcomes and show the tally in Settings -> Automation (`3c36a5df`)
- feat(opencode): drop the local shell classifier; document opt-in auto-mode plugin (`406fbd55`)
- feat(gws): one-click 'Sign in with Google' via the loopback re-login flow (`cd904726`)
- feat(gws): gate one-click sign-in on loopback-eligible OAuth clients (`a143694e`)
- feat(memory): curator consolidates bounded regions under guardrails; default cap 3000 (#328) (`c0838b8b`)
- feat(memory, viewer): workspace guide card + discuss-in-chat + viewer simplification + memory map fixes (#331) (`e2af8d0b`)
- feat: unread-on-purpose, GitHub-star nudge, release-notes links, notifications deep-link (#330) (`519097f2`)
- feat(gws): route Google Workspace through the installed ciao CLI (#332) (`44b9ef41`)
- feat(gws): surface Google Workspace connection status to the agent (#339) (`76b869d5`)
- feat(vault): promotion and merge proposals in workspace hygiene (step 5) (#341) (`d75291c4`)
- feat(insights): drop turn-count gate on archive insight extraction (#345) (`d8f69bf2`)
- feat(vault): add deterministic single-workspace vault relocation (`f0dc40f6`)

### Changed
- Merge pull request #309 from raffaelefarinaro/chore/sync-develop-v0.10.0 (`3deb0363`)
- Merge pull request #311 from raffaelefarinaro/fix/310-engine-launchd-fallback (`8a14a3e9`)
- Merge pull request #316 from raffaelefarinaro/fix/chat-user-bubble-double-render (`b2e7092a`)
- Merge pull request #317 from raffaelefarinaro/chore/agent-roots-residuals (`d29e6925`)
- Merge pull request #320 from raffaelefarinaro/feat/opencode-auto-permissions-default (`4f038370`)
- Merge pull request #319 from raffaelefarinaro/fix/skill-picker-workspace-root (`3fb462f9`)
- Merge pull request #318 from raffaelefarinaro/feat/proposal-outcome-stat (`daf0ec88`)
- Shrink Ciaobot.app: drop Intel runtime and bundled Claude CLI (#323) (`cfcf0ae2`)
- merge develop into fix/curator-files-bounded-facts (`d6252792`)
- Merge branch 'develop' of https://github.com/raffaelefarinaro/ciaobot into develop (`ddac444f`)
- Merge pull request #337 from raffaelefarinaro/fix/new-chat-title-and-message-flicker (`0a08303c`)
- Merge branch 'worktree-agent-a35aeacd4106b1ab6' into develop (`a2e276dc`)
- Merge branch 'worktree-agent-a6610248bfa22ee7c' into develop (`b7258094`)
- Merge branch 'worktree-agent-af901d58937d5b133' into develop (`715f53b3`)
- Merge branch 'followup/pr330-review' into develop (`d748cd8f`)
- Merge branch 'worktree-agent-a1ebab76f731ce4a7' into develop (`e3279340`)
- Merge branch 'worktree-agent-a1cb01ed3efe98b32' into develop (`61b2a8f5`)
- Merge branch 'worktree-agent-a3bd6ed9fd908b08f' into develop (`1f71de48`)
- Merge pull request #338 from raffaelefarinaro/worktree-plans-cleanup (`52091838`)
- Simplify skills surface: remove GitHub install, add zip import (`15d38215`)
- Merge pull request #336 from raffaelefarinaro/fix/gws-skills-and-relogin-poll (`bb3b3084`)
- Merge pull request #342 from raffaelefarinaro/fix-missed-schedule-fire (`8d5e17b5`)
- Merge pull request #340 from raffaelefarinaro/plan-docs-readme (`60ad3b7a`)
- Reorder home lanes to unread-before-working, persist unread snippet (`22acc976`)
- Ignore Orca CLI local state (.orca/) (`33315400`)
- Merge develop into plan-skills-github (`f47bd724`)
- Merge pull request #346 from raffaelefarinaro/fix/vault-relocate-housekeeping (`f72a694c`)
- Merge pull request #343 from raffaelefarinaro/plan-skills-github (`7b8aa0a7`)
- Merge branch 'plan-skills-github' into develop (`a7ab68d3`)
- Merge branch 'review-round-3' into develop (`ab525b5c`)
- Merge branch 'fix/claude-auth-detection' into develop (`2a64e642`)

### Fixed
- fix(desktop): re-register the engine LaunchAgent when no engine resolves (`a0d44534`)
- fix(chat): stop history refresh double-rendering the live turn (`401f645e`)
- fix(pwa): merge provider defaults into per-CLI cards and clean loading skeleton (`af80b0fc`)
- fix(chat): reconcile lazy thinking rows and keep the unattended marker (`3a458833`)
- fix(commands): resolve slash picker skills from the chat's own workspace root (`928d8edb`)
- fix(memory): record proposal outcomes into the configured .runtime (`372ec6ad`)
- fix(memory): satisfy mypy in the outcome recorder and batch tally (`52dde200`)
- fix(memory): address review findings on the outcome recorder (`9aa97fc0`)
- fix(memory): second review round on the outcome recorder (`8eddeaa3`)
- fix(memory): third review round on the outcome tally (`b9725cfb`)
- fix(memory): record only when this request removes the bullet (`57cc75b0`)
- fix(memory): final review round on the outcome tally (`ec685989`)
- fix(memory): rotation cannot lose recent events or race concurrent writers (`1d130e42`)
- fix(commands): wrap agent_root in Path to satisfy mypy warn_return_any (`3862eb95`)
- fix(memory): record per persisted queue; prompts require instrumented cleanup (`3ae59fe0`)
- fix(memory): read the rotation sidecar under the shared lock (`cbfb74eb`)
- fix(gws): address Codex review on one-click sign-in (`3db7e045`)
- fix(gws): reject one-click OAuth on client-mode nodes; clear fallback auth URL on terminal paths (`01a1da72`)
- fix(gws): expose manual-connect fallback for expired profiles (`22aefc86`)
- fix(gws): clear one-click error when starting manual auth (`94d727b8`)
- fix(settings): add Fix in Chat for gws install error (EACCES/243) (`e1f00628`)
- fix(desktop-drop): distinguish expired vs future grant, log evidence (#325) (`311864c3`)
- fix(triage): keep startup-triage replies short and auto-archive no-action runs (`0f9f7819`)
- fix(memory): make curation findings actionable end to end (`9a9e743e`)
- fix(settings): surface npm output on gws install failure (#326) (`afaffa70`)
- fix(memory): file facts shell-safe and honor dismissals across runs (`a2d38cbb`)
- fix(memory): record bulk dismissals and flatten multiline facts (`fa4f5092`)
- fix(memory): source facts by chat id, never the quoted title (`9b4b9f55`)
- fix(memory): route proposals to the active workspace and track dismissal history (`0ac70bb4`)
- fix(settings): drop dead Save Keys UI, unstick Claude MCP/skill detection (#329) (`b9bb6e88`)
- fix: the link migration corrupted table wikilinks and inline related lists (#334) (`6b26b449`)
- fix(web): clear active chat when navigating to the bare chat route (#333) (`5ab55bc6`)
- fix: first message can vanish on new chats; native titles can leak injected context (`39f48e60`)
- fix: fall back to clean native summary when custom title leaks context (`6cb8b49d`)
- fix(web): scope the draft-close navigation to the closed chat's own route (`066514cb`)
- fix(web): stop overlapping Google re-login status polls (`fa9d9dba`)
- fix: resolve gws workspace root via config/service helpers (follow-up on PR #332 review) (`bb2f3bcd`)
- fix(settings): never serve a pre-clear MCP discovery result (follow-up on PR #329 review) (`375cb5d2`)
- fix: keep proposal source and payload on one parseable bullet line (follow-up on PR #327 review) (`a5495ed3`)
- fix(gws): skip gws-* stock skills for workspaces with no profile; serialize relogin poll (`da118059`)
- fix(gws): address Codex review on gws-skill gating and relogin poll (`c7e82025`)
- fix(gws): aggregate shared-root gate and derive config from the sync root (`ad693dd4`)
- fix(gws): load the target install's .env before resolving config (`53d1426f`)
- fix(gws): validate explicit profile links against known accounts (`f3694369`)
- fix(housekeeping): fire missed one-time reminders and show name with link (`47cdc3f0`)
- fix(gws): align runtime profile resolver, resync shared catalog on delete, avoid probe side effects (`721f25f3`)
- fix(housekeeping): honor fire time-of-day for missed one-time reminders (`eba47666`)
- fix(gws): skip shared-catalog resync on delete after re-rooting (`a68a2ffa`)
- fix(web): carry pending file comments into Discuss-in-chat seed message (`e9cff296`)
- fix(gws): fix mypy narrowing failure on Optional config_dir in gws_status (`6d43478b`)
- fix(web): wrap vault guide card actions on mobile, drop housekeeping glyphs (`dedcf570`)
- fix(web): streamline file viewer navigation (`1ceb7b9b`)
- fix(chat): retry Claude session limit errors (`467437da`)
- fix(vault): address vault-relocate review findings (`a995a513`)
- fix(vault): close relocation review gaps (`49d590a4`)
- fix(skills): cap zip decompression, reject dot folder names, warn on orphaned locked skills (`eeffc23c`)
- fix(vault): protect undo registry state (`10c7e76d`)
- fix(vault): pin CIAO_VAULT_ROOT for vault-relocate (`9daf55a1`)
- fix(vault): preserve configured relocation roots (`69958ea8`)
- fix(web): streamline primary navigation (#349) (`ceb9a0e1`)
- fix(vault): handle relocation edge cases (`737b28d3`)
- fix(skills): transactional zip extraction, import into active workspace, drop folder picker (`c126a034`)
- fix(vault): guard nested and external moves (`e0db87b5`)
- fix(vault): harden relocation configuration (`1334cd1f`)
- fix(vault): scope runtime and receipt rollback (`ed1fe075`)
- fix(vault): guard nested and external moves (`2b6ade32`)
- fix(skills): reject oversized uploads pre-multipart, unique temp dir per extraction (`e7a08d51`)
- fix(skills): concurrent-safe zip extraction and reject oversized import bodies (`bbbbe019`)
- fix(web): update skills smoke test and muted token for the simplified skills surface (`c11c031b`)
- fix(auth): probe Claude CLI login status (`c95ddcc3`)
- fix(auth): reuse setup_status providers and offload probe to thread (`3191d84e`)
- fix(web): link proposal to merge chat after accept fallback (`481134f8`)
- fix: address release review findings on auth and imports (`b9860985`)

### Maintenance
- chore: add LICENSE and docs README revamp plan (`c8de3a51`)
- docs(license): canonical Apache-2.0 text for GitHub detection (`450a8093`)
- chore(plans): remove implemented plans, keep and refresh the open ones (`b1a10f00`)
- chore(roots): retire the reroot engine behind a receipt-only gate (`5b744365`)
- test(memory): isolate over-cap audit test from leaked process env (`6f626585`)
- docs: plan for routing GWS auth through the ciao CLI (`a96f7a2e`)
- test: regression coverage for leaked-context titles and vanishing first message (`4fc62b9c`)
- test: cover workspace-scoped guide fetch and impossible expiry dates (`f02f646f`)
- test: cover the toast-link pointer exemption and desktop notifications pane (follow-up on PR #330 review) (`5b926908`)
- docs: architecture's bounded-memory contract still denied region consolidation (follow-up on PR #328 review) (`136d463a`)
- docs: scrub hardcoded local checkout path from plans and dev-install skill (`da9d8a13`)
- docs(plans): remove done/obsolete plans, trim vault vocabulary to open scope (`b483e246`)
- docs: revamp README with 30-second model and harness overrides (`f939ba15`)
- docs: fix per-root vault path and New Project behavior per review (`dd991f89`)
- docs: correct proposal kinds and memory-audit read-only per review (`0d4e8b13`)
- docs(arch): drop stale skills-lock.json reference from reroot paragraph (`8a7e47c2`)
- test: accept the token-exchange timeout kwarg in the gws urlopen mock (`29c88a59`)

## Unreleased

### Added
- feat(chat): mark a chat unread on purpose ("come back to this") from the sidebar menu; clears the read stamp on every device via `POST /api/chats/{id}/unread` and a `chat_unread` event
- feat(settings): dedicated `/settings/notifications` tab so push notifications can be enabled from a deep link, not only the home card
- feat(desktop): "Notification Settings…" tray item opens the notifications page in the macOS app window
- feat(home): GitHub-star nudge as a housekeeping tile after setup completes, with a "Later" snooze and a "Starred — thank you!" toast
- feat(update): link release notes from the update tile, the update-available toast, and the Settings update panel

## v0.10.0 - 2026-08-24

### Added
- feat(settings): surface update-available as a toast and sidebar badge (`7dadf8b6`)
- feat(memory-map): clickable note path, click-to-center, and delete note (`b5e383ca`)
- feat(memory-map): cluster labels, local scope, and an insights panel (`83e2c542`)
- feat(usage): surface context-window % per message across providers (`2cc0253f`)
- feat(chat): 1/2 keyboard shortcuts for the pending-permission card (`4542b56d`)
- feat(delegates): make the child-mode clamp a ceiling, not a pin (`815c9625`)
- feat(delegates): count tool activity, for liveness and for completion (`f61b0465`)
- feat(memory): route insight facts to their destination at archive time (`626ff1c0`)
- feat(chat): windowed history, crash-safe turns, opencode SSE recovery (`301aafe0`)
- feat(memory-map): identify far-out nodes on hover instead of cluster pills (`8dda25ff`)
- feat(logging): capture verbose runtime detail behind CIAO_LOG_LEVEL (`77d3ea8e`)
- feat(proposals): per-row busy state and people-create fallback on accept (`3f4e5f28`)
- feat(skill-evolution): only stub over-cap no-proposal skills (`7fdae95d`)
- feat(memory): age vault notes and surface stale ones for review (`8ec63090`)
- feat(memory): brain skeleton loading and background review chats (`c5b0658f`)
- feat(memory): show note content preview in detail panel (`a8b65033`)
- feat(skills): draw diagrams as inline SVG in artifacts and plans (`eac6e75d`)
- feat(home): home-shaped boot skeleton (`00a39997`)
- feat(pwa): move attention badges to destination icons (`3b397fb1`)
- feat(memory-map): animate focus, preview links on hover, split heavy views (`f2d194a3`)
- feat(web): keyboard-navigable schedules and homepage-aligned tier UI (`75c529aa`)

### Changed
- Merge pull request #302 from raffaelefarinaro/chore/sync-develop-v0.9.1 (`f4e8a32e`)
- Per-workspace memory curation, closed vault vocabulary, and the markdown-link swap (`734d38f9`)
- P6: pin the workspace vocabulary and add the agent_root seam (`efa2b6d6`)
- P1: one proposal-kind registry, and stop the header rewrite corrupting files (`83000847`)
- P5.9: never propose re-homing the operator's own identity note (`1ac96430`)
- V1: ciao workspace-census, turning the real vault into a fixture spec (`796d84af`)
- P7: thread a resolved agent root to the provider factory (`06b94e6c`)
- P2: split audit defects from pending actions, and stop --workspace leaking (`c121678b`)
- P5 server: proposal queue endpoints with batch drain and per-kind accepts (`b77f78b4`)
- P3: survey-then-detect for misfiled person notes, with an upgrade notice (`4cc0510f`)
- P8: session-directory readers take an agent root (`001639e6`)
- P9.1 + P9.2: resolve memory per agent root, and audit each guide separately (`a0d55751`)
- P9.3: scope MCP servers with an explicit per-workspace allowlist (`beaeda6f`)
- P9.3 fixup: update the workspace payload assertions the allowlist changed (`aa596fe4`)
- P4: the surfaced-actions strip, minus its mount and the audit refactor (`481a31c9`)
- P4.7 + P5 UI: mount the housekeeping strip, and a proposal review panel (`c907e7da`)
- P4.2: stop the link tile asserting a wikilink it never checked (`96afccca`)
- P10.1 + V2 + V3: the re-rooting plan, its fixtures, and a real-data rehearsal (`970bd3d0`)
- P10: apply and undo, proved byte-identical on the real vault (`59dda6b0`)
- P10.4: split the shared guide without guessing who owns a memory (`c70707f7`)
- P10: move the registry with the files, and flip agent_root per install (`2895f1bd`)
- P10.6 + CLI: rebuild the derived artefacts per root, and make the migration runnable (`ee6f85e0`)
- P10.5: move the skill catalog to one root, and refuse to guess where each skill belongs (`f9539770`)
- P10.8: stop reporting one shared finding once per workspace, and fold the index rebuild back into hygiene (`b924e438`)
- P10.11: reconcile an install to its registry, and refuse to guess the parts that are not mechanical (`efb87da0`)
- Merge develop into feat/delegate-observability (`6a529331`)
- P10.4 applied: give every root its own guide, and make a migrated root usable (`4b26dc64`)
- P10.6, session half: flag the sessions the migration strands instead of letting them forget (`9a8fbc19`)
- Make memory curation check which guide it is writing, instead of assuming a shared one (`b85f8284`)
- Accept "dismiss" in memory_proposal_resolve, which the curation prompt already asks for (`3e9aea48`)
- Read the transcript archive from where the migration puts it (`74b29a20`)
- Read every note in the install, not one vault that stops existing (`e4f29851`)
- Point the startup index, the health panel and the Memory Map delete at the right vault (`b6586d04`)
- Resolve the entity index per root, for chats and for the MCP tool (`3ee1ea3b`)
- Check every agent root's assets, and fix the two housekeeping tiles (`25ee59a8`)
- Move the whole agent-asset catalog, and show it from every root (`4937685d`)
- Stop a dry-run backfill crashing on the promoted archive, and report the real vaults (`58833911`)
- Accept a proposal by actually writing it, and add a third action for "not sure yet" (`20156f1a`)
- Detect misfiled people in every vault, with an identity that survives the migration (`fb6c4f86`)
- Fold proposal review into Memory, group by workspace, and give each row a shape (`4850ff39`)
- Scope review to the sidebar's workspace, and stop offering an accept that cannot happen (`9b437cf9`)
- Run the re-rooting at upgrade, and block on it when it refuses (`138d117e`)
- Name the dirty file in the refusal the gate shows (`bdd3dee4`)
- Restart after migrating, and sync agent roots rather than the install root (`fa6696ef`)
- Stop `ciao setup` scaffolding the install root as an agent root (`cb36329d`)
- Post-migration: fix the surfaces that still assumed the shared layout (`dbb2f24e`)
- Entity hints: a per-root index needs no workspace filter (`fae59b39`)
- Review view: opaque batch bar, real design tokens, sidebar filters (`063b5aa6`)
- Re-home queue: a linked counterpart settles the question (`0cf99ff4`)
- Stop losing links and style with tokens that do not exist (`f0d08c33`)
- The vault directory's leaf is configurable; the rebuilds now honour it (`acf127b5`)
- Nobody gets stuck: create the git history, read the registry off the vault (`6d6a5e57`)
- Skill proposals: a row the queue lists is a row you can act on (`5d0e9948`)
- Legacy draft and attachment shapes feed a delete decision, so they stay (`816babbf`)
- Drop the retired TELEGRAM_BRIDGE_* env aliases and a dead viewer flag (`92d04513`)
- Drop the stale TELEGRAM_BRIDGE_RESTART_EXIT_CODE note from INTEGRATIONS.md (`6cbdf6de`)
- The memory cap is advisory, as it was always documented to be (`5756af58`)
- Post-migration drift gets tiles, and the blocking tile explains itself (`cc3ee669`)
- Two MCP servers went unreachable at the migration; say so (`ed9f4800`)
- A skill proposal you can read, and accept by building it (`bef4e34d`)
- One thing, one number — and stop warning about a leak that cannot happen (`c9a2a818`)
- Re-home rows can be moved now, links and all (`37f5bf99`)
- Every re-home row gets a destination picker (`3529064c`)
- Remove skill proposals once resolved, from the UI and the curation run (`7a809e5f`)
- Chats were blank: a session lives under the root it ran in (`bc4ea913`)
- Memory proposals: review via the CLI, and tighten extraction (`e713d57a`)
- An empty directory must not refuse the migration (`41fa53bd`)
- A fresh install is born per-root; the audit checks the search index (`126c45ed`)
- Auto is the only execution mode; drop mode env vars and UI (`f3aa9cff`)
- Remove user-facing same-turn steering in favor of next-turn queue (`8ede8fab`)
- Running the tests must not hijack the operator's own install (`25474d14`)
- An empty transcript index is drift, not health (`392c6f48`)
- Consolidate MCP catalog: 44 -> 34 tools, prune orphaned methods (`41160c8e`)
- A cross-root link is the layout, not a broken link (`40846073`)
- Replace hand-rolled SSE parsing with spec-compliant decoder (`07b5f597`)
- Don't clear the composer when the chat WS is down (`fc556bda`)
- Memory map: one graph scope, Graph/List/Review switcher moves to the sidebar (`97b852e1`)
- Remove the release-eval scorecard and benchmark tooling (`a6c409bf`)
- Scope home lanes to the selected workspace (`bc70e433`)
- Align home lane with the status row and use the shell width (`fec09f0f`)
- Merge branch 'feat/delegate-observability' into develop (`755ccc91`)
- refactor(delegates): drop the ceiling, stop attribution, and activity counts (`6969761b`)
- refactor(memory): drop the unused region renderer from memory_injector (`a844fe2c`)
- refactor(prompt): audit the injected core and drop the no-op MCP stripper (`62c7ab90`)
- refactor: rename memory_injector to core_prompt and drop the Settings Context tab (`875af530`)
- refactor(context): remove retrieval_hint from capsule (`71e09809`)
- refactor(pwa): drop the Excalidraw viewer, React bridge, and bundled fonts (`45f670cb`)
- Remove Codex runtime provider (`9ab168ee`)
- perf(memory-map): run the layout off the reactive proxies; cache the graph (`b7099aee`)
- web: add skeleton loading to pinned file viewer (`588c2037`)
- web: wrap long lines in file viewer pre blocks (`76355934`)

### Fixed
- fix(security): the builtin wrapper and persisted git aliases ran unclassified (`c07fe1ac`)
- fix(security): joined env split-string spellings were auto-approved (`0a689e51`)
- fix(security): env split-string payloads and coproc ran unclassified (`f33951e6`)
- fix: a failed note move left earlier backlinks pointing at the destination (`a0cb66e9`)
- fix(security): git tag deletion and EXIT trap payloads ran unclassified (`caf2bbbf`)
- fix(security): pathname-expanded verbs were auto-approved (`5b536214`)
- fix: reroot undo deleted edited seeds and broke across filesystems (`5fe549e8`)
- fix(security): git push --mirror and --prune were auto-approved (`4abb062f`)
- fix(security): compound-command leaders hid destructive verbs (`e3f076a9`)
- fix: a failed or undone reroot could strand the vault or eat user files (`b0f01ae3`)
- fix(security): expanded verbs and inline git aliases ran unclassified (`27b51d4e`)
- fix(security): move the origin barrier next to the fetch sink (`37439224`)
- fix(security): env assignment prefixes hid destructive verbs (`1a4b5143`)
- fix(security): pin frontend requests to origin and harden dynamic keys (`cdbd485f`)
- fix(security): harden secret persistence and redact logged secrets (`5cdc37d7`)
- fix: mypy could not read the staged temp through the shadowed handle (`a925ab7f`)
- fix: a failed note delete could strip backlinks while keeping the note (`4a4142b4`)
- fix(security): git branch --delete --force was auto-approved (`3d5b65d4`)
- fix(security): git push deletion flags were auto-approved (`635b2b6e`)
- fix(security): a scoped MCP token could schedule into another workspace (`ce09d198`)
- fix(security): rsync --delete and git branch -D were auto-approved (`7aeefcb0`)
- fix: the re-home CLI reported a clean vault when every move had failed (`1e1c5ffb`)
- fix: a partial re-home silenced the tile and the audit notice (`0bf856cd`)
- fix: a partial re-home claimed completion, and could invent a dangling link (`d50092d2`)
- fix(security): wrapper option values, exec, and eval hid destructive commands (`50076da2`)
- fix: the link-migration CLI told the operator a failed run had succeeded (`22915403`)
- fix: a partial link migration claimed it had finished, then lost the undo (`71971e96`)
- fix(security): git's global options hid the subcommand from the classifier (`c12fdf03`)
- fix: recovering a crash journal is idempotent now, not merely narrow (`29385e86`)
- fix(security): three P1s, two of them in fixes from earlier in this release (`cbbb95a6`)
- fix: remove the never-called re-home survey (#305) (`9249bdd2`)
- fix: the remaining twelve findings against vault relocation (`12e637c8`)
- fix: stop documenting three env knobs that do nothing (#304) (`a4585dd5`)
- fix: new chat no longer flashes to home; lighten the chat-list poll (`5f559967`)
- fix: the vault picker was a keyboard trap, and showed a name where a path goes (`f3a39024`)
- fix: a send with the socket down looked like nothing happened (`56efeb6e`)
- fix(security): gate the Settings folder-picker on a password or localhost (`d749cee0`)
- fix: three bugs in vault relocation, and native titles for non-primary workspaces (`828da4ee`)
- fix: a heredoc-fed interpreter was auto-approved (`d89931ee`)
- fix: drop containment that rendered the mobile sidebar nav blurry on iOS (`95d3d910`)
- fix: expect vault_pinned in the workspaces endpoint payload too (`a9ce1859`)
- fix: land the vault_pinned field its committed test already asserts (`cdffee27`)
- fix: a cross-workspace schedule created without a project never ran (`08b5ad63`)
- fix: make cross-workspace schedule updates actually target the workspace (`97c27b9c`)
- fix: refuse moving a fanned-out system routine instead of pretending it moved (`2a998f97`)
- fix(claude): show effective model and context pct in chat footer (`ec14c007`)
- fix: refuse deleting a workspace whose vault lives outside the install (`c084c91c`)
- fix: workspace deletion was broken outright, and a reopen could resurface stale bytes (`2c010540`)
- fix(mcp): stop the merged schedule/loop update reporting success without changing anything (`43fee0fd`)
- fix: scope the transcript search too, and stop mis-describing a conflict (`713c2417`)
- fix: scope the MCP allowlist and FTS to their root, guard receipts, keep routines disabled (`42aaa369`)
- fix: normalise proposal kinds, and make the child-mode clamp a real ceiling (`797e9396`)
- fix: six more findings from the review of #308 (`5ce201e2`)
- fix: unfreeze the TCC prompt, report real update progress, clean up installs (`eda0f44a`)
- fix: seed new agent roots, and stop two findings going unreported (`fff98a31`)
- fix: make workspace deletion atomic, and stop two silent no-ops (`9f6a2449`)
- fix: migrate a deleted workspace's chats instead of rerouting them silently (`89b82087`)
- fix: close the auto shell-approval bypasses, and two journal defects (`b2c19be8`)
- fix: unwind a failed re-rooting, sync uv.lock, and probe cross-root links (`876e83b3`)
- fix: address the two P2 findings from the review on #308 (`52126c6a`)
- fix(web): Memory Map click reliability, selection sync, and scale (`fb8e72fe`)
- fix(chat): unify the three different chat-loading states into one (`09b39727`)
- fix(web): stop pan/zoom from silently freezing on the Memory Map graph (`de59b3bd`)
- fix(config): resolve the default runtime dir against the workspace, not the CWD (`e5672dc3`)
- fix(chat): stop double new-chat creation from racing itself (`ed105b36`)
- fix(chat-status): roll up delegate activity into working status (`cd24cee6`)
- fix(home): show loading feedback for new-chat creation and initial boot (`7c7e21f9`)
- fix(chat-status): roll up delegate approval requests into needs-attention (`0a2ed0e9`)
- fix(mcp): surface silent mode clamp on chat_create/update/delegate_spawn (`462d5b7e`)
- Fix websocket reconnect storm that made chat Stop unreliable (`cb6929e8`)
- fix(delegates): a stopped delegate is not a failed delegate (`c96365a8`)
- fix(fts): one search index cannot hold two agent roots keyed per root (`0dda15a8`)
- fix(memory): make a full region repairable, and say how (`3edada57`)
- fix(delegates): close two escalation paths the ceiling opened (`ccad78c7`)
- fix(reroot cli): resolve the vault under the named install, and show every move in the dry run (`d3d38573`)
- fix(reroot): stage the removal when a tracked aggregate is stashed (`a290c390`)
- fix(reroot): make undo resumable, and stage what it removes (`82383597`)
- Fix the move that timed out mid-flight, and move a selection at once (`65db5419`)
- fix(pwa): use clipboard fallback on insecure origin (`e5058599`)
- fix: show skeleton placeholders while loading vault graph and other lists (`1e2c71e6`)
- fix(chat): retry native titles longer and fall back to prompt truncation (`2ade62a5`)
- fix(mcp): exclude _defaults from schedule/loop update payload (`43c8035c`)
- fix(chat): close chat immediately on archive and queue on home (`5f43a349`)
- fix(insights): promote memory into the chat's workspace and backfill every provider (`624bc81b`)
- fix(providers): stop duplicating memory regions into the Codex prompt (`02dd47a2`)
- fix(opencode): negative-cache dead spawns and tolerate shutdown races (`f8e8c354`)
- fix(chat): start the turn before writing to the websocket (`6fa5f43e`)
- fix(chat): auto-retry opencode turns that hit the health-wedge startup (`02d4ebab`)
- fix(housekeeping): scope review tiles to the workspace you are in (`c375fd74`)
- fix(home): constrain housekeeping strip to home-max (`da7c71b3`)
- fix(pwa): keep the mobile topbar clear of the iOS status-bar glass (`aaccce12`)
- fix(home): stack housekeeping tile actions in a column on mobile (`6ae250ab`)
- fix(chat): settle stuck streaming when a turn ends without a transcript (`d460bea8`)
- fix(chat): auto-retry OAuth session expiry (`47edd87c`)
- fix(subagents): restore synthesis nudge through ProviderService.steer (`9b0907c6`)
- fix(pwa): unify button tokens to strict design system (`9af6a1f7`)
- fix(chat): stop archived chats flickering back into the list (`5948592d`)
- fix(settings): add animated skeleton for providers loading (`88c1ec0b`)
- fix(memory-map): tidy vault controls and graph interactions (`f032fe73`)
- fix(proposals): prune stale selections after accept/dismiss (`c330a8d9`)
- fix(memory): explain curation review lifecycle (`a10210be`)
- fix: clear the 28 mypy errors blocking the release, and one real bug (`2777e204`)

### Maintenance
- revert: cut the vault-relocation feature from v0.10.0 (`5c317626`)
- docs: record the relocation route's new refusals, warnings, and picker guard (`459b1b68`)
- web: housekeeping tile responsive - buttons in right column on wide screens (`b3a701e9`)
- docs: agent-roots implementation progress ledger (`60015de7`)
- docs: wave 1 outcome and wave 2 dispatch in the agent-roots ledger (`c91dd0f8`)
- docs: record the stalled wave-2 dispatch and what was ruled out (`4365fc25`)
- docs: correct the wave-2 stall diagnosis, which confused UTC with local time (`e3b209c7`)
- docs: P7 landed, P5-server re-dispatched (`898164a0`)
- docs: P2 landed with the env-leak fix, P3 dispatched (`7bf200d7`)
- docs: P5 server half landed, with the unreachable-routes lesson (`14e208a3`)
- docs: P3 landed, wave 4 dispatched, P4 blocked on the operator (`d5ffb976`)
- docs: P8 landed, with the restored session-lookup fallback (`1af58b83`)
- docs: P4 dispatched with two deferrals; bypass clamp confirmed empirically (`14916eb9`)
- docs: archive finished delegates as standing practice (`0f65a6ad`)
- docs: P9.1/P9.2 landed; P9.3 held with the measurement that stopped it (`cac057f4`)
- docs: P9.3 redesigned and re-dispatched; bypass confirmed working (`95767ed1`)
- docs: P9.3 landed; record the live-registry damage and the sandbox rule for P10 (`86176ad9`)
- docs: P4 landed; record the silent review-queue tile bug (`2d406a7e`)
- docs: operator's ChatLayout work landed, wave 7 dispatched (`5276995a`)
- docs: P5 UI landed; record my incorrect brief and the vault-walk follow-up (`51fdc430`)
- docs: P4.2 stalled on an impossible file set; re-dispatched with the real one (`24c682c8`)
- docs: P4.2 literal form dropped with reasoning; false positive fixed (`36f3687a`)
- docs: P10.1 plan half, V2 and V3 gates met (`516f8523`)
- docs: apply/undo proved on real data; live install would refuse until the vault is committed (`ff72e4f4`)
- docs: P10.4 guide split landed (`93333455`)
- docs: P10.6 and CLI landed; record why P10.9/P10.10 are blocked (`b55d7b5e`)
- docs: record the delegate stop, ceiling, and activity-count behaviour (`f487df09`)
- docs: record that the live migration ran, was reverted, and why (`b5e35e8c`)
- docs: the migration engine is done, the app's read paths are not (`6059af4c`)
- build: rebuilt PWA bundle hash from the develop install (`028eac9f`)
- docs: record the read sweep, and classify the 30 remaining vault_root reads (`9801ad11`)
- docs: passes 5-7 of the read sweep, and two findings that outrank the rest (`26857183`)
- docs: accept writes, three actions, and why the re-home identity needed no migration (`d16d0911`)
- docs: the review UI redesign, and the workspace-name regex bug it exposed (`eed26173`)
- docs: review scoping, and the batch accept that could discard un-acceptable rows (`ed61a638`)
- docs: the live install is migrated, and the four writer bugs it exposed (`94e21f38`)
- docs: record the four defects the install pass found (`22c61497`)
- chore: remove dead code across backend and PWA (`2fdf500d`)
- chore: finish turn journals before cost bookkeeping and drop dead route helpers (`c54f53e2`)
- chore(pwa): point index.html at the current static bundle (`c8700610`)
- chore(pwa): stop tracking the generated static shell (`b65eabb1`)
- docs(plans): skills GitHub simplification plan (`6ff1fd67`)
- chore(build): rebuild the PWA static bundle (`1b9b8970`)

## v0.9.1 - 2026-08-18

### Added
- feat: drop claude.ai connector MCP gating (`ed581b33`)
- feat: live installer progress, no preserved old app, boot-style update screens (`8fa941d1`)
- feat(chat): list provider commands and show commands inline in slash picker (`96ee6090`)
- feat(chat): use provider-native session titles instead of a separate title model (`1b2974b0`)
- feat(home): surface failed insights extraction with per-chat retry (`81527b1d`)
- feat(settings): lay out per-provider defaults as three side-by-side columns (`a913227d`)
- feat(apple): gate on-device model on hardware support, drop beta opt-in (`63f2059b`)
- feat(web): render the device panel inline in Settings instead of navigating to /device (`cdd73e77`)
- feat(web): simplify workspace UI when there is a single workspace (`5f50cf0e`)
- feat(providers): add fable to the Claude model picker (`cb8dec6f`)
- feat(settings): surface stock skills in the skill inventory (`ade5acd5`)
- feat(web): add Memory Map page (`3b8c0d21`)
- feat(skills): add stock visual-plan skill with evals and packaging tests (`a49cbfd4`)
- feat(web): integrate Memory Map into the shared sidebar layout (`79e132d6`)

### Changed
- Merge pull request #300 from raffaelefarinaro/chore/sync-develop-v0.9.0 (`3af48ae7`)
- refactor: replace model tier routing with per-provider defaults (`e3af3561`)
- perf(client-mode): pool proxied HTTP connections (`f1990160`)
- Remove the Compare Apple Intelligence insights comparison (`b2ad5d67`)
- refactor: consolidate duplication found by the release /simplify pass (`a788ce9a`)

### Fixed
- fix(desktop): keep notification deep-link pending until PWA confirms delivery (`cf66c481`)
- fix(providers): stop opencode defaulting to normal execution mode (`d37862ad`)
- fix(chat): retry native title reads until the provider publishes one (`ed4d0856`)
- fix(chat): stop flashing the loading skeleton on background refreshes (`7e135883`)
- fix(chat): reconnect the awareness socket on resume even if not nulled (`fc9aa90b`)
- fix(chat): ignore provider placeholder titles in auto-title (`75ebd497`)
- fix(web): keep a settled assistant reply when opening from a notification (`9bb25d0b`)
- fix(evals): stop penalizing injection-aware sentinel flagging (`67c7e777`)
- fix(chat): recover unsent drafts orphaned by empty-chat sweeps (`d1be8b3c`)
- fix(desktop): satisfy cargo fmt and clippy on the notification delivery check (`5c7ab9b2`)
- fix(types): resolve mypy errors from variable reuse across branches (`cbf96bc4`)
- fix(providers): thread the actual target provider through model defaults (`ab2639e1`)
- fix(chat): fix draft-recovery TTL and restore-target workspace (`7c254691`)
- fix(settings): fix commands tab, origin labeling, and non-configurable model row (`4a034243`)
- fix(providers): resolve away Claude tier aliases on non-Claude providers (`7954502c`)
- fix(web): stop the Memory Map graph animating forever, link notes to the file viewer (`382ba912`)

### Maintenance
- chore(web): rebuild PWA bundle (`696630be`)
- chore(web): rebuild PWA bundle (`f9f5360e`)
- docs(web): explain /critique skill and show voice icons in settings (`2e447679`)
- chore(web): rebuild PWA bundle (`156fe396`)
- test: fix stale assertions from earlier commits on this branch (`b2fdba3a`)
- docs: sync stale claims to what actually shipped since v0.9.0 (`2b3dd6fa`)
- docs(skills): add Memory Map to the capabilities catalog (`89b43141`)
- test(evals): add opencode to the release eval provider matrix (`cf9b293f`)

## v0.9.0 - 2026-08-17

### Added
- feat(pwa): number keys pick AskUserQuestion options (`f7c3d87`)
- feat(pwa): copy button on chat code blocks (`3094a5a`)
- feat: background_run MCP tools for long-running scripts (#282) (`7f1449e`)
- feat(providers): add opencode as a third runtime provider (`be848ad`)
- feat(automations): show post-archive work while it runs, and what it produced (`5f9c8f3`)
- feat(release): gate on mypy and a coherent built PWA shell (`7c4a15c`)
- feat(opencode): add a one-shot path for routines and the critique panel (`360bedc`)
- feat(opencode): carry per-model image capability on the catalog (`eaa0add`)
- feat(opencode): log connected-provider changes and add an on-demand refresh (`6fb665d`)
- feat(apple): gate Apple Intelligence behind a beta opt-in (`0bc8310`)
- feat(chat): show the permission mode in the model chip (`15dcc35`)
- feat(workspaces): expose workspace CRUD over MCP; skip terminal insights retries (`8408acc`)
- feat: configure provider defaults for new chats (`260369e`)
- feat: move advanced schedule card (`30e8efc`)
- feat: add install and update progress surfaces (`94dc0c8`)
- feat: unify provider context and native memory (`7fddea1`)

### Changed
- Merge pull request #279 from raffaelefarinaro/chore/sync-develop-v0.8.0 (`ed9f271`)
- Merge remote-tracking branch 'origin/develop' into fix/reentry-summary-scroll-and-setting (`8efe0b5`)
- Merge pull request #284 from raffaelefarinaro/fix/reentry-summary-scroll-and-setting (`c5681fe`)
- Merge #283: number keys pick AskUserQuestion options (`7223b2f`)
- Merge #281: copy button on chat code blocks (`3e2dab4`)
- Merge #282: background_run MCP tools for long-running scripts (`6840366`)
- Merge origin/develop into worktree-quiet-signals (`196c2d7`)
- Merge pull request #285 from raffaelefarinaro/worktree-quiet-signals (`1f77e04`)
- Merge branch 'worktree-fix-bundled-pythonpath-leak' into develop (`3a7cdd9`)
- Merge opencode provider into develop (`3a18cc4`)
- Revert accidental removal of the built PWA shell (`db1d96c`)
- Merge remote-tracking branch 'origin/develop' into feat/opencode-provider (`5e2a4cb`)
- Merge remote-tracking branch 'origin/develop' into feat/opencode-provider (`1a8825f`)
- Merge pull request #286 from raffaelefarinaro/feat/opencode-provider (`b53b755`)
- Merge project context/canonical-doc sync into develop (`a0d135a`)
- Merge pull request #287 from raffaelefarinaro/worktree-fix+icloud-dataless-drop (`35a72a4`)
- skill: add ciao-dev-install for local develop builds (`7d712a7`)
- Merge pull request #288 from raffaelefarinaro/fix/title-immediate-question (`65d3486`)
- Move chat permission mode into the model picker, keep header wordmark visible on narrow panes (`75052ee`)
- refactor(routines): dispatch one-shots by provider, not by injected env (`6ec44d6`)
- Remove the /plan slash command now that the model picker owns plan mode (`e11349f`)
- refactor: remove the Ollama, OpenRouter and custom-endpoint backends (`da97930`)
- refactor(pwa): collapse the model pickers onto three providers (`eef8c95`)
- Redesign routine properties as three editable cards (`2d46481`)
- refactor: remove model_bucket, and resolve tier aliases for opencode (`77a5fab`)
- perf(settings): stop Settings -> Providers blocking on a 12s discovery (`452b346`)
- Merge remote-tracking branch 'origin/develop' into refactor/three-providers (`41006a8`)
- review: harden insights locator and promotion gate (`06a3d14`)
- Merge remote-tracking branch 'origin/fix/insights-quoted-marker' into merge/bugfix-batch (`0fc2fb5`)
- Merge remote-tracking branch 'origin/fix/opencode-chats-sidebar' into merge/bugfix-batch (`6e3f4f6`)
- Merge remote-tracking branch 'origin/fix/workspace-agent-cli' into merge/bugfix-batch (`9e2c6d4`)
- Merge remote-tracking branch 'origin/fix/opencode-auto-approvals' into merge/bugfix-batch (`9ffc5c9`)
- review: close classifier gaps, fix fence-parity inversion, harden auto-approve lifecycle (`5cb0f7a`)
- Merge remote-tracking branch 'origin/fix/opencode-transcript-replay' into merge/bugfix-batch (`0a454a0`)
- review: cache opencode reads, derive subagent status, fix double-rendered result (`068341d`)
- merge: integrate provider, memory, and home activity updates (`934e685`)

### Fixed
- fix(pwa): persist re-entry summary across scroll and add disable toggle (`aefb74f`)
- fix: silence the installer's launchctl probe, and two header layout bugs (`54fb0e9`)
- fix(pwa): export requestReentrySummaryIfUseful from the store (`729c5e3`)
- fix(summary): stop the re-entry note from rendering raw JSON (`b1d63a1`)
- fix(setup): keep readiness working when the process cwd is gone (`1087946`)
- fix(opencode): attach the Ciaobot MCP, accept its models, fix bucket and status noise (`a568da0`)
- fix(schedules): remember the target project by name, not just its id (`e5ea878`)
- fix(schedules): backfill the target project name while its id still resolves (`272b2c8`)
- fix(opencode): auto-approve the control plane, and fix activity rows (`46cd6ef`)
- fix(opencode): project MCP credentials in opencode's interpolation syntax (`3f2a576`)
- fix(desktop): stop the bundled runtime leaking PYTHONPATH into child processes (`5e3cce1`)
- fix(opencode): apply the pre-PR review findings (`e293510`)
- fix(projects): sync project context with the canonical doc both ways (`a305788`)
- fix(desktop-drop): stage cloud placeholders and name the failure (`0eecd1b`)
- fix(pwa): anchor home arrow keys to the active lane (`433feba`)
- fix(chat-header): one type scale and one icon set in the breadcrumb (`246338e`)
- fix(onboarding): clearer folder picker, real Claude Code install check, user-owned Google accounts (`4c4d28a`)
- fix(pwa): make the New Project button work in the desktop app (`aee1906`)
- fix(pwa): surface failures that the desktop webview swallowed (`e5fd3e5`)
- fix(title): fire auto-title immediately on question-shaped prompts (`637043c`)
- fix: two live imports of deleted modules, plus stale prose (`eab7381`)
- fix(insights): locate appended insights robustly; gate event-shaped memory promotions (`4e73591`)
- fix(chats): keep opencode and pi chats visible in the sidebar (`08fa2d0`)
- fix(workspaces): coerce removed provider ids so stale workspaces render and save (`7d76ab0`)
- fix(opencode): stop Auto mode raising a card for every tool call (`1f4053c`)
- fix(chat): keep the model chip within its width budget (`bd47fe6`)
- fix(opencode): replay opencode transcripts after an engine restart (`018fe04`)
- fix(settings): harden workspace provider selection errors (`7ca0a0e`)
- fix: harden provider persistence and opencode mode handling (`79b1887`)
- fix(settings): harden workspace provider selection errors (`841e599`)
- fix: harden provider persistence and opencode mode handling (`f9ec293`)
- fix: treat skill evolution no-proposal as success (`5eae62a`)
- fix: harden insights markers and memory event audit (`4ef728a`)
- fix: preserve launchctl load diagnostics (`c612a46`)
- fix: follow visual workspace order with arrow keys (`3f630fd`)
- fix: reclaim provider sessions when archiving chats (`b8f8dd5`)
- fix: align existing vault onboarding (`76a2a29`)
- fix: keep post-archive activity visible on home (`143ef94`)
- fix: satisfy desktop clippy checks (`4c84dc0`)
- fix: keep vault search snippets private (`b24149e`)

### Maintenance
- ci: assert the installer verifier is usable, not that it is executable (`93ea3d0`)
- test: isolate the bootstrap workspace so five ollama tests stop failing (`2382b45`)
- docs: sync product docs with the shipped product (`844b9a7`)
- docs: three providers, and how to reach everything else (`643c1b1`)
- docs(chats): fix a comment mangled by the prose sweep (`40d3e66`)
- docs: remove retired custom provider surfaces (`d2f62e5`)
- build: refresh PWA bundle entrypoint (`fc602e2`)

## v0.8.0 - 2026-08-13

### Removed
- **`ciao menubar` is gone.** `Ciaobot.app` is the menu bar now, so the old rumps status-bar helper and its `com.ciao.menubar` LaunchAgent are retired: `ciao setup` unloads and deletes that plist on upgrade, because leaving it registered means launchd retrying an executable that no longer ships. Nothing to do by hand (`90afd6f`)
- **The `voice-local` and `tts-local` extras are gone**, along with the `POST /api/voice/install-local`, `POST /api/tts/install-local`, and `POST /api/apfel/install` routes. On-device voice needs no install step any more, so there is nothing for them to install. An existing `pip install 'ciaobot[voice-local]'` becomes a plain install (`90afd6f`)
- Four dependencies dropped: `openai`, `rumps`, `mlx-whisper`, and `kokoro-onnx`. `OPENAI_API_KEY` is no longer read for voice — using Codex as a provider is unaffected (`90afd6f`)

### Added
- **Interactive HTML artifacts.** Ask for a dashboard, a chart, an annotated diff, a timeline, or options side by side, and you get one self-contained `.html` page rendered live in the pinned panel, with a Preview/Code toggle, inline editing, and the same snapshot history as any other file. `GET /api/workspace-html` serves it as `text/html` in a sandboxed frame under a policy that blocks every external request: no CDN, no `fetch`, no session cookie, no reach into the app. So an artifact works offline years later, and model-authored script cannot touch `/api/*` even though it is served from the same host. The new `html-artifact` skill teaches the constraints and ships starting shells plus a small SVG chart helper; prose still goes to `.md` and tables to `.csv`, which support comments an artifact cannot
- **Apple Intelligence as an on-device model.** Session insights and chat titles can run on Apple's local model, and reopening a chat can fetch an ephemeral orientation summary of what it was about — held outside the message list and cleared by the first new message, so it never becomes part of the history the model sees. Generation crosses into the logged-in user session, because FoundationModels reports availability from a launchd agent but refuses to generate there (`ModelManagerServices error 1008`). Settings can re-run the text-only extraction over a few archives that already have insights and report where the headings agree; that comparison never writes to an archive
- **Workspace number keys.** Unmodified `1`–`9` switch to the corresponding workspace in sidebar order, including from the automations view, and stay inert inside text fields so digits remain typeable
- **`Cmd+S` / `Option+S`** shows and hides the sidebar
- **`ciao desktop install`** downloads and installs `Ciaobot.app` without a Gatekeeper prompt. macOS only assesses bundles carrying a download quarantine flag, which browsers and Homebrew casks set but a command-line download does not — so the ad-hoc signed app launches directly, with no "Apple could not verify" dance. Because Apple's notary check is therefore not what guards the download, the installer verifies the release's minisign signature against the same key the in-app updater uses and refuses to install anything that fails. `ciao desktop uninstall` removes it. The first-run wizard now runs the install for you (`--no-desktop-app` on `ciao setup` opts out), and a failed download degrades to the menu-bar launcher rather than failing setup (`90afd6f`)
- **Chat titles are generated on-device** through the bundled `ciaobot-native` sidecar instead of shelling out to the `apfel` Homebrew CLI, with a cloud model as fallback. Existing `apple`/`apfel` title settings keep working (`90afd6f`)
- **Dictation in the comment composer** — annotate a file or a message by voice, including while the agent is still working, in which case the comment rides along on your next message (`9773344`)
- **Keyboard shortcuts now work in the browser**, not just the desktop app, on whichever modifier is actually free: new chat, dictation, and archive are `Cmd+T`/`Cmd+D`/`Cmd+A` in the app and `Option+N`/`Option+D`/`Option+A` in the PWA, where the browser has already spent the Cmd versions on new-tab, bookmark, and select-all. Settings → Shortcuts is shown to everyone with the labels for how you are running it (`a3c2a44`)
- `scripts/check-desktop.sh` runs the same desktop checks CI does — Swift sidecar build, `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test`, a universal `tauri build` — and asserts the sidecar ends up bundled, universal, signed, and runnable inside the built app. Previously nothing compiled the Rust shell locally, so those failures only appeared in CI (`90afd6f`)
- **Start a chat in the right project from the home screen.** Each workspace lane's `+ new` keeps its one-click meaning (a chat in *General*), and a caret beside it opens the workspace's projects, General first. It is dimmed at rest rather than hover-only, because hover does not exist on a phone, and it is reachable by keyboard: arrows move through the menu, Esc closes it and hands focus back (`8bbb960`)

### Changed
- The model picker moves to `Cmd+Shift+M` in the desktop app; macOS reserves plain `Cmd+M` for Minimize Window. Font zoom is `Cmd+Shift+=`/`Cmd+Shift+-` in the app and `Option+=`/`Option+-` in the PWA, because on a US layout `Cmd+Shift+=` *is* the browser's own zoom-in and cannot be intercepted from a page
- Launching lands on the home screen instead of reopening whatever chat was last active. A deep link, notification, or `/chat/:id` URL still wins
- An un-limited Session insights backfill is bounded by `CIAO_INSIGHTS_BACKFILL_MAX` (default 200). One archive is one model call, so an uncapped run from a single click is hours of work on an aged vault; a trimmed run reports `capped_at` and `remaining_after_cap` instead of implying it finished everything
- **Voice is one on-device engine each, and free**: Apple's dictation models for hearing and `AVSpeechSynthesizer` for speaking, both through the `ciaobot-native` sidecar bundled in `Ciaobot.app`. The cloud pair went with them — keeping it meant an API key, two engine pickers, per-minute billing, and a second code path to duplicate what the OS already does. The cost is reach and it is real: voice now needs a **macOS 26+ host with the desktop app installed**, and Settings says so plainly instead of failing when you press record. The constraint is on the *host* only, so a phone or iPad talking to a Mac host still gets voice (`90afd6f`)
- **The documented install is now a one-line installer**: `curl -fsSL https://github.com/raffaelefarinaro/ciaobot/releases/latest/download/install.sh | sh`. It puts a self-contained `Ciaobot.app` in `~/Applications` with Ciaobot's Python runtime and dependencies bundled, so Python, pip, Homebrew, `sudo` and a separate DMG are all out of the picture, and it verifies the release's signature with a native verifier before extracting anything. An existing configured workspace is preserved and reused. Homebrew is no longer the documented path (`975a41f`)
- **Password protection is on by default and can no longer be switched off from Settings.** The first-run wizard asks for the dashboard password (confirmed, minimum 4 characters); `POST /api/auth/settings` sets or changes it but rejects `auth_required: false` rather than ignoring it. The only way out is `PWA_AUTH_REQUIRED=false` in the workspace `.env` — an explicit operator decision made on the machine itself (`2cb10f4`)
- Settings → Automations is now readable: a headline says whether anything is broken and names it, failing automations sort first, and every row states what it does and when it runs instead of carrying capability chips and a success rate. Rows are actionable — a failing Session insights can be re-run over every archive that is missing them, with a one-off model override for when the configured model is the problem (`POST /api/automation/backfill-insights` accepts `{"model": …}`), and the separate "Insights backfill" row is gone: it is that action. Settled one-time migrations fold away behind a disclosure (`cd9d266`)
- Settings → Context no longer describes the workspace guide as one instruction file per CLI. There is a single `CLAUDE.md`; `AGENTS.md` is a symlink to it (`cd9d266`)
- Settings → Skills links to Providers for the skills, plugins, and MCP servers each CLI brings on its own (`cd9d266`)
- The restart notice is a movable card instead of a full-screen takeover, so it no longer blocks the app while a restart finishes (`78b83bd`)
- **The automations sidebar matches the chat sidebar**: no repeated page title, and its create button moved to the footer where the other one lives (`26c9b4c`)

### Fixed
- **Session insights could stop the project doc updating.** With Apple selected, the sentinel model id was passed to the cloud one-shot runner, which rejected it, and the failure was swallowed — so project docs silently stopped folding. Apple is now a backend the routing layer knows about, so it can never be sent upstream
- **Closing a chat could delete it.** The PWA approximated the server's "is this an abandoned draft" rule but cannot see `user_turn_count`, so a chat whose messages were not loaded — or one just given a fresh session — read as disposable and was deleted, with Esc as one of the paths there. Deletion on close now asks the server to re-apply its own rule and decline
- Apple Intelligence output arrived with its line breaks stripped, so a whole `## Session insights` block was written into the archive as one physical line, and specific failures ("requires macOS 26 or newer", "still downloading") were replaced by a raw AppleScript error
- Opening Automations and running a schedule no longer drops the chat you had open
- Restart reports why a step failed instead of a truncated prefix of it: output is kept from the end rather than the start, both stdout and stderr are captured, the whole thing is logged, and the specific case of a Homebrew-installed engine — which pip cannot replace in place because that install has no `RECORD` file — is named rather than dumped. The error is also shown once now, not twice
- Settings → Automations stops listing automations that cannot run here. `job_runs_latest.json` never expires an entry, so a job removed from the code (the startup PWA rebuild, dropped in v0.6.x) kept a stale green row forever; retired ids are now filtered out. Weekly Dependency review is hidden unless its `system-dependency-review` schedule is actually installed — it is no longer a stock schedule, so nothing triggered it on a fresh install (`cd9d266`)
- First-run setup no longer re-registered the retired `com.ciao.menubar` LaunchAgent immediately after deleting it. Normally the plist was already gone and the block did nothing, but when the unlink failed it left launchd retrying a missing executable forever — the exact state the cleanup exists to prevent (`75b6555`)
- The restart notice bounds the message it renders, so a long server error can no longer stretch the card off-screen (`e85ceee`)
- Toggling launch-at-login no longer mislabels which machine it applies to when viewing a host's Settings from a client (`3d30473`)
- **Closing a chat no longer discards what you had typed.** Esc closes a chat even while the composer is focused, and a New Chat holding an unsent prompt read as an abandoned draft, so it was deleted and the text went with it. Staged images and comments count as unsent content too. Chats the *server* sweeps (on restart, or when you create another chat) can still take a draft with them - see issue #277 (`66ab16e`, `21446e4`)
- **The installer could leave you with no menu-bar app.** `launchctl bootout` is asynchronous, so the bootstrap that followed it either failed outright or found the stale job still registered - pointing at the bundle the install had just moved aside. Both failures were swallowed. The reload now retries until the loaded job names the new app, and says so if it never does (`877d42e`)
- **Running the engine invalidated the app's own code signature.** The bundled Python wrote `__pycache__` next to sources inside the signed bundle, so `codesign -v` failed on an app that had merely been used. Bytecode goes to a cache outside the bundle now (`877d42e`)
- **The nav label was clipped mid-word.** The row needs more width than the sidebar's old default, so "automations" rendered as "automation" jammed against the pill edge. The sidebar starts wider, the highlight has its padding back, and below the width where the label fits it is dropped rather than cut in half (`df37736`, `26c9b4c`)
- **The home status line sat neither centred nor aligned**, 140px inside the lanes it describes, because it capped its width differently from them (`df37736`)
- **Eight defects found by reviewing this release**, including a service worker that wiped every chat's unread badge when you dismissed one unrelated notification, an image-capability probe that blocked the event loop for every other request on the server, and a failed engine restart that skipped the app restart after an update (`66ab16e`, `4b2143c`)

### Maintenance
- On-device generation no longer puts the prompt on a shell command line, where `ps` exposed chat transcripts to any other local user on the machine
- The on-device availability probe no longer re-runs a blocking subprocess on a timer on the chat-title and insights paths, and the re-entry summary builds its transcript off the event loop
- `claude-agent-sdk` 0.2.137, `notebooklm-py` 0.8.0; stale `openai` tracking dropped
- `claude-agent-sdk` 0.2.128 → 0.2.131
- LICENSE carries an explicit copyright line and the full Apache appendix (`aa4c919`)
- `uv.lock` synced (`e823ec9`)
- Corrected two stale in-code docs this release falsified: the capabilities skill still advertised cloud OpenAI transcription and `mlx-whisper` with a `CIAO_TRANSCRIPTION_MODEL` override, and `ChatLayout` still called the modifier shortcuts desktop-only (`75b6555`)

## v0.7.1 - 2026-08-04

### Added
- feat(voice): switch cloud transcription to gpt-transcribe and surface model in Settings (`2e2e4b6`)
- Native macOS permission checks for microphone, notifications, and camera, so dictation can tell "not yet asked" from "denied" instead of failing opaquely (`ad37753`)
- Chat header chip naming the routing provider, model, and thinking level at a glance — the full pill on desktop, the brain button alone on narrow screens (`b7d1656`, `f61ee89`, `ca37d4e`)

### Changed
- Merge pull request #245 from raffaelefarinaro/chore/sync-develop-v0.7.0 (`95298a0`)
- Surface delegate parent/child links and hide nested subchats from home. (`7976647`)
- Reclaim Codex threads on archive, delete, and new session. (`01f08e6`)
- Merge branch 'feat/ollama-haiku-0731-default' into develop (`290381d`)
- Skip result-ready toasts and pushes for delegate chats. (`166e3a1`)
- refactor(memory): collapse bounded memory into CLAUDE.md regions (`6952d67`)
- Enable Claude SDK ``exclude_dynamic_sections`` so cwd/git/OS leave the system-prompt cache prefix (`6efb45c`)
- Give the bounded-memory region grammar and guide diagnostics one owner in `memory_tool`, and drop dead parameters left by the region migration — including the unused `target` argument on the `memory_proposal_resolve` MCP tool and the `user_entries`/`expired_user_entries` aliases in the memory audit payload (`62a4539`)
- Ollama's haiku tier moves to `deepseek-v4-flash:0731-cloud`, as does the insights fallback used when a caller has no workspace context (the backfill script). Session insights on Automatic are unaffected: they follow the chat's workspace sonnet tier, which for Ollama is `kimi-k2.7-code:cloud` (`9dfbae9`)
- Remove the 100%/120% font-scale preset buttons; the font baseline is set once and no longer toggled from the UI (`3e68489`)
- Settings → Automation no longer names a single model for an Automatic routine. Chat titles and Session insights both resolve from the chat's workspace, so the summary now says so and lists the per-workspace models; `/api/settings/routines` gained `title_model_by_workspace` / `insights_model_by_workspace` (`ccb0108`)
- Architecture review cleanup (#247): split the `node_*`/package handlers into `ciao/web/routes_node.py` and the MCP HTTP endpoints into `ciao/web/routes_mcp.py`, extract `SettingsAutomation.vue` and a shared `useFileComments` composable, and delete 11 dead control-plane methods. `docs/ARCHITECTURE.md` now indexes every top-level `ciao/` module, enforced by `tests/test_architecture_doc.py` (`07a7626`)

### Fixed
- Fix the dev-mode desktop rebuild (Settings → Restart) failing with an unexplained `tauri build` error: the build now locates a Rust toolchain that is installed but off `PATH` (Homebrew's rustup keeps `cargo` in `opt/rustup/bin`, invisible to a launchd- or Finder-started engine), refuses up front with install instructions when there is genuinely no toolchain, and reports a failed step's stderr instead of only npm's command echo
- Stop session insights and the schedule attention classifier failing on slow or large-context sessions (#248): the per-call timeout is now `CIAO_INSIGHTS_TIMEOUT_S` (default 600s, was a flat 120s against a path measured at 214–253s), transcripts are trimmed to `CIAO_INSIGHTS_MAX_INPUT_CHARS` oldest-first so they fit the model's context window, and an oversized-input 400 is no longer retried with the identical payload
- Home-screen arrow keys moved two cards per press in the desktop app (the keys were handled by two listeners at once) and Esc did nothing in the browser (it was bound desktop-only). Both now work in the PWA and the app, and Esc closes a chat even while typing in the composer (`bd681fe`, `8558806`)
- The live token counter no longer sums the same context once per tool call, which inflated it into the millions; it reports the latest context size (`9b6bcb9`)
- A Task subagent's thinking no longer leaks into the parent turn's trace or persists as a stray message after the subagent ends, and expanding a subagent panel no longer collapses the activity bubble around it (`b11476d`, `4b0c4d4`)
- fix(web): keep pinned-file edits when a model turn ends (`c64ba6f`)
- fix: restore VoiceTranscriber config for cloud gpt-transcribe (`183a1e4`)

### Maintenance
- chore: bump openai to 2.52.0 (`12a65e3`)
- `npm run tauri dev` works again: vite now binds the port `tauri.conf.json`'s `devUrl` expects, and the notification-center delegate is skipped in an unbundled process where macOS raises an uncaught `NSException` (`5a15dd0`)
- Remove the dead control-surface A/B benchmark: `ciao/control_surface_benchmark.py`, its test, and the `benchmark-control-surfaces` CLI subcommand. `control_surface` now accepts `legacy` and `mcp`; an `auto` value falls back to `mcp`, which is what the pre-decided evaluation already resolved to (`04deda3`)

## v0.7.0 - 2026-08-02

### Added
- feat(web): rescale font baseline and add 100%/120% preset toggle (`5dcb90d`)
- feat: show connected remote clients on host Settings page (`754b66a`)
- feat(web): rescale font baseline and add 100%/120% preset toggle (`fd87548`)
- feat(web): surface thinking-level picker in chat model dropdown (`a45c2a6`)
- feat(web): remove manual thinking-promotion affordance (`67bb61f`)
- feat(node): make client mode mirror the host, with one device panel (`9f5820d`)
- feat: schedule-triggered chat banner with durable schedule backlink (`c641de5`)
- feat(web): document keyboard shortcuts in Settings (`fa3517d`)
- feat(engine): rebuild the desktop app on a dev-mode restart (`64a956f`)
- feat(web): remove the product tour (`420c987`)
- feat(labels): add label-hygiene audit for open GitHub issues (`f079e2d`)
- feat(chats): delegates, writable sub-chats that wake their supervisor (`8375ceb`)
- feat(web): nest delegate chats under their supervisor in the sidebar (`e113df4`)
- feat(web): drag chats between projects (`eb48ea3`)
- feat: add custom compatible providers (`c7949dd`)
- feat: validate vault frontmatter (`51a72ad`)
- feat: validate vault markdown links (`5bd679e`)
- feat: report vault health findings (`fc8a1be`)
- feat: add plan mode composer toggle (`cfa0f23`)

### Changed
- Merge pull request #213 from raffaelefarinaro/chore/sync-develop-v0.6.5 (`98204db`)
- remove onboarding card and getting-started checklist (`ba1ffe1`)
- Merge branch 'fix/subagent-synthesis-nudge' into docs/gatekeeper-first-launch (`c44c9e2`)
- Merge branch 'fix/cask-app-deletion' into docs/gatekeeper-first-launch (`50beeed`)
- Know how to issue bugs and requests on gh (`341fcb6`)
- Merge pull request #239 from raffaelefarinaro/feat/schedule-banner (`64adef4`)
- Merge pull request #232 from raffaelefarinaro/docs/gatekeeper-first-launch (`76a58a0`)
- Merge branch 'chore/issue-233-mcp-1.29' (`949b3c8`)
- Merge branch 'fix/issue-187-branch-backup' (`2f6f75c`)
- Merge branch 'chore/issue-235-label-hygiene' (`da2d56a`)
- Merge branch 'fix/file-surface-viewers' (`a525c26`)
- refactor: delete the agent handoff primitive (`a47e8cc`)
- Merge branch 'main' into feature/delegate-subchats (`42fe312`)
- Merge chore/dead-mcp-role into main (`499a857`)
- Merge custom providers and chat drag work (`1222124`)
- Merge pending feature branch changes (`ea2623d`)
- Merge develop into feat/issue-237-vault-health (`039fc27`)
- Merge pull request #242 from raffaelefarinaro/fix/develop-mypy-baseline (`3dac15f`)
- Merge develop after type-check fix (`dc98e5f`)
- Merge pull request #241 from raffaelefarinaro/feat/issue-237-vault-health (`a1118ae`)
- Merge remote-tracking branch 'origin/develop' into feat/issue-236-plan-toggle (`a230ff5`)
- Merge pull request #243 from raffaelefarinaro/feat/issue-236-plan-toggle (`1d711ea`)

### Fixed
- fix(subagents): hold the synthesis nudge when the parent asked a question (`ff04782`)
- fix: stop the bundle refresh from deleting the cask's Ciaobot.app (`89143a3`)
- fix: never regenerate the legacy launcher when the desktop app is installed (`f928713`)
- fix(web): route every destructive action through the shared confirm modal (`17c1113`)
- fix(web): stable render keys for chat transcript items (`403892a`)
- fix(web): announce new and forked chats over /ws/events for live sidebar sync (`d7d7bf5`)
- fix: clear the background-agent count when the CLI never reports completion (`7157060`)
- fix(notify): give a client node the host's notifications (`208d416`)
- fix(files): make file_surface actually open the panel, and say when it did not (`17e4c43`)
- fix(notify): stop an empty first poll from eating the first notification (`d2a80a4`)
- fix(web): classify a client as local from the TCP peer, not X-Forwarded-For (`078b627`)
- fix(node): only serve hashed /assets locally in client mode (`ffc2591`)
- fix(home): tint home-recent pulse bubble with the chat's workspace color (`fe364c6`)
- fix(notify): skip chat_result_ready + push for banner-only subagent replies (`b19b002`)
- fix(desktop): stage promise-backed screenshot drops (#238) (`2ebdb16`)
- fix(providers): put absolute paths in the image manifest (`926c17a`)
- fix(web): make the loop marker on a chat row visible (`ac8af95`)
- fix(web): keep the thinking chips reachable on the real gpt-5.6-sol (`c6a4f98`)
- fix(engine): widen interrupt sentinel to cover 'for tool use' variant (`ff955ce`)
- fix(notify): keep the banner floor off replies the user asked for (`5e2d0b5`)
- fix(web): bind the shortcut refs in both template branches (`717d73e`)
- fix(desktop): make the bundle swap recoverable and never guess at liveness (`c1c12b1`)
- fix(desktop): look for the real Mach-O name inside the bundle (`d053655`)
- fix(web): make switching off fable actually switch (`fcd49a3`)
- fix(web): re-measure the viewport on resume so --app-h unlatches (`7f52be2`)
- fix(web): keep the comment compose popover above the keyboard (`d9eea26`)
- fix(desktop-drop): scope screenshot-unreadable message to NSIRD paths (#238) (`eb90e3a`)
- fix(mcp): report honest client-presence signal from file_surface (`a531c71`)
- fix(backup): converge on a per-commit backup ref when the branch diverged (#187) (`9c36431`)
- fix(desktop-drop): keep a friendly message for non-screenshot permission errors (`8026905`)
- fix(delegates): stop telling the supervisor chat_get returns a transcript (`ae07e06`)
- fix(delegates): report a quota-deferred delegate as deferred, not failed (`1669266`)
- fix(claude): keep background shell work in turn (`236c668`)
- fix: improve retry and deferred message handling (`8b4ba84`)
- fix: guard plan toggle draft cleanup (`63663fc`)
- fix: close vault health lint review gaps (`ff60908`)
- fix: surface vault traversal failures safely (`a71f7e2`)
- fix: avoid secondary vault traversal (`b1d9ad4`)
- fix: restore develop type checks (`256d14c`)
- fix: restore plan mode return state (`d098ae1`)
- fix(preflight): skip nested git checkouts when expanding changed dirs (`34a13f1`)
- fix(codex): keep a completed turn's answer visible when it has no final_answer (`5258da5`)
- fix(providers): create the custom-provider token file at 0600 (`7d4e545`)

### Maintenance
- docs: document the real Gatekeeper approval flow and the cask app conflict (`201b9e6`)
- test(memory-injector): drift-pin the Issue labeling section (`6330f11`)
- chore: retire the anonymous bug-report form, keep GitHub issues only (`23cce3b`)
- chore: drop the retired [Report] label from the issue-labeling convention (`add0cde`)
- docs(prompt): describe what file_surface actually skips (`884104a`)
- test(providers): stop CIAO_ACTIVE_WORKSPACE leaking into the no-env case (`55e958d`)
- chore(web): rebuild bundle after the merge (`e0774f6`)
- chore(web): clear the lint backlog down to typed-any work (`4267c6b`)
- chore(web): rebuild bundle after the lint cleanup (`56f6b6c`)
- chore(web): type the remaining API responses, lint now clean (`09496bc`)
- chore: bump mcp SDK to >=1.29.0,<2.0 (#233) (`4323307`)
- docs(control_plane): explain the flakiness, not just the failure (`cfa3f84`)
- test: isolate CIAO_WORKSPACE so three ollama tests stop failing locally (`3c2907f`)
- chore(mcp): drop the dead principal role plumbing (`2b248aa`)
- docs: explain GWS sandbox certificate retry (`88aba56`)
- docs: design focused vault health lint (`b7b0989`)
- docs: plan focused vault health lint (`54cbdfe`)
- docs: describe vault health validation (`239bbbc`)
- test: cover plan chip pending state (`cc6635c`)
- chore: consolidate pending workspace changes (`2e5e447`)
- chore: consolidate pending workspace changes (`2b6393f`)
- docs: describe vault lint checks (`ab2b8b3`)
- docs: clarify plan mode restoration (`3eea1f5`)
- chore: ignore local operator secrets directory (`06de7f9`)
- docs(capabilities): catalog custom providers and plan mode (`f8152a2`)
- test(web): drop the stub for the deleted ProviderSubchatPanel (`7cb80ad`)
- docs(release): correct two stale traps (`7659d67`)
- docs(release): record the cargo prerequisite (`36b2385`)
- docs: correct comments the v0.7.0 changes made wrong (`f8259ea`)
- chore: drop the author's absolute paths from the repo (`3fc96bd`)

## v0.6.5 - 2026-07-30

### Changed
- A device connected as a client now looks exactly like opening the host's own
  address in a browser: it serves the host's app build instead of its own, so a
  newer host can no longer be driven by an older local screen without saying so.
  The password in Settings is the host's, the one you typed to get in, and every
  card on that page belongs to the host and now names it.
- Everything about the computer in front of you moved to one page, **This
  device** (`/device`), reachable from the client banner and from Settings: its
  role, its connection to the host, disconnect, and its own version and update.
  Nothing else in the app is about the local machine anymore, so it is always
  clear whose data a screen is showing. That page keeps working when the host is
  unreachable, since it is where you go to disconnect.

### Fixed
- A device connected as a client gets notifications again. Its menu bar read a
  queue that only the machine running the chats ever writes, so on a client it
  stayed empty forever and the native banner never fired. The host's tray showed
  your notifications while you were sitting at the other Mac, which left browser
  push, the least reliable channel, as the only way to reach you. The tray now
  reads that queue through the engine, so in client mode it shows the host's
  notifications and both machines alert you at the same time.
- Changing the host's password from a connected client no longer cuts that
  client off.
- A file the assistant surfaces now actually opens. Closing one pinned file used
  to block every later surface request in that chat, silently, so deliverables
  stopped appearing with no sign anything had been suppressed. Dismissals are
  remembered per file instead of per chat: the file you closed stays closed
  across reconnects, a new one still opens. An explicit surface also replaces
  whatever is pinned, and on a phone it opens the file viewer instead of doing
  nothing, since there is no side panel there.
- The `file_surface` tool reports how many clients were listening, so the
  assistant can no longer claim a file is in your panel when nobody had the chat
  open.
- The loop indicator in a chat's loop banner is now legible. It inherited body
  text size, so the heartbeat glyph was lost next to the loop title and the
  Start/Stop buttons.
- Pasted URLs are read with `defuddle` first instead of `WebFetch`. The rule
  existed but lived only in a file that PWA chat turns never load, so it never
  applied where most turns happen; `WebFetch` is now explicitly the fallback for
  non-HTML targets.
- The release verification job works again. It had been failing since v0.6.3
  because a freshly installed app cannot launch unattended while the download
  quarantine flag is set, which halted the app before it started its engine.
  This never affected published releases — the engine, app, and Homebrew
  packages shipped normally each time — only the automated check that installs
  and launches them afterwards.
- The "background agents running" indicator no longer sticks after the agents
  have finished. Ciaobot waited on a completion record that the CLI sometimes
  writes only at the start of the next turn, or never writes at all, so the
  count could sit at one until you sent another message. It now reads each
  agent's own transcript as well, and clears the count whenever it stops
  watching instead of leaving a badge that nothing can take down.

### Maintenance
- The desktop app records engine start-up failures to its log instead of
  discarding them, so a backend that fails to come up says why.
- Release verification can now be re-run on demand against an already published
  version, and runs on any change to itself, rather than only once per release.
- CI launches the app bundle it just built and waits for the engine, so a
  start-up regression is caught on the pull request that introduces it.

## v0.6.4 - 2026-07-29

### Fixed
- fix: configure smoke workspace before app launch (`8623999`)

## v0.6.3 - 2026-07-29

### Fixed
- fix: detach app launch in release smoke (`5cb7683`)

## v0.6.2 - 2026-07-29

### Fixed
- fix: launch installed app directly in release smoke (`ed47745`)

## v0.6.1 - 2026-07-29

### Fixed
- Workspace switches now land on the home screen instead of opening and
  loading an arbitrary chat. Creating a chat in another workspace no longer
  waits for the previous first chat's transcript.
- Homebrew installs now trust and install the engine formula before the cask;
  the release smoke test follows the same flow, and generated casks use the
  current macOS dependency syntax.

## v0.6.0 - 2026-07-29

### Added
- **Native macOS app.** The Homebrew cask now installs `Ciaobot.app` together
  with the engine. The Tauri shell owns the window, menu bar, native
  notifications, Finder drag-and-drop bridge, start-at-login preference, and
  a single signed updater that advances the engine and app together. Existing
  Homebrew installs migrate in place: the workspace and server LaunchAgent are
  reused, the legacy menu-bar helper is disabled with a recoverable backup,
  and the old `Ciaobot Server.app` moves to the Trash once the engine is
  healthy.
- **Host/client nodes.** A Ciaobot instance can now run as a *client* that tunnels to a
  *host* over a passworded connection. The client proxies API calls and WebSocket streams
  to the active leader, rewrites `Origin`/`Referer` on state-changing requests, and keeps
  the menu bar tray in sync with standby/leader status. Peer URLs are normalised
  (protocol prefix, default port 8443) so a bare hostname is enough
  (`257022b`, `66b04b5`, `0374c97`, `c8f31ba`, `8b58041`, `1a8ef5d`).
- **Comments as overlays.** The legacy comment sidebars are gone. Comments now open as
  floating, hover-pinned popovers in the transcript, the file viewer, and the pinned-file
  panel, all sharing one `CommentComposePopover`. The composer drops the redundant
  selection quote — the highlight already shows what was picked — and editing an existing
  comment happens in a popover anchored to its chip rather than a full-height drawer.
  A comment now also carries the role and paragraph of the text it quotes, so the model
  is not left guessing which reply a repeated phrase came from
  (`501a01a`, `25f31ea`, `82d60dd`, `0da5348`, `6e627a4`, `76f1d4c`).
- **Superseded harness skills are hidden.** The bundled CLI ships skills that either bypass
  Ciaobot's own surfaces (cloud routines, harness cron loops, design sync) or duplicate one
  the PWA owns (settings, permissions, diagnostics, per-project run stubs). These are now
  removed from the model's context via `skillOverrides` *and* denied at execution, which
  keeps the model from reaching for the wrong surface and saves the per-turn context cost
  of their descriptions (`556263c`).
- **Auto-turn marks.** A user turn fired by a loop or schedule is marked `↻ auto` in the
  transcript, so a self-driven turn is no longer indistinguishable from something you typed
  (`556263c`, `6e627a4`).
- **Per-workspace accent colour.** Each workspace picks one of five presets in Settings and
  the PWA tints its chrome to match, so which workspace you are in is visible at a glance
  instead of something you read off a label (`9ae33bb`).
- **MCP settings you can actually edit.** Servers, secrets, and asset labels are editable
  from Settings, and the Providers page lists only the platform connectors and skills that
  are enabled (`9c42f5e`, `5afe526`).
- **AI OS context hygiene.** Entity tagging, memory expiration, and an `os-audit` suite for
  workspace roots, vault links, skill budgets, instruction clashes, and stale memory
  (`7ae596d`).
- `/pr` skill, and releases are now gated on `/code-review --fix` (`1cbd8e8`).

### Changed
- Host and client settings are simplified for host mode, with the card moved lower in
  Settings (`1aeb3e8`, `2baee33`).
- Hovering a comment no longer re-renders the whole transcript (`ae41941`).
- Claude's mid-turn progress narration folds into Activity instead of interrupting the
  reply (`7e60815`).
- Creating a loop over MCP starts its cadence immediately and arms it for the next server
  boot, and loop mutations broadcast `loops_changed` so open tabs stop showing stale state
  until a reload. `autostart` only ever governed server boot, so a fresh loop used to sit
  stopped while the model reported it running (`556263c`).
- Trimmed over-constraint from the system prompt for Claude 5-generation context
  engineering (`094b0cd`).
- Dependency refresh across backend and frontend (`3843eaa`).

### Security
- **Workspace names are the user's, not the app's.** Nine sites branched on a
  workspace being called literally `personal` or `work` — the names the first
  release happened to ship (#197).

  Most consequentially, a workspace with any other name had its vault placed
  *next to* `memory-vault/` instead of inside it, where the vault index, the
  linter and the memory-proposal scans never looked. Vault resolution now lives
  once on the config, is the same for every name, and is *pure* — it reads the
  workspace registry and never probes the filesystem, so a vault cannot silently
  relocate mid-life. New workspaces — including a fresh first workspace from
  setup — always receive `<CIAO_VAULT_ROOT>/<workspace-name>`. An adopted notes
  folder or install whose vault sits at an older location keeps that location
  pinned and persisted: nothing moves silently, and `ciao os-audit` (and PWA
  diagnostics) direct the operator to an interactive Ciaobot migration chat
  that can inspect conflicts, back up the source, update the registry, and
  restart into the standard layout.

  Saving *any* workspace setting used to rewrite that workspace's `vault_root`
  to its bare name, which pointed a setup-created or external vault at a
  directory that did not exist while the real content stayed put. Fixed:
  workspace locations are read-only in Settings, existing locations are
  preserved, and request-body paths such as `/` or `..` cannot redirect agent
  writes or filesystem scans. Named vault children are also rejected when a
  symlink would resolve them outside the configured vault.

  Also: the sync-conflict chat no longer hard-errors without a `personal`
  project; title/insights model routing resolves against the primary workspace;
  a new project with no workspace lands in one that exists; the vault linter
  checks every workspace root; the model-bucket fallback no longer keys on the
  name `work`; an unregistered workspace name gets the default denylist instead
  of an empty one; and legacy unprefixed vault entries, memory proposals, and
  skill proposals take an explicit owner from the registry rather than from
  directory order, transcript labels, or a workspace literally named
  `personal`, which could expose or file a private workspace's data in a client
  workspace.
- Ciaobot no longer ships an opinion about the self-hosted n8n MCP. It was
  denied by default in a workspace named `personal` and nowhere else; it is
  project-scoped in `.mcp.json`, so it exists only where you configured it, and
  which workspaces see it belongs in that workspace's "Extra disallowed tools"
  field.
- **Local-only endpoints are gated on the peer address, not the `Host` header.**
  `/api/node/handover` and `/api/menubar-chats` were reachable unauthenticated from the
  network: the first could force-promote a node — demoting the real host, pushing its vault
  — and forward the stored host session cookie to a URL of the caller's choosing; the
  second leaked chat titles and workspace names. Both now require a loopback peer or a
  session, and the handover target must be the host the node is actually connected to.
  Setup-token redemption moved to the same check — its old gate read the caller-supplied
  `Host` header. Enabling password protection from a non-local device is still allowed and
  now logged with the peer address: a headless host reached over a tailnet has no localhost
  browser, so requiring a local caller would leave it permanently unprotectable
  (`4fad3a2`).
- The pre-commit secret scan no longer exempts everything under any `tests` directory or
  any file merely named `test_*`. A `tests/credentials.json` inside the vault, or a stray
  `test_config.json`, was being committed and pushed unscanned (`4fad3a2`).

### Fixed
- **Loops:** a loop whose target chat was deleted no longer recreates one every interval
  forever — the replacement chat is persisted instead of being discarded by the status
  write-back — and an orphaned loop is no longer re-homed into an arbitrary workspace
  (`4fad3a2`).
- **Transcript:** past turns keep their Activity trace while a later reply streams, and a
  tool call that was denied no longer leaves an Outputs card for a file it never wrote —
  including on Codex, whose approval ids needed mapping to the tool call they gate
  (`4fad3a2`, `556263c`).
- **Unattended turns really do run in bypass.** The mode was documented and plumbed but
  never applied, so a loop that fetched a page and wrote a file auto-denied its own first
  tool call and did nothing, every interval. A message you type while a tick is in flight
  is no longer treated as unattended either, so it keeps its approval prompts.
- **Comment editing works again.** Clicking a staged comment's chip reopens it in the
  shared composer; the edit popover had lost its markup.
- **Comment composer:** the popover clamps itself to the viewport, so commenting near the
  bottom of a transcript or file no longer puts Save below the fold where a fixed-position
  element cannot be scrolled to (`4fad3a2`).
- **API errors:** the "redeploy your server" hint is now reserved for a genuinely missing
  route. A plain-text 500, a proxy 502/503, and a real `404 {"error": …}` each report
  themselves, instead of sending people to redeploy a healthy build (`4fad3a2`).
- **Node/auth:** stop client login loops and the host auth-check storm; restore
  host-password login; guard against self-proxying; restore the standby role check in
  `get_proxy_target_url` (`4db2291`, `2abf265`, `e7436e0`, `7859140`).
- **MCP:** schedules and loops inherit the calling chat's project and workspace;
  project/chat resolution defaults to the active session; `chat_archive` targets the caller
  chat (`7a32a9c`, `6211c44`, `f5205c2`).
- **Loops:** preserve project context and auto-create a chat when the loop target is gone
  (`276c2d8`).
- **Chat:** reject prompts and WebSocket requests to archived chats early; skip non-vision
  model fallbacks for image prompts; broadcast `chat_archived` over `/ws/events` for
  cross-tab sync; defer meta-question openers to the first assistant reply
  (`2732fab`, `a28323f`, `8f46354`, `65ac6cd`).
- **Mobile/UI:** stop iOS auto-zoom on input focus and hide the homepage under an open
  sidebar; stretch lone home tiles with an auto-fit grid; keep the model selector dropdown
  clear of header controls; anchor late subagent panels to their spawning turn; auto-align
  the active workspace and expand the parent project when navigating
  (`5bbcb11`, `a518af9`, `33b3b02`, `b5d260b`, `feba77b`).
- **Streaming:** refine trace-buffer clearing and the thinking threshold (`8ebf888`).
- **Providers/GWS:** name the host and error category on connection failures; require
  confirmation before a GWS health "re-authenticate" push; debounce GWS health monitor
  false alarms (`31652ec`, `3cd67ca`, `5ba9a18`).
- **Preflight secret scan:** ignore worktrees and env templates, and stop `secretary.md`
  style names from warning (`30e00b1`, `aeaa77b`; scope corrected in `4fad3a2`, above).
- **Sessions:** recover from a non-fast-forward push rejection via auto-merge (`041b84a`).
- Entity tagger no longer false-positives on README collisions and self-scans (`51616b3`).
- Removed stale Pi references from engine comments, docstrings, and tests (`88e1fa0`).
- CI: cleared the mypy and PWA-docs errors blocking Ciao CI (`3c00005`, `989cb5c`, `cb7ee30`).

### Maintenance
- Documented auth settings, menu bar chats, and node connect in the API docs (`4df84ca`).
- Added #agentswelcome AI agent contribution guidelines (`e14cabc`).
- Aligned docs and the capability skill with shipped Settings and MCP memory (`5524f29`).
- Bumped the service-worker cache name to v0.6.0 so clients pick up the new build.

## v0.5.3 - 2026-07-23

### Added
- feat: command palette, vault backlinks, mypy-clean backend + quality tooling (#167) (`1cb614c`)

### Fixed
- fix(release): keep a top-level __version__ literal for the release tool (`39867b5`)

### Maintenance
- chore(release): bump service-worker cache name to v0.5.3 (`4892668`)

## v0.5.2 - 2026-07-21

### Added
- feat(chat): auto-surface freshly written .md/.csv in the pinned panel (`3d0878e`)
- feat(schedules): make automations explainer an info callout, cover auto-archive (`87cb2dd`)
- feat: add startup insights backfill option and refactor backfill core logic (`d2690d1`)
- feat(settings): add automations tab with background runs history and insights backfill trigger (`bd5f0a8`)
- feat(chat): drag files/folders into the composer to insert their path (`a7421df`)
- feat(gws): unify OAuth scopes across profiles, document the profile wrapper (`62717c3`)
- feat(config): deny PWA-irrelevant harness tools by default in every workspace (`bd7f0e9`)
- feat(pwa): surface replies that Ollama-routed models bury in thinking (`6adfa9f`)
- feat(projects): add reorder endpoint for sidebar drag-to-reorder (`a1167d2`)
- feat(pwa): home-screen jump-back-in grid, project drag-reorder, tidy sidebar (`f192efd`)

### Changed
- Merge pull request #161 from raffaelefarinaro/chore/sync-develop-v0.5.1 (`bc5f03e`)
- ui(settings): dock MCP tool usage counters into the card header (`10e6058`)
- Surface out of credit errors and trigger automatic retry (`21cc545`)
- web: allow billing and spend limit errors to auto-retry even with progress (`2c02036`)
- web: fix trace summary wrapping and hide secondary metadata on narrow screens (`034dbf3`)
- refactor(mcp): trim redundant vault tools, enrich schedule/loop docstrings, rename provider-consultation to agent-handoff (`3b0661e`)
- refactor(mcp): trim tool catalog 78->42, migrate plumbing to CLI (`f702dd8`)
- refactor(config): drop the unused personal denylist alias, dedup extras branch (`da1bdbe`)

### Fixed
- fix(chat): stop double-rendering subagent activity in the parent trace (`45b6943`)
- fix(chat): merge trailing tool calls into the single turn Activity group (`99059ac`)
- fix(chat): auto-resume turns dropped by a mid-response connection close (`6d18866`)
- fix(mcp): stop strict_mcp_config from suppressing claude.ai connectors (`5d1e4b8`)
- fix(claude): name host on ENOTFOUND, silence benign SDK control-task errors (`78595b1`)
- fix(chat): show each assistant reply as its own bubble, hide rate-limit noise (`5c6410f`)
- fix(chat): stop queued follow-up messages from vanishing on a non-retryable error (`02e7642`)
- fix(chat): redesign the in-chat permission approval card (`14b95b0`)
- fix(chat): stitch /messages history across a mid-conversation SDK session rotation (`c60c964`)
- fix(chat): persist queue reorder/edit/remove when there's no live stream (`f27176c`)
- fix(chat): fold repeated compaction status ticks into one live trace line (`af5c574`)
- fix(loops): resume into a fresh chat when a loop's target was archived (`7ec9b95`)
- fix(schedules): record last_run_chat_id synchronously on auto-fire (`3cb001c`)
- fix(triage): exclude startup triage's own runs from the failure report (`8f4ec60`)
- fix(triage): scope the self-loop exclusion to triage dispatch only (`3b7f3aa`)
- fix(chat): resume instead of replaying on a mid-turn quota limit (`566b6e4`)
- fix(pwa): restore the Backfill insights endpoint after the scripts refactor (`e0210ac`)

### Maintenance
- docs(readme): position Ciaobot as an owned second brain vs Claude Cowork (`ab717f3`)
- docs(readme): add Ciao! mascot hero banner (`2862626`)
- chore: bump openai dependency to 2.46.0 (`aec717e`)
- chore: rebuild PWA bundle (`77d4ed4`)
- docs(release): make the pre-release quality review a mandatory blocking gate (`080da58`)
- chore: disable Claude Code Artifacts across all dispatched sessions (`07515a6`)
- chore(skills): clarify sync summary wording (custom-agent symlinks) (`41baadb`)
- docs(capabilities)/chore(pwa): catalog drag-to-composer, fix misleading comments (`b6f63a1`)

## v0.5.1 - 2026-07-19

### Added
- feat(ollama): default opus tier to minimax-m3:cloud (`f01543b`)
- feat(chat): manage queued messages server-side and reconnect live turns faster (`3e3d813`)
- feat(web): add CSV table preview and cell editing in the file viewer (`903e7f5`)
- feat(web): add cell-level CSV comments with row/column anchors for the agent (`8c26f63`)
- feat(chat): show newly created files in Outputs chips (`855864d`)
- feat(web): run all missed schedules and show workspace missed counts (`ad7bbbb`)
- feat(web): nest all subagent activity inside collapsible reasoning trace; clean up oneshot routing and dev defaults (`1dc74a7`)
- feat(web): display both input and output live token counts in ChatPanel (`b666948`)
- feat(critique): restrict default critique panel to opus/fable, prioritize native Anthropic, and display effective models in PWA settings UI (`f83553f`)
- feat(mcp): make MCP the default control surface with graceful legacy fallback (`7cd8b87`)
- feat(web): two-line slash-command picker rows, drop source tag (`3b00902`)
- feat(mcp): surface per-tool usage in Settings (`a057246`)
- feat(pwa): order provider models by tier in model pickers (`518d5a7`)
- feat(settings): align home-tab cards and fix stale nav references (`9026ad5`)
- feat(critique): add OpenAI (Codex) fable to the default panel (`f53f058`)
- feat(gws-auth): request one full scope set with a --scopes override (`018caad`)

### Changed
- Merge pull request #153 from raffaelefarinaro/chore/sync-develop-v0.5.0 (`7dce211`)
- web: disable in-app toasts and unread markers for background agents (`d484a0f`)
- Update retry tests to match new _drive_stream async generator signature (`20763fd`)
- refactor(web): fold stop into the composer send button (`fdb4130`)
- web: guard WebSocket event handlers from orphaned connections to prevent duplicate stream appends (`9dc848a`)
- Move Google Workspace card to Workspaces tab and suppress allowed rate limit status events (`4785327`)
- Merge fix/chat-sync-stale-state: heal three chat live-sync bugs (`44ebf5e`)

### Fixed
- fix(reporting): reject leaked mock-object reprs in bug reports (`f4b73d7`)
- Fix duplicate assistant message rendering, support turn-based history merging, and persist streaming start times (`e966bae`)
- fix(chat): keep PWA live through capability fallback (`e19542c`)
- fix(web): show AskUserQuestion prompts from text/type payloads (`ecb5cf8`)
- fix(oneshot): drop tool schemas and MCP from routine calls (`9bc661d`)
- fix(web): hide Claude requesting status outside Activity (`9beacc0`)
- fix(web): show restart overlay during drain instead of chat errors (`53eb371`)
- fix(deploy): retry git pull on transient network errors (`83a9e48`)
- fix(web): keep Working Activity during mid-turn history sync (`0318c44`)
- fix: inject resolved codex binary dir into child process PATH (`cf34f56`)
- fix: suppress allowed rate limit status events in chat stream (`313a572`)
- fix(web): stop duplicating Anthropic tiers as a Claude (Ollama) section (`4e21d91`)
- fix(sync): heal three stale live-state bugs in chat streaming (`b598968`)
- fix(chat): preserve queued messages when a turn pauses on a question (`0663c49`)
- fix(pwa): anchor file-viewer comment bubbles to their cell reliably (`8bed282`)
- fix(memory): stop proposal flood and route facts by scope (`013e6d6`)

### Maintenance
- docs(pwa): document queue_state and queue management WS messages (`b2da446`)
- chore(memory): disable Claude Code auto-memory when working in Ciaobot (`f231a0e`)
- docs(pwa-api): document /api/mcp/usage route (#158) (`df7b297`)
- docs(critique): point /critique command at the adversarial-review panel (`22d0238`)
- docs(capabilities): catalog CSV table viewer, cell comments, and missed-schedule catch-up (`0c8b74f`)

## v0.5.0 - 2026-07-16

### Added
- feat(web): stack message action buttons vertically in bottom corners (`134bb05`)
- feat(reporting): anonymous bug reporting via Google Form (`efc8aea`)
- feat: allow editing text and markdown files directly in the sidebar (`1ec0746`)
- feat(web): XML-tagged reference blocks for quoted comment context (`ad02317`)
- feat(reporting): wire the Ciaobot Bug Reports Google Form (`a674356`)
- feat(gws): detect dead Google logins and add server-managed re-login (#145) (`5ccc0d9`)

### Changed
- Merge pull request #135 from raffaelefarinaro/chore/sync-develop-v0.4.29 (`552c51b`)
- Merge pull request #136 from raffaelefarinaro/docs/release-skill-and-capabilities (`1a4be33`)
- Merge pull request #138 from raffaelefarinaro/feat/vertical-message-actions (`76cdc18`)
- Merge pull request #139 from raffaelefarinaro/fix/137-oversized-sdk-message-buffer (`ef44b12`)
- Merge remote-tracking branch 'origin/develop' into feat/anonymous-bug-reporting (`357927b`)
- Merge pull request #140 from raffaelefarinaro/feat/anonymous-bug-reporting (`83fcbc7`)
- Merge pull request #141 from raffaelefarinaro/feat/sidebar-file-editing (`9721de2`)
- Merge pull request #142 from raffaelefarinaro/feat/xml-comment-context (`2efb126`)
- Merge pull request #144 from raffaelefarinaro/fix/title-tier-dropdown (`eea0465`)
- Merge remote-tracking branch 'origin/main' into develop (`a2f1459`)
- perf(menubar): poll tray status every 2s instead of 10s (`7b7da1c`)
- Merge pull request #149 from raffaelefarinaro/fix/143-oneshot-error-detail (`bb3a8ff`)
- Merge pull request #147 from raffaelefarinaro/feat/faster-tray-poll (`4576c5b`)
- Merge pull request #146 from raffaelefarinaro/fix/duplicate-optimistic-user-bubble (`8aa2323`)
- Merge remote-tracking branch 'origin/fix/askuserquestion-picker-stuck' into develop (`9b5da37`)
- Merge remote-tracking branch 'origin/fix/145-gws-token-health-relogin' into develop (`8fe22db`)

### Fixed
- fix(claude): survive oversized CLI JSON messages (#137) (`46da3a7`)
- fix(settings): show model tier on Chat titles row under Automatic (`b4dbdc3`)
- fix(web): stop duplicate user bubble from stranded optimistic send (`206c8fa`)
- fix(oneshot): propagate upstream error detail + bounded retry (#143) (`6c405ba`)
- fix(web): stop answered AskUserQuestion picker from sticking on screen (`fd83e16`)

### Maintenance
- docs(skills): add ciao-release skill and cover forks/consultations/retry in ciao-capabilities (`5cb1d87`)
- docs(skills): expand ciao-release checklist (open PRs/issues, fresh review + simplify) (`7c3a89e`)
- docs(skills): make ciao-release a project skill, not a stock skill (`04f67b7`)
- build: rebuild frontend after merging main (sidebar editing) into develop (`b5464c6`)
- chore(deps): safe patch bumps for 0.5.0 (scrapling 0.4.11, dompurify 3.4.12, vue 3.5.40) (`1614976`)

## v0.4.29 - 2026-07-16

### Added
- feat(web): implement compact chat activity design and grouped token usage formatting (`6e0974f`)
- feat: implement cross-provider sub-chats, conversation forks, and compact activity layout (`4272d37`)
- feat: show last run time, link to chat, and pulsing indicators on automations (`c36dc50`)
- feat: auto-retry connection errors and fix schedule/run detail issues (`f112f43`)

### Changed
- Merge pull request #133 from raffaelefarinaro/chore/sync-develop-v0.4.28 (`6499a40`)
- refactor: sync workspace switcher, fix subchat concurrency check, and update static build (`a901749`)
- refactor: simplify contextLabel helper in SchedulesView.vue (`43368d1`)
- refactor: simplify fork snapshot logic in chatFork.ts (`b914caa`)
- refactor: refine consultations attachment logic in ChatPanel.vue (`ad1c265`)
- Merge origin/develop into develop (`ccc9641`)

### Maintenance
- docs: design cross-provider sub-chats (`c5290ee`)
- docs: design conversation forks (`9eadf4d`)
- docs: plan forks and provider consultations (`f167037`)
- test: add test case for switchWorkspace with transition options (`72c1b79`)
- build: update static files index.html (`9114edd`)
- build: update static files index.html (`a93123b`)

## v0.4.28 - 2026-07-15

### Added
- feat(web): show clickable edited-file chips under each reasoning trace (`c966ef2`)
- feat(upgrade): self-restart when the installed package version changes (`be9037c`)

### Changed
- Merge pull request #131 from raffaelefarinaro/chore/sync-develop-v0.4.27 (`166e0c1`)

### Fixed
- fix(vault-lint): cut false positives (code spans, escaped, templates, dupes, .venv) (`d95cf2a`)
- fix(titles): make apfel opt-in, default Automatic to provider haiku (`e1a239d`)

### Maintenance
- chore: sync develop with main after v0.4.27 (`9201872`)
- docs(system-prompt): tell the agent to finish approved steps, not announce and stop (`6f71f1e`)

## v0.4.27 - 2026-07-15

### Added
- feat(web): pulse the active-work dot on a running loop (`a7c1eff`)

### Changed
- Merge pull request #128 from raffaelefarinaro/chore/sync-develop-v0.4.26 (`ead9055`)

### Fixed
- fix(pwa): service worker falls back to the app shell on navigation (`5c83cb3`)
- fix(web): remount the chat view when switching chats (`ecfcee7`)
- fix(vault-lint): cut false positives — code spans, escaped brackets, templates, same-stem duplicates, .venv (#129) (`68d8be5`)

## v0.4.26 - 2026-07-15

### Added
- feat(automations): user-facing routine descriptions + rework stock routine set (`8b15936`)

### Changed
- Merge pull request #125 from raffaelefarinaro/chore/sync-develop-v0.4.25 (`e021925`)

### Fixed
- fix(setup): refuse a workspace in a macOS TCC-protected folder (`669eeda`)
- fix(automations,chat,menubar): 0.4.26 review-pass batch (`74cdbc5`)

### Maintenance
- chore: sync develop with main after v0.4.25 (`158da88`)

## v0.4.25 - 2026-07-15

### Added
- feat(web): add 'Continue this chat' to the transcript file preview (`f19337d`)
- feat(automations): user-facing routine descriptions; new generic Workspace hygiene routine; macOS notifications reframed to lead with the menu bar; onboarding checklist close affordance; drop the operator-only self-improvement review from the shipped set (`518cf4f`)

### Changed
- Merge pull request #123 from raffaelefarinaro/chore/sync-develop-v0.4.24 (`328cbba`)
- web: align and vertically center PWA buttons (`557a1f5`)
- ui: move setup screen checkboxes under advanced and position advanced at the bottom (`f3c283f`)
- Route automations through workspace defaults (`613b8a7`)
- web: suppress duplicate background agent finish toasts when nudge synthesis is active (`7712ff5`)
- Merge branch 'fix/bootstrap-schedule-gate-and-skills-timeout' into develop (`d33a04b`)
- Merge branch 'fix/bootstrap-schedule-gate-and-skills-timeout' into develop (half-archived self-heal) (`f441a8d`)
- style: align height of add-project-btn with archive-btn in sidebar (`6ede4e2`)

### Fixed
- fix: preserve and restore locked package skills (`5c4b1b2`)
- fix: hold schedulers until setup completes (bootstrap mode) (`ba06de3`)
- fix(chats): self-heal chats stuck in a half-archived state (`346e3bd`)
- fix(menubar): never crash the tray on a missing icon asset (`1c41321`)
- fix(setup): refuse a workspace in a macOS TCC-protected folder (`817efe7`)

## v0.4.24 - 2026-07-14

### Added
- feat(voice): default TTS to a male voice to match the avatar (`a662e33`)

### Changed
- Merge pull request #107 from raffaelefarinaro/chore/sync-develop-v0.4.22 (`f28bfca`)
- Merge pull request #108 from raffaelefarinaro/fix/tray-single-window (`ebcf751`)
- Merge pull request #109 from raffaelefarinaro/feat/male-tts-voice (`92454da`)
- Merge pull request #110 from raffaelefarinaro/fix/tts-env-doc-comment (`8bf9f75`)
- release: prepare v0.4.23 (`bf9ef5a`)
- Merge pull request #111 from raffaelefarinaro/release/v0.4.23 (`d1bd16c`)
- Merge pull request #112 from raffaelefarinaro/chore/sync-develop-v0.4.23 (`e0a7036`)
- Merge pull request #113 from raffaelefarinaro/fix/frontmatter-clickable-url (`e01d037`)
- Merge pull request #114 from raffaelefarinaro/fix/chat-ws-auto-reconnect (`860b539`)
- Merge pull request #116 from raffaelefarinaro/fix/ws-origin-proxy-aware (`fc83dbc`)
- Merge pull request #117 from raffaelefarinaro/fix/open-pwa-or-plain-browser (`616ef97`)
- Merge pull request #118 from raffaelefarinaro/fix/related-wikilink-pills (`a210784`)
- Distinguish PWA and server launcher (`40747b8`)
- Merge pull request #120 from raffaelefarinaro/fix/chat-scroll-pin-margin (`f418194`)
- Merge pull request #119 from raffaelefarinaro/codex/distinguish-ciaobot-pwa-server (`4ff61c5`)
- Merge pull request #121 from raffaelefarinaro/codex/fix-chat-registry-recovery (`4028649`)

### Fixed
- fix(menubar): focus the installed PWA instead of spawning a new window (`229b49c`)
- fix(config): don't trip env-var doc check with a CIAO_TTS_* glob in a comment (`ca452d0`)
- fix(web): make bare-URL frontmatter values clickable in file viewers (`a3edafb`)
- fix(web): auto-reconnect the active chat's WebSocket on an unexpected drop (`f61d1f4`)
- fix(auth): proxy-aware WebSocket origin check (#115) (`9dc5a95`)
- fix(menubar): open the installed PWA or a plain browser tab, drop app-mode (`6ee2727`)
- fix(web): make RELATED/links frontmatter wikilink pills clickable (`7f87594`)
- fix(web): pin short chats to the bottom (kill the empty-gap scroll bug) (`e128616`)
- fix: prevent project chat registry loss (`aa50b73`)

## v0.4.23 - 2026-07-14

### Added
- feat(voice): default TTS to a male voice to match the avatar (`a662e33`)

### Changed
- Merge pull request #107 from raffaelefarinaro/chore/sync-develop-v0.4.22 (`f28bfca`)
- Merge pull request #108 from raffaelefarinaro/fix/tray-single-window (`ebcf751`)
- Merge pull request #109 from raffaelefarinaro/feat/male-tts-voice (`92454da`)
- Merge pull request #110 from raffaelefarinaro/fix/tts-env-doc-comment (`8bf9f75`)

### Fixed
- fix(menubar): focus the installed PWA instead of spawning a new window (`229b49c`)
- fix(config): don't trip env-var doc check with a CIAO_TTS_* glob in a comment (`ca452d0`)

## v0.4.22 - 2026-07-14

### Added
- feat(settings): add an Install button for apfel (`c5e1408`)

### Changed
- Merge pull request #104 from raffaelefarinaro/chore/sync-develop-v0.4.21 (`21d24fa`)
- perf(ollama): disable attribution header on local-daemon routes (#98) (`afd92fb`)
- Merge pull request #105 from raffaelefarinaro/feat/notify-archive-apfel-perf (`d195bff`)

### Fixed
- fix(notify): suppress the push when a chat auto-archives on completion (`1e1ccb7`)

## v0.4.21 - 2026-07-14

### Changed
- Merge pull request #97 from raffaelefarinaro/chore/sync-develop-v0.4.20 (`dda4a3c`)
- Animate the sidebar brand refresh with pixel scrambling instead of showing sync text. (`5037ddc`)
- Shrink message copy/read controls so chat bubbles use more width. (`ef0bbe0`)
- Merge branch 'develop' of https://github.com/raffaelefarinaro/ciaobot into develop (`134da85`)
- Clarify loop controls so Stop and Run now are not shown together. (`80e76fc`)
- Merge pull request #99 from raffaelefarinaro/fix-tray-open-app-mode (`d12d025`)
- Shorten Start at Login tray label (`5a50994`)
- Merge pull request #100 from raffaelefarinaro/fix-tray-open-app-mode (`d79879c`)
- Merge pull request #102 from raffaelefarinaro/codex/fix-chat-registry-stale-writes (`e73eea5`)

### Fixed
- fix(macos): "Open Ciaobot" from the tray now actually opens the app window (`65b89b9`)
- fix(web): restore chat scrolling with an inner messages wrapper. (`82e037b`)
- fix(notify): reliable local banners + Ciaobot icon, not Python (`03817ff`)
- fix(chats): stop new_session from resurrecting archived chats (`0be5194`)
- fix chat registry stale writes (`77101eb`)

## v0.4.20 - 2026-07-14

### Added
- feat(setup): auto-refresh Ciaobot.app on version upgrade (`9da52bd`)
- Add read-aloud action to user messages. (`fb692f8`)
- feat(macos): open the UI in the browser + web-push notifications (drop pywebview) (`f53dbc9`)

### Changed
- Use lowercase titles across the PWA and browser tab. (`7fd5c34`)
- Merge pull request #90 from raffaelefarinaro/chore/sync-develop-v0.4.19 (`fe34016`)
- Merge pull request #89 from raffaelefarinaro/guard-ciao-setup-workspace (`f91b9a5`)
- Merge remote-tracking branch 'origin/develop' into codex/integrate-pr-91 (`3b643a2`)
- Merge pull request #91 from raffaelefarinaro/fix-menubar-helper-venv (`d4524a0`)
- Merge remote-tracking branch 'origin/develop' into codex/integrate-pr-92 (`922f2e5`)
- Merge pull request #92 from raffaelefarinaro/polish-mac-icon-and-name (`a0c1979`)
- Merge remote-tracking branch 'origin/develop' into codex/integrate-pr-93 (`2d30667`)
- Merge pull request #93 from raffaelefarinaro/fix/chat-bubble-left-padding (`ba51cce`)
- Merge remote-tracking branch 'origin/develop' into codex/fix-pr-88 (`b4efbd9`)
- Merge pull request #88 from raffaelefarinaro/style/lowercase-app-titles (`293152d`)
- Center the chat composer and fix short-chat scroll in split view. (`59ffa2e`)
- Resolve Obsidian wikilinks in the vault file viewer. (`747d1af`)
- Merge remote-tracking branch 'origin/develop' into goal-pwa-web-notifications (`8f6f495`)
- Merge pull request #95 from raffaelefarinaro/goal-pwa-web-notifications (`998331a`)
- Use defuddle for YouTube transcripts in web-research. (`2de1f1f`)

### Fixed
- fix(setup): guard ciao setup against hijacking the workspace (`490b320`)
- fix(macos): menu-bar helper must resolve the venv python (tray wouldn't open) (`aa158be`)
- fix(macos): margined app icon + present the window as "Ciaobot" (`3fc2b43`)
- fix(web): add left padding to chat message bubbles (`7ff005c`)
- fix(web): rebalance chat bubble horizontal padding (`5eff8a6`)
- fix(web): align header icon hover highlights with sidebar (`40d26b4`)
- fix(web): align FileViewerModal toolbar icons with app SVG set (`1d4ac16`)
- fix: address review of #95 (macOS push enablement, device-local gate, PWA deletion, delivery-aware fallback) (`22b7a5a`)

### Maintenance
- docs: document /api/vault-markdown-paths in PWA_API.md (`4ad4006`)

## v0.4.19 - 2026-07-14

### Changed
- Merge pull request #85 from raffaelefarinaro/chore/sync-develop-v0.4.18 (`4a937db`)
- harden: guarantee the app opens + stop releases from stale local develop (`896d513`)
- Merge pull request #86 from raffaelefarinaro/harden-window-launch-and-release (`3392435`)
- release: prepare v0.4.19 (`28b0b44`)

## v0.4.18 - 2026-07-14

### Changed
- Merge pull request #82 from raffaelefarinaro/chore/sync-develop-v0.4.17 (`3153b2c`)
- Merge pull request #83 from raffaelefarinaro/fix-window-venv-launch (`d6b7761`)

### Fixed
- fix(macos): open the window via the venv python, not the app-bundle symlink (`8358a5d`)

## v0.4.17 - 2026-07-14

### Changed
- Merge pull request #78 from raffaelefarinaro/chore/sync-develop-v0.4.16 (`edaeb8a`)
- Merge pull request #80 from raffaelefarinaro/fix-macos-window-identity-and-upgrade (`b6b4e49`)

### Fixed
- fix(macos): native window Dock identity + self-heal server after brew upgrade (`4c7c7c1`)
- fix(macos): persist WebKit localStorage so the welcome tour shows once (`c56d142`)

### Maintenance
- ci: fix release automation so publish and develop-sync actually run (`de45709`)

## v0.4.16 - 2026-07-13

### Changed
- Surface chats blocked on AskUserQuestion in the sidebar, bell, and tray. (`1bfc286`)
- Adopt develop/main release workflow with automated publishing. (`a8284ea`)
- Auto tier-fallback on capability errors (Claude, Ollama, OpenRouter) (`7c937a3`)
- Merge onboarding into one Settings card and hide it when complete. (`611a130`)
- Embed PWA in native WebKit window and unify macOS tray notifications. (`11a0be9`)
- Merge pull request #73 from raffaelefarinaro/worktree-fix-ci-menubar-env (`b08ae6c`)
- Merge branch 'develop' of https://github.com/raffaelefarinaro/ciaobot into develop (`d918a68`)
- Merge remote-tracking branch 'origin/develop' into worktree-fix-dup-window (`b9cb9a8`)
- Merge pull request #75 from raffaelefarinaro/worktree-fix-dup-window (`a0e6063`)

### Fixed
- Fix getting-started flash on PWA cold boot. (`ebe494f`)
- fix(web): unify header icon button overlays (brain, archive, bell) (`1dda251`)
- fix(web): keep chat pinned to bottom after send and streaming (`a2fc8e5`)
- fix(web): highlight only the exact active model, not same-tier models from other providers (`6d5afd8`)
- fix(menubar): make the native window single-instance; drop dead PWA lookup (`21f8b59`)
- fix(macos): give the app icon the orange PWA background (`4bd5448`)
- fix: surface mid-turn interruptions and stop menu-bar update crashes (`df1289f`)
- fix(web): stop reply-shaped chat titles from contentless prompts (`fbd300b`)

### Maintenance
- docs: document CIAO_MENUBAR_EXECUTABLE plist placeholder (`f91370e`)

## v0.4.15 - 2026-07-13

### Changed
- Self-heal local voice extras wiped by app upgrades (`c453608`)
- Remove prompt expand/collapse on automation detail pages (`187a31b`)
- Replace README screenshots with a grouped feature list (`765ac1f`)
- Merge Ciaobot variables into an existing workspace .env (`af3cfd4`)
- Keep menu bar animations running while the tray menu is open (`d0afe28`)
- Triage runtime errors into a fix-it chat at startup; cap service logs (`e0863d4`)
- Capitalize the sidebar wordmark to Ciaobot (`e71ac2a`)
- Reject reply-shaped title outputs and harden the title prompt (`5697a40`)
- Harden background plumbing: oneshot models, backup retries, sync logs (`6173759`)
- Report the real title engine, warn on missing apfel, allow Codex titles (`163a97b`)
- Back off events WebSocket reconnects that never complete a handshake (`3008cf6`)

### Maintenance
- Test fast-mode suffix stripping in run_oneshot (`4f1d80a`)

## v0.4.14 - 2026-07-13

### Added
- Add Scrapling as an optional web-scraping fallback for web-research (`d6e72f6`)
- Add in-chat loops next to schedules; Schedules page becomes Automations (`6ddd069`)
- Add per-tier Codex model pins with automatic fallback (`7423f58`)
- Add interactive onboarding: tour deep links and getting-started checklist (`49a0261`)

### Changed
- Instruct agents to maintain project canonical docs during chats and nightly curation. (`a81571d`)
- Refresh stock skills: curate gws helpers and fix stale Ciao skill content. (`7c7f368`)
- Simplify stock subagents and refresh them on sync-skills. (`32af9ad`)
- Simplify stock slash commands and seed them into canonical commands/. (`355203d`)
- Simplify shipped system schedules and align them with prompt conventions. (`6641fa6`)
- Surface bounded memory and proposals in Settings → Context. (`a61ca42`)
- Reflect PWA notifications in menu bar (`3a80435`)
- Snapshot in-progress Codex CLI provider work (`3e2a7a6`)
- Map OpenAI models onto the haiku/sonnet/opus families (`84fb9d9`)
- Document stock subagents, commands, and routines in README; slim it down (`b562459`)
- Rework welcome mascot greeting: hover previews, click pins (`2b40896`)
- Stagger system schedule times, drop emoji sentinels, mark disabled schedules (`f334807`)
- Scroll chat to bottom when sending a message (`908bb92`)
- Ignore workspace runtime dirs seeded into the repo by sync-skills (`ac1e0d7`)
- Validate codex thinking levels against the model catalog on PATCH (`7da3572`)
- Document loops in skill triggers, capability catalog, and README (`d93a66a`)
- Rename ciao-schedules skill to ciao-automations (`91fe4f9`)
- Show loop banner in loop-driven chats; split sidebar automation groups (`e262cd5`)
- Run missed schedules once on startup (`6cd4c2a`)
- Simplify automation sidebar group labels (`dee1ac3`)
- Improve PWA and tray UX (`04d08fd`)
- Document Ciaobot design system (`5c266e2`)
- Align sidebar activity indicators (`699294c`)
- Simplify chat message placeholder (`a77379f`)
- Increase assistant message line height (`4ed9667`)
- Complete Fable model support and responsive UI fixes (`49f52ea`)
- Drain active chats before restart (`1433b17`)
- Clarify GitHub issue reporting workflow (`3d3d340`)
- Run dev backend through restart supervisor (`5c731b4`)
- Harden dependency review validation (`b81c65c`)
- Update runtime dependency pins (`427549c`)
- Improve provider-aware context settings (`77180dd`)
- Link workspace AGENTS.md to CLAUDE.md and check it in health (`c67a833`)
- Nudge agents to seed bounded memory when empty (`1583a98`)
- Target bounded memory explicitly in the curation schedule (`4f06ade`)
- Auto-promote user corrections into bounded memory at archive time (`53b5978`)
- Update project canonical docs from insights at archive time (`9f012e1`)
- Explain provider-CLI design rationale in README (#69) (`9a80f73`)
- Show one source link for the linked CLAUDE.md/AGENTS.md guides (`1ef7998`)
- Remove the OpenAI model catalog from routing settings (`9cd1abe`)

### Fixed
- fix(tray): open the selected chat when the PWA is already running (`b35dc06`)
- fix(web): widen chat bubbles so messages use more horizontal space. (`2654834`)
- Fix .env.example export drop, dead doc-updater ref, and hardcoded session secret (`4286f7c`)
- fix(web): unbreak Vite dev proxy writes and WebSockets with auth off (`4273c1a`)
- Fix external vault file uploads (`86a9b6c`)
- Fix model picker metadata and polish PWA controls (`2d0e301`)
- Fix Codex commentary rendering (`9cfa186`)
- Fix workspace-scoped context display (`7cbf2b4`)
- Fix auto-title fallback tests to mock the provider one-shot seam (`81fb398`)

### Maintenance
- docs: restructure README for clearer reader narrative. (`8ce1785`)
- Test shared instruction imports across providers (`a62d4b4`)
- build(web): refresh bundled PWA assets (`be22f5f`)

## v0.4.13 - 2026-07-09

### Added
- feat(tray): spin the icon while a self-update is in progress (`1443731`)
- feat(tray): animate a pixel pulsing dot beside working chats (`0512094`)
- feat(tray): move rarely-touched items into an Advanced submenu (`c44d2ee`)
- feat(web): improve completed-projects modal and fix archive button sizing (`a67b4b8`)
- feat(web): linkify chat file paths and open files in the OS default app (`045b234`)

### Fixed
- fix(web): make the Fix/Close buttons on error toasts actually respond (`fd15515`)
- fix(web): top-align the voice-engine install banner with its text (`812d89a`)
- fix(routes_api): tolerate more than "completed" in a subagent's self-reported sign-off (`892a1a1`)
- fix(web): anchor the standalone subagent panel to its own completion notice (`f34bb26`)
- fix(project_chats): don't pass the "apfel" routing sentinel as a literal model id (`37c9cfa`)

### Maintenance
- build(web): refresh bundled PWA assets (`64f6f64`)

## v0.4.12 - 2026-07-09

### Added
- feat(tray): add a Start Ciao at Login toggle (`1b19698`)
- feat(system-prompt): teach the agent to check runtime logs before filing issues (`938031f`)
- feat(web): clarify first-launch terminal instructions in the setup wizard (`0ae3951`)
- feat(web): make the empty-state mascot greet you in a random language (`85c8e3c`)
- feat(web): render background subagents in a standalone panel (`4a2b8bc`)
- feat(web): add a Retry button for mid-turn API errors (`efcc6bd`)
- feat(schedules): track the attention classifier as a job run (`b1e75dd`)
- feat(tray): show the Ciaobot face on the update-complete notification (`da4c6c4`)

### Changed
- refactor(web): render frontmatter prose and lists inline instead of a collapsible "more" section (`28df9f6`)
- refactor(web): add a shared .touch-hit utility for compact icon buttons (`dde711a`)

### Fixed
- fix(package-version): refresh the Homebrew tap before upgrading (`dc15f11`)
- fix(main): stop repeat-logging identical branch-backup failures (`e37fb4c`)
- fix(routes_api): return 409 instead of raising when a schedule's instance is paused (`f8251b1`)
- fix(web): load subagents even when a chat's final message is already a resolved turn (`0932dc6`)
- fix(web): shrink split-pane minimums so pinned-file view fits narrower windows (`4a1d10c`)

### Maintenance
- docs(readme): rewrite around install-first workflow and workspace-first model (`f6d2b0d`)
- build(web): refresh bundled PWA assets for release/v0.4.12 (`7099cda`)

## v0.4.11 - 2026-07-08

### Added
- feat(tray): open links in an installed PWA when available (`3ce183a`)

### Fixed
- fix(menubar): treat a no-op Homebrew/pip upgrade as a failed update (#58)

### Maintenance
- docs(readme): explain the etymology behind the "Ciaobot" name (`86f016b`)
- build(web): refresh bundled PWA assets for release/v0.4.11 (`9cd2b37`)

## v0.4.10 - 2026-07-08

### Added
- feat(settings): one-click Fix for workspace-health issues (`12a27af`)
- feat(wizard): drop the scratch/existing choice — autodetect the folder (`8fff3fd`)
- feat(wizard): name the first workspace instead of auto personal+work (`4fcb2b3`)

### Changed
- Merge pull request #48 from raffaelefarinaro/fix/brew-install-command (`61d0357`)
- Simplify the macOS menu bar by removing dead notification controls. (`b522174`)

### Fixed
- fix(setup): route fresh installs to the first-run wizard again (`7d3d7cf`)
- fix(menubar): self-heal when Homebrew swaps the install out from under a running process (#52)
- fix(push): drop dead placeholder default in PushManager (#51)

### Maintenance
- docs: use the full brew install path raffaelefarinaro/ciaobot/ciaobot (`adc6c76`)
- chore: gitignore .claude/ session tooling

## v0.4.9 - 2026-07-08

### Fixed
- fix(setup): pin LaunchAgents to the opt interpreter, not the Cellar keg (`16b97e6`)

## v0.4.8 - 2026-07-08

### Added
- feat(setup): auto-open wizard, launchd handoff, single-folder vault adoption (`82e56c0`)
- feat(wizard): single folder — drop the separate vault/notes path input (`ad16878`)
- feat(chat): highlight selection while drafting a comment (`1e3b52a`)
- feat(viewer): remove workspace sandbox from file viewer/editor (`c5aed6c`)
- feat(menubar): animated spinner icon while the assistant is working (`c3a89f7`)
- feat(models): route title and insights calls per workspace bucket (`d58f8ec`)
- feat(web): auth off by default, active-chats endpoint, restart overlay (`4a9a6bb`)

### Changed
- homebrew,docs: slim caveats, real 0.4.7 sha, README install cleanup (`4ef2d27`)
- polish(subagents): harden synthesis nudge, reconcile drain docstrings (`cbb58c2`)

### Fixed
- fix(subagents): synthesize parent report when background agents finish (`ba6b923`)
- fix(tour): keep cards on-screen, fix spotlight, and refresh step content (`173190a`)
- fix(chat): equalize composer button sizes on narrow layouts (`c7a02b9`)
- fix(comments): keep selection Comment pill anchored while scrolling (`864034a`)

### Maintenance
- docs(prompt): drop the per-device branch steering bullet (`40e8131`)

## v0.4.7 - 2026-07-08

### Fixed
- fix(homebrew): install the wheel with its full dependency tree so `brew install` pulls claude-agent-sdk, starlette, uvicorn, and the rest of the pinned deps from PyPI
- fix(homebrew): drop the broken `require "language/python/virtualenv"` and symlink console scripts into the Homebrew prefix `bin`
- fix(deps): declare `python-dotenv` in package dependencies (used by `ciao setup` and config loading)
- fix(setup): register `Ciaobot.app` with LaunchServices before loading LaunchAgents so macOS shows "Ciaobot" instead of "python" in background-activity prompts
- fix(homebrew): install dependency wheels in `post_install`, after Homebrew's install-linkage step, so prebuilt dylibs (e.g. jiter) no longer abort the install with "Failed to fix install linkage" (`c2d8fac`)
- fix(setup): hand the wizard-chosen workspace and port to the relaunched server, and re-exec instead of `os._exit` when restart cleanup wedges, so a foreground `ciao run` comes back configured after the setup wizard instead of dying or re-entering bootstrap (`96b5154`)

### Changed
- homebrew: replace the sandboxed (never-working) post-install auto-setup with a visible banner and caveats pointing at `ciao run` + the browser setup wizard (`d7c4a86`, `c2d8fac`)
- docs: shorten the Homebrew install command to `raffaelefarinaro/ciaobot` and show `ciao run` as the step after `brew install` (`b43e9e1`, `f3d2f5d`)

## v0.4.6 - 2026-07-08

### Added
- feat(skills): add GWS workflow, persona, and recipe skill library (`1eef488`)
- feat(deps): surface available dependency updates from PyPI and npm (`c4e6062`)
- feat(release): update the Homebrew tap formula on publish (`1d1b7b9`)
- feat(chat): live token count and elapsed time in the Working trace (`4e09d5b`)
- feat(web): first-run product tour overlay (`f257f41`)
- feat(voice): read messages aloud with cloud (OpenAI) or local (Kokoro) TTS (`44e26b7`)
- feat(settings): add open-source card linking to the GitHub repo (`6b12104`)
- feat(web): product tour missing-state hints and toast UX polish (`245ad2d`)

### Changed
- Anchor the SubagentPanel before the completion notice, not after the report. (`18bb2ef`)
- Merge pull request #42 from raffaelefarinaro/subagent-panel-placement (`fe99de0`)
- Emit localhost chat links so live updates work. (`563f3e1`)
- Nest the live SubagentPanel inside the Working trace while streaming. (`4cfce88`)
- Nest the live SubagentPanel inside the Working trace while streaming. (`9e4c3b6`)
- Merge pull request #43 from raffaelefarinaro/subagent-live-nesting (`de8d699`)
- Merge remote-tracking branch 'origin/main' into subagent-panel-live-nesting (`fd8bb91`)
- release: regenerate gws-* stock skills from the gws CLI (`1fa2fef`)
- polish(settings): tidy routine-context layout, drop redundant hint (`455ac28`)
- polish(settings): explain how to change the main workspace path (`18359e4`)
- refactor(prompt): move Ciaobot system instructions into system_prompt.md (`828ea3d`)
- polish(settings): label local title engine, fix select chevron spacing (`6b200b3`)

### Fixed
- fix(dag,skillevo): record non-OK node status + write stubs for under-cap no-proposal skills (`bc01710`)
- fix(schedules): wait for background subagents before auto-archive + robust classifier routing (`ec86289`)
- fix(settings): keep instruction expand chevron off the left edge (`c394a42`)

### Maintenance
- docs(readme): position Ciaobot for knowledge work and credit upstream tools (`d02bff7`)
- chore(models): default OpenRouter tiers to anthropic -latest aliases (`2bb4b38`)
- chore(models): move remaining OpenRouter defaults to -latest aliases (`c01b3cd`)
- docs(readme): illustrate chat annotations and pinned files with screenshots (`863990b`)
- test(models): align model-bucket expectation with -latest alias defaults (`72094d7`)
- chore(web): refresh bundled index.html from the latest PWA build (`e5eb2cf`)
- docs(readme): condense the install/setup-wizard walkthrough (`3b42be5`)

## v0.4.5 - 2026-07-08

### Added
- feat: menubar update/notifications and shared pane title styling (`4dd52bc`)
- feat: menubar unread dots on chats and icon badge count (`1e06395`)

### Changed
- Remove dispatch_schedules gate and improve schedule run-now UX. (`15f18e5`)
- Show workspace tags on menubar open-chat entries. (`f0b3c9e`)
- Ship gws skills as stock and document Google Workspace setup in the PWA. (`c3832e9`)
- Make background subagent work visible in the PWA. (`0017f94`)
- Merge pull request #40 from raffaelefarinaro/remove-dispatch-schedules-flag (`29e0a61`)

### Fixed
- Fix schedule running state and finish dispatch_schedules cleanup. (`d3f790b`)

## v0.4.4 - 2026-07-07

### Added
- feat: add `ciao setup-url` and print login URL + PATH hint after setup (`500ab24`)
- feat: menu bar Notifications submenu lists unread chats, matching the PWA bell (`de20c4b`)
- feat: tidy routine model settings for tier-less providers (`b87c602`)

### Changed
- refactor: drop Telegram-specific labels from archived transcripts (`a7bbe06`)

## v0.4.3 - 2026-07-07

### Added
- feat: detect gws via login-shell PATH; add Install gws button (#36) (`d4ed632`)
- feat: collapse live thinking trace by default in chat (`ebefeb1`)

### Changed
- Merge branch 'main' of https://github.com/raffaelefarinaro/ciaobot (`6dea3c9`)

### Fixed
- fix: setup_workspace honors existing .env vault root on re-run (#29) (`c08bba9`)
- fix: evaluate provider-alias tier placeholder instead of showing raw template (#30) (`0005864`)
- fix: move menu bar template icons out of the PWA build output dir (#31) (`62f024c`)
- fix: default skills auto-update off and theme to system (#32) (`6ffca13`)
- fix: reliable chat updates during subagent/background work (#34) (`7e7b16a`)
- fix: return 409 instead of 500 when running a schedule while paused (#35) (`dd6f357`)
- fix: update check no longer fails on GitHub rate limits (use public redirect) (#33) (`666239e`)
- fix: tie server lifecycle to menu bar and stop baking one-time token into app launcher (#37) (`cd8acd4`)

### Maintenance
- chore(deps): bump claude-agent-sdk to 0.2.111 (`e0eb1e1`)

## v0.4.2 - 2026-07-07

### Fixed
- fix: boot screen shows real version; drop startup PWA rebuild phase (#27) (`e7d68f3`)

## v0.4.1 - 2026-07-07

### Added
- feat: LaunchAgents identify as Ciaobot; app launcher starts the server (#25) (`ba2ccbb`)

## v0.4.0 - 2026-07-07

### Added
- feat: workspace-first one-folder setup; localhost DX; self-relaunching run (#23) (`4bfe201`)

## v0.3.0 - 2026-07-07

### Added
- feat: wizard polish, macOS menubar by default, PyPI 'ciaobot' distribution (#20) (`183b8db`)

## v0.2.3 - 2026-07-07

### Added
- feat: folder picker + one-folder setup wizard (#18) (`8e8de47`)

### Maintenance
- docs: bump README install URL to v0.2.2 (`81100ed`)

## v0.2.2 - 2026-07-07

### Added
- feat: git-init picked workspace folders; self-update from GitHub releases (#16) (`8c21905`)

### Fixed
- fix: never create/switch workspace branches; smooth fresh-install start (#14) (`ad6451a`)

### Maintenance
- chore: set Homebrew formula sha256 for v0.2.1 tarball; bump README install URL (`6c98ad6`)
- chore: remove Homebrew distribution support (pip-only for now) (#13) (`5800358`)

## v0.2.1 - 2026-07-07

### Added
- feat: macOS menu bar companion showing Ciaobot server status (`7f7973b`)
- feat: menu bar notifications, open chats, reachable addresses; app bundle icon (`f7753a3`)
- feat: install Ciaobot.app to /Applications; open chats inline in menu bar (`ce5fbf1`)
- feat: mute-banners toggle in menu bar; drop Open Chats header (`0ca7323`)
- feat: backfill WebSearch on OpenRouter-routed chats via web plugin (#8) (`f20dabe`)
- feat: monochrome template icon for the macOS menu bar (#9) (`f1ed5ea`)
- feat: ciao-capabilities stock skill + onboarding capabilities tour (#10) (`ec62913`)

### Fixed
- fix: install Homebrew formula from the release sdist, not the source tarball (`c4ff29e`)

### Maintenance
- chore: set Homebrew formula sha256 for v0.2.0 tarball (`b50e045`)
- docs: add release install instructions to README; note PWA build for source installs (`8b90d0b`)

## v0.2.0 - 2026-07-06

First public release of Ciaobot: a local-first web app that turns Claude Code into a personal assistant and second brain, with chats, projects, files, schedules, and memory in one interface.

### Added
- Claude Code-backed chats in a PWA with workspace and project navigation, file preview/edit/restore, and per-project context injection.
- Multiple providers: Claude Code (subscription or Anthropic API key), Ollama (local daemon or Ollama Cloud), and OpenRouter — with explicit per-chat model routing, a oneshot provider, and a model selector in the UI.
- Markdown vault memory: chats archive into a plain-markdown vault, session insights are extracted, and memory proposals are drafted for review — never promoted automatically.
- Scheduled routines for projects and workspaces, with delivery modes, a weekly-review template, and `{{ERROR_LOG}}` / `{{ISSUE_REPORT}}` prompt placeholders.
- Stock skills shipped with the package: ciao-schedules, create-chat, vault-read, web-research, workspace-authoring.
- Voice transcription (including local on-device MLX Whisper on Apple Silicon), push notifications, and in-app package updates.
- Setup automation: idempotent `ciao setup` (initial `.env`, workspace docs, vault seed; macOS LaunchAgent and a `Ciaobot.app` shortcut), plus a Homebrew formula.
- Debug report generation and an issues route for agent-driven troubleshooting.
- Release and safety tooling: `ciao-public-preflight` (private-data scan for public exports), `ciao-package-smoke`, and `ciao-prepare-release` (version bump, changelog, checks, draft PR).
