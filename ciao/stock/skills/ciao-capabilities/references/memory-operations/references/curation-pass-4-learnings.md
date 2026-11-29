# Step learnings: route and prune learnings

**Retired. Do not run this procedure.** If an older Care prompt calls this step, return `blocked: retired procedure` without any scan or write. The former procedure below is historical.

## Inputs
- `<vault>/Workspace/Learnings.md`. Entries are structured: `- [key] [first-seen → last-seen] (xN) statement — sources: chat-a, chat-b`. The engine increments the count when the same statement recurs; your job is judgment. Dispatched when an entry is at x3 or more, or 10 or more sit under `## Active`.
- `unsure-and-proposals.md` in this folder: the proposal file format. Check each file with `ciao proposal-check` until it prints `ok`.

## Procedure
**Check each entry at x3 or more.** An x3 is a priority order, not permission to edit a skill. Read the original evidence and check for independent, comparable sources rather than repeated mentions of one event. If the entry has not established a durable lesson, leave it in Learnings without a proposal or Unsure line. Route an admitted lesson:
1. A skill this workspace owns under `skills/`: read the skill's current source first and write nothing when it already says this. Otherwise write a `skill-edit` proposal file whose `evidence` names the learning entry and the failures you observed.
2. A packaged, mirrored or shared skill: write an `upstream-issue` proposal file for the owning repository, with the skill name and version if you can identify them (say so if you cannot; do not guess), and a body a stranger could reproduce: what was done, what went wrong, and the instruction that would have prevented it. A lesson no skill covers is a `skill-edit` proposal for a new skill: its name, purpose, trigger and instruction. Leave transcript excerpts, chat or vault paths, names and credentials out of the body, because a public issue is public.
3. A fact true only inside one project: write it into that project's canonical doc. A cross-project preference or identity fact the person stated in their own turns of the entry's source chats (read them first): write it to the `ciao:memory` or `ciao:profile` region with `ciao memory update` (run `ciao memory status` after) and move the entry under `## Promoted / Resolved`. Route a specific decision the person must make or a genuine durable conflict using `unsure-and-proposals.md`.
Skip an entry that already has a proposal file under `Workspace/Proposals/` naming it. Leave the entry under `## Active` until a person has acted on its proposal.

**Merge and prune.**
- Merge entries that are semantically the same learning: keep one, sum the counts, union the sources.
- Prune x1 entries under `## Active` older than 30 days with no reuse value.
- Entries under `## Promoted / Resolved` stay where they are. Retiring one is a person's call, so report them as one item: `needs you: N lessons were already put to use and can be cleared from the learnings list. Open the file and remove the ones you no longer need. (path: Workspace/Learnings.md)`.

## Done when
Every x3-or-more entry was routed, already covered or left without review under the admission gate. Finish with `done: routed N entries (<proposal paths>), merged M, pruned K`, then one item per proposal: `needs you: <what the proposal would change, in plain words>. Choose Review proposal, then Approve or Reject. (path: Workspace/Proposals/<slug>.md)`.

Verify: run `ciao proposal-check <file>` on every proposal path the done line names; each must print `ok`. When none was routed, the done line must say `no proposals routed` and `grep -l '^created: <today>' <vault>/Workspace/Proposals/*.md` must list none (a count of 0 from that command).
