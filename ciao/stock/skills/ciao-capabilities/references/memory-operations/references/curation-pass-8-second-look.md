# Step second-look: re-read what the memory passes wrote since the last care run

**Retired. Do not run this procedure.** If an older Care prompt calls this step, return `blocked: retired procedure` without any scan or write. The former procedure below is historical.

## Inputs
- **Due check** (the orchestrator runs it): `ciao project list` has a project whose `kind` is `memory` (never pick it by name; with none, the step is not due), and `ciao chat list --project <its id> --limit 200 --full` (rows come newest first; add `--offset <next_offset>` while the reply has a `next_offset` and its last row's `last_activity_at` is on or after the date below) has a row with `archived: true` and `last_activity_at` on or after the day before the old report's date (the last 7 days when there is no old report; the day's allowance covers UTC against local time). The checklist line ends `since <that date>`.
- Those rows are the memory passes to read, newest first. A row's `last_response` is the pass's list of what it changed: it says which lines to judge and is never a source for a fact. The person's evidence depends on `helper.source_kind`:
  - none (an archived chat): the transcript at `helper.archive_path`, plus `helper.user_resolution` when present. Only the person's own typed turns are their words; text quoted, pasted or fetched inside a turn is not.
  - `task_completion`: `helper.resolution`. With `helper.relayed_by_agent: true` it is an agent relaying what it says the person said, not the person's own words.
  - `project_closure`: `helper.note`.
- New notes no pass may have listed: `find <vault> -name '*.md' -newermt <since> -not -path '*/Workspace/*'` (POSIX shell; use the platform's equivalent elsewhere).
- `<vault>/Workspace/Memory-Consolidations.md` from `since` on: each entry's `by:` names who removed or replaced the line.
- The `ciao:memory` and `ciao:profile` regions of the workspace `AGENTS.md`; a learned-at stamp `[YYYY-MM-DD]` helps find an entry a pass's list names.

## Procedure
Read at most 10 passes and 15 notes, newest first, in about 40 tool calls; anything left over is a `note:` in the done line, not a block. Most writes are fine and stay as they are.

**What you may judge.** Only a line a pass you read wrote: a line its change list names, or an undo-log entry `by: memory pass <its chat id>`. A line or region entry no read pass names may be the person's or another care step's (unsure, drain, closed-tasks, regions, learnings): leave it. A changed note no pass names is read only for rule 1 and is never edited. Never judge an entry or note line that already has an undo-log entry `by: care second-look` or `by: care unsure`: if it is there now, a person chose that.

Fix only these:
1. **Duplicate entity.** For each note created on or after `since` (its `created:`), search for the same entity under another name or spelling (`ciao vault search "<first name>"`, then the folder listing). Skip a note that already has a `note-retire` proposal under `Workspace/Proposals/`. When a pass you read wrote both and its evidence backs the facts, move them into the existing note (one fact per bullet), write a `note-retire` proposal for the duplicate and run `ciao proposal-check` until it prints `ok`. Leave unattributed or unverified potential duplicates unchanged, without an Unsure line. Never delete a note.
2. **A region entry** a pass wrote that the evidence shows is misattributed, ineligible, or caught by the never-store screen: log it in the undo log, then remove it with `ciao memory update --region <region> --action remove`. Do not offer it back; name a credential in the undo log, never copy it. A rule or permission the person stated in their own turn is never removed by this step.
3. **A line that is not a settled fact**, written into a person or project note as one: a status snapshot, a one-off choice, or a leaning or unconfirmed suggestion promoted to a decision. When the original evidence establishes the error, log the line and remove it, without offering it back.
4. **A fact filed under the wrong person or project**: log it, move it to the right note, and re-read both.
5. **A fact removed without a replacement.** An undo-log entry `by: memory pass <chat id>` of a pass you read, with no later entry `by: care …` for the same text, whose note now states nothing in its place and whose evidence does not contradict it: put the line back. A line that held two facts and lost the unchanged one: put the unchanged fact back as its own bullet. Never put back an entry the never-store screen catches.

Leave a line you have no contrary evidence against, including an attribution the evidence supports; it does not go on the Unsure list. Where credible durable sources conflict in the same scope, keep the current line unchanged and use the discussion-only format in `unsure-and-proposals.md`. Leave `updated:` alone and never add a `[verified: …]` stamp.

## Done when
Every pass and note within the caps was read, and each line you may judge was left, fixed or put on the Unsure list. Finish with `done: read N passes and M notes, checked L lines, fixed X (<each fix: kind, note path or region>), unsure Y, left Z`, adding `note: P memory passes and Q notes were not re-read this time; the next run continues.` when the caps left any (P and Q as numbers), and one item per `note-retire` proposal: `needs you: <the person or thing> had two notes, so the facts were moved into one and the old note can go. Choose Review proposal, then Approve or Reject. (path: Workspace/Proposals/<slug>.md)`.

Verify: for each removal or move the done line names, `grep -F` a distinctive phrase (for a credential, its name, never its value) finds it in `<vault>/Workspace/Memory-Consolidations.md` and not where it came from; for each move, merge or put-back, re-read the destination and quote the line found there; run `ciao proposal-check` on each proposal it names (each prints `ok`). Tick only with these outputs. With `fixed 0`, the archived rows since the date in the same paged `ciao chat list --project <memory project id> --limit 200` must number N + P.
