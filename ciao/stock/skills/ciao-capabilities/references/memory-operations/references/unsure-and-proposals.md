# The Unsure list and proposal files

Review eligible archive, task and project closure evidence in **Memory → Captured activity**. After a clean care run the engine drafts proposals from waiting evidence; the care chat itself never reads it. Managed proposals and questions awaiting a decision appear in **Memory → Queue**. Approval alone does not edit the vault; the host browser must separately confirm the exact note to create. Workspace Care continues maintaining existing memory and honoring existing Unsure decisions. For those unattended edits, a replaced or removed line goes to the undo log first; an attended edit in a chat needs no entry (`../guide.md`).

## Admission gate

1. Before routing, name the future decision or recurring action this would change and why it will still matter then. Leave status snapshots, temporary facts, speculation and one-off choices in their source records.
2. Check available sources yourself: read the owning note, original evidence and relevant contrary context. A single explicit durable instruction or confirmed correction can suffice. Infer a standing preference only from independent, comparable occurrences that support the same scope after checking contrary context; one-off inferences stay unfiled. Missing corroboration alone is not a conflict. Leave an unsupported claim unfiled and a merely unverified existing fact unchanged.
3. Write confident durable facts directly where the entry point permits it; legacy review still requires its existing approval. Surface only a specific durable change that needs the person's decision or a genuine unresolved conflict between credible durable sources in the same scope. Check the destination and Unsure for duplicates in meaning. In every write (including notes, regions, Learnings, proposals, undo logs and reports), cite only the relevant sources, omit sensitive details the destination does not need, and never copy credential values. If you cannot show the exact change safely, leave it out of approval.

## The Unsure list

An admitted item goes on one plain Markdown list, `<vault>/Workspace/Unsure.md`. Create it with a `# Unsure` heading when it is missing. One line per item:

```
- [ ] [<kind> <qualifier>:] <plain first sentence> [<detail>] — unsure because <short reason>; [to: <destination>;] source: <chat id or note path>; <YYYY-MM-DD>
```

The person reads this list in Memory · Unsure, one item at a time: its first sentence is the title, the reason says why it waits, the source links to the chats or notes it came from, and *If you approve* shows the quoted line and the destination before they choose. So write the line for them:

- **The first sentence** is one plain sentence that says what you are asking or suggesting, so that someone who has never opened the vault understands it: "Should I remember that Mo now works at Acme?", "Remove the reminder about the staging password from what every chat loads?". End it with `?` or `.`. No internal words in it: no region, entry, vault, kind, care step, note path or chat id. Use the person's own names for people and projects.
- **The detail** follows the first sentence: quote the exact text you would write, restore or remove. Use `old -> new` for a rule flip; for a category name the exact category requested. The page shows the proposed line, and care uses it for an unattended write.
- **The reason** is one short clause after ` — unsure because ` (` — removed because ` on a `restore to` line): why you did not write it yourself.
- **The destination** is mandatory for a new approval: `; to: <vault path of the note>` (`People/Mo.md`, `Projects/Atlas.md`) or `; to: <region>` (`profile` or `memory`, nothing else). For `drop`, `restore to`, `repo` and `rule flip`, the qualifier names the destination; `category:` goes to Settings. A note path is vault-relative and ends in `.md`: no leading `/` or `~`, no `..`, `.` or hidden (dot) segment, not under `Workspace/` or `automations/`, and not `AGENTS.md`. A line can be ticked by hand, so care checks the destination again (case-insensitively, after Unicode compatibility folding) and leaves a line that breaks this rule ticked.
- Then `; source: <chat id or note path>` (several chat ids joined by `, ` or `and`) and `; <YYYY-MM-DD>`.

A line with no kind is a fact or change to a note, project doc or region. These kinds are allowed, and no others:

In Managed MCP Care, apply approved region additions, replacements, removals and restores from this table with ciaobot MCP `memory` (actions `add`, `replace`, `remove`). The table's existing leave-ticked and undo rules still apply.

| Line starts with | Meaning | A ticked line, in an unattended run |
|---|---|---|
| (no kind) | a fact or change whose destination or truth you doubted | when the exact quoted line and allowed `to:` are present, write that line there, then delete the item; otherwise leave it ticked and report it |
| `observation:` `<sentence> — seen in: <chat id>, …` | legacy pattern; do not add new observation lines | when the exact quoted line and allowed `to:` are present, write that line there, then delete the item; otherwise leave it ticked and report it |
| `drop <region>: <sentence> "<entry>"` | remove a region entry you were not sure about | copy the entry into `Workspace/Memory-Consolidations.md`, remove it, delete the line |
| `restore to <region>: <sentence> "<entry>"` | a region entry a care step removed, offered back | add the entry back with `memory {action:'add'}`, delete the line; never offered for a permission, address, credential or instruction |
| `category:` | a thing no category in VOCABULARY.md covers | not yours to add (categories belong to Settings): leave the line, report it as a `needs you` item: "add the category, then ask me to file the note" |
| `repo <path>:` | a fact for a linked repository's AGENTS.md | leave the line and report it as a `needs you` item; an attended chat applies it, because an unattended run writes only under the vault |
| `project notes:` | the engine's question whether care may sort project notes into their logs; only `ciao project-notes` writes it | leave the line: the projects step's `ciao project-notes fix` records the answer and removes it |
| `rule flip <memory\|task>/<key>: <sentence> <old> -> <new>` | a change to a decision rule | leave the line and report it; an attended chat applies it with `ciao decision-rules-write` |

- Flatten to one line, present tense. Never put a credential value on it; name the credential.
- A line written before this format stays unchanged unless it passes the exact-text and destination check in `curation-pass-1-unsure.md`; do not rewrite it only to change its wording.
- Search the list before adding: do not add a line that is already there.
- Re-read `Unsure.md` immediately before each edit to it, and change only the lines you mean to: the person ticks, unticks and removes lines from the Memory · Unsure page at any time.
- The person ticks `[x]` to approve an item and deletes a line to reject it. A checked legacy line may still be incomplete; apply it only after the step's eligibility check. Never act on an unticked line. A ticked line you leave in place stays ticked; mention it once per run, not as a new item.
- Do not use Unsure to collect evidence. Route a genuinely reusable procedure by the guide's lesson rule (a proposal file); weak preference inferences stay in their original sources.
- For a genuine unresolved conflict, use a **`- Discuss: …` bullet with no checkbox**. State the durable decision, summarize both positions with their sources and affected note, and say why they conflict. Offer no proposed write. The page opens a discussion; care cannot apply it.
- Count the lines you add in your done line. They are not `needs you` items one by one: the care run lists every open line once, as one item pointing at `Workspace/Unsure.md`.
- The person approves or rejects from the Memory · Unsure page or by editing the file; both leave the same file. The page ticks `[x]`, unticks, or deletes the one line.

A worked example, one line of each shape:

```
# Unsure

- [ ] Should I remember that Mo is the escalation contact for Kite releases? "Use Mo as the escalation contact for Kite releases." — unsure because you confirmed the contact but asked to decide whether it should be remembered; to: Projects/Kite.md; source: chat-1a2b3c4d; 2026-11-26
- Discuss: Which review rule should future Kite releases follow? One reviewer is required in chat-1a2b3c4d; two are required in chat-5e6f7a8b. Both are standing rules for the same releases in Projects/Kite.md, with no confirmed supersession.
- [ ] drop memory: Remove the reminder about the staging password from what every chat loads? "Staging credentials rotate every Friday; ask before rotating" — unsure because the rotation may still be in place; source: care run; 2026-11-25
- [ ] category: Add a category for recipes? "recipe in Recipes/" — unsure because no existing category covers the recipes you reuse; source: chat-0f1e2d3c; 2026-11-24
- [ ] repo ~/repos/app: Save the API test command in the repository guide? "Run the API tests with uv run pytest -n auto." — unsure because only you can approve changes to the repository guide; source: chat-4b5c6d7e; 2026-11-23
- [ ] rule flip memory/stale-days: Re-check notes every 45 days instead of every 30? 30 -> 45 — unsure because the operator has not approved the change; source: care run; 2026-11-23
```

## Proposal files

Never apply a proposal unattended. When asked for one (or when a care run finds one worth making), write a proposal file: `<vault>/Workspace/Proposals/<slug>.md`, a lowercase slug such as `tighten-memory-skill.md`.

```
---
type: skill-edit
target: weekly-review
title: Clarify what counts as a finished task
summary: One or two sentences a person can read in five seconds.
rationale: Why the change is worth making, with what you actually observed.
evidence:
  - Workspace/Care-Report.md
  - <chat id>
proposed_change: The exact wording or action to apply.
created: 2026-11-26
status: draft
---

Longer explanation in Markdown: context, alternatives, risks.
```

- `skill-edit` and `command-edit` cover creation and improvement. `target` is the bare name, without a slash or extension. Show the exact change as a unified diff in `proposed_change: |`. In an attended chat, validate the open file and compare both inventories again. Apply only the approved change to workspace-owned `skills/<target>/SKILL.md` or `commands/<target>.md`. Stop if sources changed or a new name is taken. Never edit mirrors, shared or packaged files, or execute the proposed workflow. Verify the result and run `ciao sync-skills` before marking applied.
- `interaction-preference` uses a stable lowercase scope-and-purpose slug such as `reviews-summary-first`. In the attended review show the exact instruction, scope and destination. Wait for separate explicit consent to save it. Check for duplicates and conflicts. Use managed `memory` (`add` or `replace`, region `profile` for communication style or `memory` for cross-project preferences) with the agreed wording. Never broaden scope or bypass a refusal. Verify the entry and `memory {action:'status'}` before marking applied. A review request alone leaves the file open.
- For `upstream-issue`, `guide-edit`, `note-retire` or `automation`, `target` is the repository as `owner/name`, a path relative to the workspace (for example `AGENTS.md`), the note's vault path ending in `.md`, or a stable lowercase project-and-purpose slug like `atlas-weekly-funnel` for an automation.
- An automation proposal is a review request only. In an attended chat, verify the target and existing schedules, then use `schedule {action:'draft'}` for a new routine or prompt change. Share its review link. A draft is not activation. Changes to a live routine, including pause and retirement, require separate explicit authorization. Mark applied only after verifying the actual change.
- `evidence` is a list of links, note paths or chat ids that a person can open. A claim with no evidence is not a proposal.
- `status` is `draft`, `ready`, `applied` or `rejected`. Write `draft` or `ready`; a person (or you, when asked) sets the other two after acting.
- No transcript excerpt, credential, private name or path outside the workspace belongs in an upstream-issue proposal: a stranger must be able to reproduce it from the file alone.
- After writing the file run `ciao proposal-check <file>`. It prints every problem at once; fix them all and run it again until it prints `ok`. Then tell the person where the file is.
- A person files the issue or applies the edit from the file, or asks you to in an attended chat. Set `status: applied` (and link the issue in the body) when it is done. Never edit a skill, the AGENTS.md body or a note you proposed to retire from an unattended run.
