# Step guide-review: review the workspace guide body

## Inputs
- The workspace guide `AGENTS.md` (the file holding the `ciao:memory` region), body only, outside the fenced regions.
- `<vault>/Workspace/Learnings.md` for x3-or-more entries; `unsure-and-proposals.md` in this folder for the proposal file format.

## Procedure
Review the guide file's body (AGENTS.md), outside the fenced `ciao:memory` and `ciao:profile` regions, for the things `memory-audit` cannot judge on shape alone. The body is the workspace's standing contract with every session, so a wrong claim there is asserted before the operator has said a word.

This step is review-only. You do not edit the guide body. Write each admitted, exact change as a `guide-edit` proposal file (see `unsure-and-proposals.md`), checked with `ciao proposal-check`. Check the owning sources first; skip transient state and unverified drift. Use a discussion-only Unsure line for a genuine unresolved durable conflict, with no competing proposal. Each proposal is a `needs you` item; Unsure lines are only counted.

Look for:

- Misplacement. Apply three tests to any entry that reads like a fact or an instruction. Is it a thing or an instruction? An entity (a person, a system, an automation, a tool) belongs on a vault page, not in the guide body. Does a vault page already say it? Search before keeping it. Where would it fire? A gotcha that only matters inside one workflow belongs in that workflow's skill. Write a `guide-edit` proposal proposing the move, and keep only standing instructions that must load every turn.
- State versus event. If a durable default or owner changed, propose the exact replacement and cite the source. A one-off event, delivery or status belongs in the work record; do not create a review item just to record it.
- Duplicates of the core prompt or a tool's own docs. A guide section that only restates what the Ciaobot core prompt or an MCP/tool's own instructions already carry should be proposed for removal, since the guide is for the workspace-specific delta. Check that the other source actually carries it before proposing.
- Standing instructions that were never promoted. A learning that recurs (x3+) is a routing priority. Write a `guide-edit` proposal naming `AGENTS.md` as the target. If the body already states it, file nothing.
- Drift and bloat. Propose a verified correction or removal when a stale path or superseded rule would mislead a future turn. If a more specific file already covers the rule, cite it in the proposal.

## Done when
You read the whole body and applied every lens above. A run that never reached the guide is `blocked`. Finish with `done: reviewed AGENTS.md, N proposals (<paths>), M Unsure lines`, then one item per proposal: `needs you: <what it would change in your guide, in plain words>. Choose Review proposal, then Approve or Reject. (path: Workspace/Proposals/<slug>.md)`.

Verify: run `ciao proposal-check <file>` on every proposal path the done line names; each must print `ok`. When none was routed, the done line must say `no proposals routed` and `grep -l '^created: <today>' <vault>/Workspace/Proposals/*.md` must list none (a count of 0 from that command).
