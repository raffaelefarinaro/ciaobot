# Ciaobot

<p align="center">
  <img src="site/assets/img/hero.png" alt="Ciaobot" width="100%">
</p>

Ciaobot is your **second brain and personal assistant**: a persistent personal workspace for the agents you already use, [Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), [Antigravity CLI](https://antigravity.google/product/antigravity-cli/) and [OpenCode](https://opencode.ai).

**Your agents do the work. Ciaobot remembers.** The agents handle models and tools; Ciaobot adds projects, durable memory, files, and recurring tasks so each conversation can build on what came before.

**Change your AI, not your second brain.** Use Claude, Codex, Gemini through Antigravity or a cloud or local model through OpenCode. Your notes, project context, and remembered preferences stay in a folder you own. Durable Markdown knowledge remains useful outside Ciaobot; provider sessions, tools, and permissions are not interchangeable.

## Install

**macOS 14+ on Apple Silicon (M1 or newer):** download the [Ciaobot app](https://github.com/raffaelefarinaro/ciaobot/releases/latest) (DMG). The app includes the engine: open it and follow its first-use steps, and on a machine updating from an older install Home shows where to get it. Your workspace defaults to `~/Ciaobot`. Guided setup lets you choose the assistant and its model.

**Linux (Ubuntu 24.04 or similar):** run this as the account that will own Ciaobot. It installs the engine in your account with uv and asks once for `sudo` to install and start the systemd service, then prints the one-time login link for opening Ciaobot in a browser.

```bash
curl -fsSL https://github.com/raffaelefarinaro/ciaobot/releases/latest/download/install.sh | sh
```

On the Mac, use **Browse…** next to **Vault folder** to choose your notes folder or an empty folder. Setup leaves your notes in place. Ciaobot manages credentials, settings and runtime data separately in `~/Ciaobot`. Choose a vault outside that directory.

On Linux, to use another folder, such as a notes folder you already have, pass `--workspace`:

```bash
curl -fsSL https://github.com/raffaelefarinaro/ciaobot/releases/latest/download/install.sh | sh -s -- --workspace ~/MyNotes
```

Your notes stay yours, in plain Markdown, usable with any other tool. Keep the notes and workspace folders out of iCloud Drive, Dropbox, Google Drive and OneDrive: sync conflicts damage files and Git history. Use Ciaobot's [private Git backup](https://www.raffaelefarinaro.com/ciaobot/memory.html#backup) instead.

The first time you open Ciaobot, Home shows your workspace folder and lets you reveal the password on the computer running it (the password is also `PWA_AUTH_TOKEN` in the folder's `.env`). Choose the active workspace's default AI tool in **Settings → Chats & models**. Add or restore workspaces in **Settings → Manage workspaces** and change the password in **Settings → Devices & access → Password**.

Ciaobot drives the [agent CLI](INTEGRATIONS.md#agent-clis) installed on the computer running Ciaobot. Your login and model choices come from that CLI. For Gemini, [install Antigravity CLI and sign in](INTEGRATIONS.md#antigravity-cli). MCP servers, plugins and skills you set up in Claude Code or OpenCode are picked up by their Ciaobot chats, with project-level ones read from the workspace folder; Ciaobot can still hide some of Claude Code's built-in tools per workspace. Codex chats use your installed, signed-in `codex` CLI.

**iPhone and iPad:** the [Ciaobot app](https://www.raffaelefarinaro.com/ciaobot/ios.html) connects to your Mac or Linux engine. On Android, use the browser or install the web app.

Open **Settings → Server** to check the connected computer's CPU, memory,
disk space and engine uptime, review diagnostics, or restart Ciaobot. Enable
server alerts there and allow notifications on each device you want to use.
The engine can report problems while it is running; detecting a complete
outage requires a separate monitor.

**Portable backup and recovery** in Server settings saves an encrypted
`.ciaobak` with notes, workspace assets, chat history, logs and selected
settings (up to 500 MiB). Keep the password separately. Restoring creates a
new folder on the connected computer with instructions for switching over.
Keep a separate copy of `.env` and sign in to providers again after moving.

### Existing installs

- **Moving from 1.x on Mac:** open the new Mac app and choose **Use Ciaobot on This Mac**. If offered **Upgrade now**, finish active chats first. The app backs up the workspace, converts supported older layouts locally and checks the new engine before retiring the old service. Choose **Later** to keep using the old installation. Leave the old installation in place until the move succeeds. You can skip the old Settings updater.
- **Other platforms and special cases:** see [Moving from 1.x to 2.0](https://www.raffaelefarinaro.com/ciaobot/migrate.html).
- **Updates:** Ciaobot for Mac uses Sparkle. Official Linux services support **Settings → Updates** and optional automatic updates when idle. [Older Linux services](docs/LINUX.md#updates-and-backups) need one final installer refresh.
- **Stop or start the engine on Linux:** see the [systemd service guide](docs/LINUX.md#service).

## How it works

Work is organised as **workspace → project → chat**. A workspace is a big area of your life (personal, work, a client) with its own memory; a project holds the background for a topic; a chat is one task. When you finish a chat, archive it to keep a readable transcript.

In **Settings → Shared brains**, link a team folder or dedicated Git checkout and choose which projects use it. Ask Ciaobot to set up an empty folder, find a decision with its source, or save an agreed outcome for the team. Your private vault stays separate. A shared folder may sync as soon as you save; Git publishing requires a separate opt-in and handles one authorized note at a time. See the [shared brains guide](ciao/stock/skills/ciao-capabilities/references/shared-brains.md).

Ciaobot can suggest archiving when work is finished. Choose **Keep chatting** or say “Don’t ask me to archive this chat again” to stop future suggestions for that chat, including in the weekly review. You can still archive it manually.

Once a week, you can review chats idle for at least 30 days. Select which ones to archive, dismiss individual chats permanently, or choose **Next week** to postpone the review. Suggestions never archive a chat on their own. The transcript stays in your vault. Archiving removes uploaded chat images, so chats with images are excluded from suggestions.

Attach a document to give your agent the file in its original format. Uploaded documents are saved in the project folder.

For a dashboard you'll revisit, choose **Create artifact** in the HTML viewer or start in **Artifacts**. Save it to Home, open its chat to make changes, and choose **Keep updated** to schedule a refresh. For example, ask for last week's orders every Monday at 08:00 and specify which changes to flag. Each artifact has its own vault folder and can optionally link to a project. Removing it from Home leaves its routines running. Archiving pauses them.

A project can also be linked to a git repository on your machine. Chats in a project with a linked repository work in **code mode** automatically: the chat follows the repository's `AGENTS.md`, loads its skills and can write in it, while notes and decisions stay in Ciaobot. Put a chat in a project without a repository to keep it out.

Everything you can click, you can also ask for in a chat.

**Full guide, features, memory, models and remote access: [raffaelefarinaro.com/ciaobot](https://www.raffaelefarinaro.com/ciaobot/).**

## Documentation

Start with the [documentation hub](docs/README.md), organised by what you want to do:

- **Using Ciaobot:** first task, projects, memory, files, and automations.
- **Connecting and extending:** providers, Google Workspace, skills, and MCP.
- **Operating Ciaobot:** updates, backups, remote access, and troubleshooting.
- **Building Ciaobot:** architecture, development, API, and agent control plane.

## Why not just use Claude Code or OpenCode?

They are excellent agents. Ciaobot gives them a persistent personal workspace: separate areas of your life, project context carried into each conversation, reviewable memory, scheduled work, and documents you can discuss beside the chat.

| Without a persistent workspace | With Ciaobot |
|---|---|
| Explain the same background in every session | Project context travels with the conversation |
| Useful decisions disappear into chat history | Archived chats can become durable Markdown knowledge |
| Copy outputs between a terminal and documents | Review and annotate files beside the chat |
| Remember to repeat the same prompt every week | Automations run it and leave a result to inspect |

### See what it remembered. Decide what stays.

Eligible archived chats, completed tasks and closed projects can leave excerpts in **Memory → Captured activity**. After daily Workspace care, Ciaobot suggests the few facts worth keeping in **Memory → Queue**. You can also draft a proposal from an excerpt yourself or discard it. After approving a proposal, confirm the exact note before saving it.

Every change to a note is in the workspace's Git history, so it can be reverted. Daily curation consolidates existing core memory. Old or unused notes are never deleted automatically.

The user-facing product is **Ciaobot**. The CLI is installed as both `ciaobot` and `ciao`; the Python package and many environment variables still use `ciao`/`CIAO_*` for compatibility.

## Built on

Ciaobot builds a persistent personal workspace on excellent open tools: Claude Code (through claude-agent-acp), OpenCode, Starlette, Vue, and more. See [docs/CREDITS.md](docs/CREDITS.md) for the full list.
