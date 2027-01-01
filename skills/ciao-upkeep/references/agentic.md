# Agent behaviour: what should pay off, and does it?

Used by `/ciao-upkeep` § 8. One row per agent behaviour we shipped and expect to
help. `scripts/agentic_health.py` measures most of them. Counts only: this file
is public, so never add a title, prompt, path or quote.

- **Pays off when** is the result for the person, not that the code runs.
- **Last result** is replaced on each pass, with the date and the sample size.
- **Verdict**: `working`, `improve`, `too early` (under 10 uses) or `remove`.

| Behaviour | Pays off when | Signal | Last result | Verdict |
|---|---|---|---|---|
| Archive offers | The person accepts an offer, and rarely archives a finished chat by hand without one | Offers accepted, ignored or dismissed; "with no offer first"; refusals of `chat_suggest_archive` | 2027-01-01, two Macs. Refusals fell from 86% of 145 calls to 1 of 7 after #4301 and #4302. 6 offers, 4 accepted, 2 ignored. Since 30 Dec, 22 chats were archived by hand without an offer; in 15 the agent never tried. Some may not have qualified: archiving clears the turn details. | too early; watch missed offers |
| Interaction labels | Most typed requests get a label, so repeated habits can be learned | `chat_interaction` refusals; "labelled" against typed messages | 2027-01-01. 61% of 31 calls refused; 4 of 122 typed messages labelled. The word list was too small and the reason was hidden. | improve; fix in review, measure again |
| Reply suggestions | The person uses a suggestion instead of typing | Suggestions shown, used, edited or replaced | 2027-01-01. 2 shown, 2 used. | too early |
| Follow-up after background work | One follow-up is set only when something is running | `chat_follow_up` refusals | 2027-01-01. 57% of 56 calls refused before, 3 of 9 after. One code covered several causes. | improve; fix in review, measure again |
| Memory from finished chats | Archived chats lead to proposals, and some are applied | Memory Queue captures, proposals and outcomes | 2027-01-01, two Macs, 30 days. 564 captures, no proposals, because drafting was manual. Automatic drafting after care added the same day; on 24 real excerpts it gave 5 suggestions. | improve; measure acceptance after install |
| Workspace care | Daily runs finish, and what they ask of the person gets done | Built-in routine results; `Workspace/Care-Report.md` read locally | 2027-01-01, two Macs. 2 of 3 runs succeeded after the last update, 68 of 75 in the 30 days before. Usefulness not reviewed. | too early |
| Opening files for the person | The file opens the first time | `file_surface` refusals | 2027-01-01, one Mac. 22% of 133 calls refused since v2.3.1. No `invalid_path` after #4301; files outside the workspace are still tried. | improve; measure again |
