# Step stale: re-check stale notes against their sources

In Managed MCP Care, use ciaobot MCP `note_related` with the vault-relative `path`. The memory audit and proposal check are local CLI utilities.

## Inputs
- `ciao memory-audit --with-vault --json`: `stale_notes.stale_notes` lists the stale notes, each with a `path` such as `memory-vault/<workspace>/People/Rae.md`. The audit scans the whole vault root: skip any path outside this workspace, and strip the leading `memory-vault/<this workspace>/` (V's own folder) from the rest, since `note_related` wants `People/Rae.md`. A note is listed while its frontmatter `updated:` (else its file date) is 30 or more days old.
- "Writing entity notes" in `../guide.md` (one fact per bullet, `[verified: YYYY-MM-DD]` stamps, when `updated:` may change).
- `<V>/Workspace/.care-stale-checked`: one line per note this step has checked, `<note path> | <YYYY-MM-DD>` (create it if missing). A note that keeps a doubtful fact stays stale, so without this list the same five oldest notes could be taken every day.

## Procedure
If the audit does not return a valid stale-note list or reports `note_staleness_scan_failed`, report `blocked:` with the reason. Otherwise, take at most 5 notes, oldest first, skipping any with a `.care-stale-checked` line dated in the last 30 days. This step may use about 40 tool calls. For each note:
1. Read it, then call `note_related` with the vault-relative path. A disagreeing related note is evidence, and a related note you actually read counts as checked. Reading the note alone is not checking it.
2. Judge each fact bullet against real sources (the related notes, the files and projects it names). Fix what the sources plainly contradict, citing the source, directly in the note. Re-read the note after every write before judging a second fact.
3. Add `[verified: <today>]` to a bullet only after checking that exact sentence (a fixed bullet after checking its new text). Never stamp on save or merge.
4. When every fact bullet of the note now carries `[verified: <today>]`, set its frontmatter `updated:` to today: the note was re-checked in full, which is what `updated:` means. A note with any bullet unchecked or sent to the Unsure list, or with its facts only in prose, keeps its `updated:`. Change nothing else in the frontmatter.
5. Leave an unchecked fact unchanged; absence of a new source does not need review. A confirmed correction replaces the stored line with one instruction and its source and date. If credible durable sources in the same scope still conflict after checking, leave the note unchanged and use the discussion-only Unsure format in `unsure-and-proposals.md`.
6. Never retire or delete a note: write a `note-retire` proposal file (`unsure-and-proposals.md` in this folder) and run `ciao proposal-check` on it.
7. Record the note in `.care-stale-checked` with today's date, replacing its older line, whatever the outcome.

## Done when
Each of the chosen notes was read, had `note_related` called, and was fixed, verified, or put on the Unsure list. Finish with `done: checked N notes, re-checked in full K (<paths>), fixed X, Unsure Y, retire proposals Z`, then one item per retire proposal: `needs you: <plain sentence naming the note and why it can go>. Choose Review proposal, then Approve or Reject. (path: Workspace/Proposals/<slug>.md)`. Unsure lines are not items. The other stale notes are for later runs: their number is not a `needs you` item or a note.

Verify: re-run `ciao memory-audit --with-vault --json` (exit 1 only means findings exist) and read `stale_notes.stale_notes` (this workspace's paths only): none of the K paths re-checked in full may still be listed, and each of them has `updated: <today>`; `.care-stale-checked` has a line dated today for each of the N notes checked. The total count is not the check: it falls by at most K per run.
