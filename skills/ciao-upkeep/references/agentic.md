# Agent behaviour: what should pay off, and does it?

Used by `/ciao-upkeep` § 8. One row per agent behaviour we shipped and expect to
help. `scripts/agentic_health.py` measures most of them. Counts only: this file
is public, so never add a title, prompt, path or quote.

- **Pays off when** is the result for the person, not that the code runs.
- **Last result** is replaced on each pass, with the date and the sample size.
- **Verdict**: `working`, `improve`, `too early` (under 10 uses) or `remove`.

| Behaviour | Pays off when | Signal | Last result | Verdict |
|---|---|---|---|---|
| Archive offers | The person accepts an offer, and rarely archives a finished chat by hand without one | Offers accepted, ignored or dismissed; "with no offer first"; refusals of `chat_suggest_archive` | 2027-01-01, one Mac, since v2.3.1. 10 offers: 5 accepted, 4 ignored, 1 kept open. 27 chats archived by hand, 24 without an offer; in 17 the agent never tried. 81% of 103 calls refused, mostly before #4301 and #4302. 14 messages on the current build. | too early; watch missed offers |
| Interaction labels | Most typed requests get a label, so repeated habits can be learned | `chat_interaction` refusals; "labelled" against typed messages | 2027-01-01, one Mac. 71% of 59 calls refused; 6 of 235 typed messages labelled. 1 call since #4337 was installed. | improve; fix installed, measure again |
| Reply suggestions | The person uses a suggestion instead of typing | Suggestions shown, used, edited or replaced | 2027-01-01. 3 shown, 3 used. | too early |
| Follow-up after background work | One follow-up is set only when something is running | `chat_follow_up` refusals | 2027-01-01. 52% of 40 calls refused since v2.3.1, none yet on the build with #4337. | improve; fix installed, measure again |
| Memory from finished chats | Archived chats lead to proposals, and some are applied | Memory Queue captures, proposals and outcomes | 2027-01-01, two Macs, 30 days. 564 captures, no proposals, because drafting was manual. Automatic drafting after care added the same day; on 24 real excerpts it gave 5 suggestions. | improve; measure acceptance after install |
| Workspace care | Daily runs finish, and what they ask of the person gets done | Built-in routine results; `Workspace/Care-Report.md` read locally | 2027-01-01, two Macs. 2 of 3 runs succeeded after the last update, 68 of 75 in the 30 days before. Usefulness not reviewed. | too early |
| Opening files for the person | The file opens the first time | `file_surface` refusals | 2027-01-01, one Mac. 20% of 145 calls refused since v2.3.1: 13 missing files, 11 wrong paths, 5 outside the allowed folders. | improve; measure again |
