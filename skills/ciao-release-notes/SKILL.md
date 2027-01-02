---
name: ciao-release-notes
description: Write Ciaobot's human-readable release notes for a version range — Heads up, New features, Improvements, Bug fixes with issue links — from the merged PRs and closed issues, for the CHANGELOG section and the GitHub release. Called by /ciao-release before the cut; also used to rewrite the notes of a past release. Trigger on "release notes", "write the changelog", "what's new in vX", "rewrite the notes for vX".
---

# Ciaobot release notes

> Contributor/project skill — lives in the repo's `skills/` folder, **not**
> `ciao/stock/skills/`. It is for people working *on* Ciaobot.

Release notes are for the people who **use** Ciaobot, not for the people who
build it. They answer three questions in this order: *do I need to do
anything?*, *what can I do now that I couldn't before?*, *what's better or
fixed?* The commit list answers none of them, so it is never the notes; it is
linked at the bottom for anyone who wants it.

`/ciao-release` calls this skill after its plan-only pass, writes the result to
a file, and cuts with `--notes-file <file>`. `scripts/release.py` adds the
`## vX.Y.Z - date` heading and puts the notes in `CHANGELOG.md`;
`release-on-main.yml` copies that section into the GitHub release and appends
the version-specific visual notes link automatically. Do not duplicate it.
The website's
What’s new page (`site/releases.html`) shows selected workflows and links back
to the full notes.

## Pick the demonstrations

Use the [shared release coverage table](../ciao-upkeep/SKILL.md#release-coverage)
to reconcile the full change list with the drafts. Return the notes and website
decisions for each row to `/ciao-release`, including the reason for any omission
and the iOS changes that need localized App Store copy.

For every cut and refresh, compare the range with `site/features.html` and
`site/releases.html`. When changes land after the cut, revise the current
section in place. Check the existing clips against the new steps and include
any missing or changed scenes in the handoff to `/ciao-release`.
Name the new capability first. For example, lead with dictating a message,
then mention spelling corrections as a supporting detail.
Which new actions would someone miss without seeing where to click or which
keys to press? Pick one to three of those, grouping related changes. For each,
give `/ciao-release` the platform, entry point, action, visible result and a
stable page anchor. Reuse a matching preview rather than duplicating it. For a
fix-only release, a short text highlight is enough. Keep older discoveries
under their actual version. A historical rewrite does not change the site.

Add a link beside each demonstrated item in the notes, e.g.
`[Watch the shortcut](https://www.raffaelefarinaro.com/ciaobot/releases.html#shortcut)`.
Only link to an existing demo or one confirmed for this release PR. Keep the
instructions useful without opening the link.

## The format

The body only — no `## ` heading of your own (the tool adds it, and a second
`## ` would cut the GitHub release short). Sections are `###`, in this order,
and an empty section is left out entirely:

```markdown
**Heads up:** <the change a user must act on or will trip over, and exactly
what to do. One sentence when there is one change; when there are several, a
bullet each, starting with a bold label. Omit the line when there is none.>

### New features
- **<Name of the capability>:** <what you can now do, in one sentence>.

### Improvements
- <What works better or differently, from the user's side>.

### Bug fixes
- <What was broken, in the user's words> ([#NNNN](https://github.com/raffaelefarinaro/ciaobot/issues/NNNN))

[Full list of changes](https://github.com/raffaelefarinaro/ciaobot/compare/vPREV...vX.Y.Z)
```

## The rules

Learned from the release notes people actually read (Linear, Raycast, Things,
GitHub Desktop, Obsidian):

1. **Lead with the benefit, in the user's words.** "Rename a workspace from
   Settings" — not "add PATCH name support to the registry". Name the screen
   where it lives (Settings → Manage workspaces, the task board, a chat).
2. **One line per item.** If it needs two sentences, the second is how to use
   it. No paragraphs, no "we're excited to".
3. **No internals.** No file, function, module or class names, no test counts,
   no CI, no refactors, no dependency bumps unless a user can see the effect.
   Tests belong in the PRs, not here.
4. **Heads up only when action is needed** — a changed default, something that
   now refuses to run until configured, a setting that moved, a removal. Say
   what changed, who it affects (macOS / Linux), and the exact fix.
5. **New features** are capabilities a user did not have. **Improvements** are
   things they already had that now work better or differently.
   An improvement that changes behaviour a user relied on also goes in
   Heads up.
6. **Bug fixes list only bugs that shipped in an earlier release.** A bug found
   and fixed inside the same release (in a feature that is new in it) never
   reached anyone — listing it is noise and makes the release look worse than
   it is. Check: does the bug's code exist in the previous tag?
7. **Every bug fix links its issue** when there is one. Describe the symptom the
   user saw ("the viewer closed after a failed pin"), not the cause.
8. **Group, don't enumerate.** Five PRs that together make the task board better
   are one or two lines, not five.
9. **Platform tags** in parentheses only when an item is platform-specific:
   "(macOS)", "(Linux)".
10. **Order by how many users it touches**, most first, within each section.
11. **Plain words, present tense, no hype, no emoji.** British/American mix is
    fine; consistency within a release is not optional.
12. Small releases are short. A patch with one fix is one line under Bug fixes.

## The 2.0.0 Heads up (v2.0.0 only)

The 2.0.0 notes are the one release whose Heads up is fixed, not chosen. Rule 4
does not apply to 2.0.0: its Heads up must include the block below, verbatim, and
the bullets after it. Any later release follows the rules above.

```markdown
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
- **MCP is managed in each agent's CLI.** Settings → Extensions → MCP servers opens `claude mcp` or `opencode mcp`. There are no Ciaobot sign-in cards, on/off toggles or automatic reloads; servers you turned off stay off. A running chat picks up changes after `ciao chat reload` or in a new chat.
- **Google Workspace is no longer built in.** The Google account card, `ciao gws` and the Google skills are gone. Connect Google through your agent instead: Claude's and Codex's own Google connectors, or the Google Workspace MCP server (see https://www.raffaelefarinaro.com/ciaobot/companions.html#google). Existing `secrets/gws*` folders are left in place.
- **Mac: install the 2.0 app once by hand.** Download `Ciaobot-<version>.dmg` from this release, open it and drag Ciaobot to Applications. A 1.x install does not update itself to the 2.0 app; after this one manual install, the app updates itself.
- **Moving from 1.x:** https://www.raffaelefarinaro.com/ciaobot/migrate.html
```

## The 1.x upgrade note

The Mac app is attached to a release by hand, after the engine assets, and a 1.x
install has no path to the 2.0 app. Any release notes that tell 1.x users to move
to the app carry this bullet in Heads up, with `<version>` filled in. The 2.0.0
block above holds it already; reuse it as written for a later release that is
the first to carry a Mac app to some 1.x group:

```markdown
- **Mac: install the 2.0 app once by hand.** Download `Ciaobot-<version>.dmg` from this release, open it and drag Ciaobot to Applications. A 1.x install does not update itself to the 2.0 app; after this one manual install, the app updates itself.
```

Direct readers to `Ciaobot-<version>.dmg` only. Reserve `Sparkle-<version>.dmg`
for the update feed. Both are attached by the operator before the release is promoted to latest
(`skills/release-mac/SKILL.md` section 6), so the link in the note works the
moment the page is public. Never describe the app as available in notes for a
release whose DMG is not attached.

## How to gather the material

```bash
PREV=vX.Y.Z-previous; NEXT=origin/develop   # or the new tag when rewriting
git log --oneline --first-parent "$PREV..$NEXT"            # merged PRs
gh pr list --repo raffaelefarinaro/ciaobot --state merged --base develop \
  --search "merged:>=<date of PREV>" --limit 200 --json number,title,body,closingIssuesReferences
gh issue list --repo raffaelefarinaro/ciaobot --state closed \
  --search "closed:>=<date of PREV>" --limit 200 --json number,title,labels
```

Read each PR's body for what changed for the user, and each issue for the
symptom. For rule 6, `git show $PREV:<path>` tells you whether the broken code
had shipped. When rewriting a past release, use that release's own range
(`vPREV..vX.Y.Z`) and its tag date, and do not mention anything that landed
after it.

## Hand-off

Write the body to a file (for a cut: `$TMPDIR/release-notes-vX.Y.Z.md`), show it
to the operator, and only then hand it to `scripts/release.py --notes-file`. For a past
release, the same file updates both the `## vX.Y.Z` section in `CHANGELOG.md`
(keep its heading line) and the GitHub release (`gh release edit vX.Y.Z
--notes-file <file>` — the release body *includes* the heading, as the workflow
writes it).
