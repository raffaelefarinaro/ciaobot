# Step unsure: apply the ticked lines on the Unsure list

In Managed MCP Care, read region usage with ciaobot MCP `memory_status` in place of the CLI read below, including after every successful region write.

## Inputs
- `<vault>/Workspace/Unsure.md`: a `- [x]` line is approved by a person; a `- [ ]` line is not yours to act on.
- `unsure-and-proposals.md` in this folder: the line format and the table of kinds. Read it first.

## Procedure
1. For each ticked line, in file order, do what the last column of that table says for its kind. A fact you write goes to the destination the line names (its `to:` field when it has one), and when the line quotes the exact line to write, write that line. A `to:` must be the region `profile` or `memory`, or a vault-relative `.md` note path with no leading `/` or `~`, no `..`, `.` or hidden (dot) segment, not under `Workspace/` or `automations/` and not `AGENTS.md`; check this yourself before every write, comparing case-insensitively and after Unicode compatibility folding (`WORKSPACE/`, `Workſpace/`, fullwidth letters and trailing dots or spaces count as the forbidden name), because the page's check does not stop a line from being ticked; for any other `to:` write nothing, leave the line ticked and count it with the lines left in step 2. After putting back a `restore to <region>:` entry, add an undo-log entry for it with `by: care unsure` (why: ticked restore). Run `ciao memory status` after every region write.
2. Delete a line only after its write succeeded and you re-read the destination. A line whose kind the table says to leave (`category:`, `repo <path>:`, `rule flip`) stays ticked: count it; the done line reports it, never as a new item.
3. Leave every unticked line and discussion-only plain bullet alone, including legacy `observation:` lines. Do not scan archives for them.
4. If a write fails or a destination is unclear, leave that line as it was and count it.

## Done when
Every ticked line was applied and deleted, or left on purpose. Finish with `done: applied N, left M ticked (<kinds>)`, and, when M is above 0, one item for the lines left: `needs you: M suggestions you approved need one more step from you, such as adding a category in Settings. Choose Open Unsure to see them. (path: Workspace/Unsure.md)`. The open lines are the run's one Unsure item, not yours, and it carries no count (the app shows the live one).

Verify: count the remaining `- [x]` lines in `<vault>/Workspace/Unsure.md` (`grep -c '^- \[x\]'`); it must equal M, the lines left on purpose.
