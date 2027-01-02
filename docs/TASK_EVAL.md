# Agentic task eval

The agentic task eval measures whether Ciaobot actually completes a task, and
what that costs. It lets Ciaobot act: each run boots its
own engine on a synthetic fixture vault, sends one or more real chat turns (or
delegates one task), grades the resulting workspace state with deterministic
checks, and records tokens, tool calls, ciao-call errors, cost and wall time.

Implementation: `evals/task_eval.py`. Catalog: `evals/tasks/`.
Entry point: `python -m evals` (dev-only, outside the wheel).


Recorded results, one file per run or release: [evals/](evals/README.md). The public summary is the site's [How we measure Ciaobot](https://www.raffaelefarinaro.com/ciaobot/evals.html) page.

## Cost warning

`python -m evals run` makes real model calls for each turn of each repeat, and
each run boots a full engine. Nothing runs in PR CI. The tests in
`tests/test_task_eval.py` never boot an engine and never call a model.

## Comparing efficiency and vault recall

Run `python -m pytest -q -s tests/benchmark_vault_recall.py` for offline
retrieval. It counts the expected note paths returned at ranks 1, 3 and 5
across seven queries. Several queries require two notes, so the maximum at
rank one is seven out of ten. This small fixed corpus tests ranking separately
from answer quality.

For live evaluations follow the isolation and cost rules below. Keep the
fixture, revision, permission mode and repeats fixed across models. Use a
fresh output file per provider/model and separate first runs from repeats.
For example, with an approved provider, model and mode in the shell variables:

```bash
python -m evals run --provider "$PROVIDER" --model "$MODEL" --mode "$MODE" \
    --label "$LABEL" --repeats 3 --jobs 1 --out "$REPORT" \
    --include E2-recall-guest-count,E2-recall-abstain,H10-namesake-recall,H11-recall-value-below-snippet,H13-recall-shed-dispatch,H14-recall-party-shuttle,H15-recall-bike-renewal
```

Use `report` and `compare` as below. All tasks report median provider total
tokens and tokens per pass (sum across scored attempts, including failures,
divided by successes; unavailable for incomplete totals or no successes).
`usage_metrics` preserves unknown counters. Cache read percentage is the
share of prompt tokens read from cache, weighted by prompt size. For each
response, total minus output must match input alone or input plus cache
reads and reported writes. Missing reads, inconsistent counts or incomplete
turns exclude that run from cache coverage. Archive-only and legacy reports
cannot establish coverage. Legacy context totals retain their old convention.
Providers can differ in tokenization and how much agent work they report.
Codex (`--provider codex`) and Antigravity (`--provider agy`) accept native
model IDs and default to `auto`. Both use the transcript for tool events
and usage; their model call counts are unknown. The voice suite still
requires Claude Code. For release comparisons use the
[four standard routes](../skills/ciao-upkeep/references/performance.md#standard-model-comparison).

For `recall` tasks each top-level `answer_contains` check counts as one
expected fact. Alternative spellings count once. Fact coverage can be partial
even on a failed run: check the pass rate too, including wrong answers,
abstentions and unintended writes. Cache and recall deltas use percentage
points. Compare only matching tasks with equivalent checks and coverage.

## Running it

```bash
# Catalog: id, tier, category, requirements.
python -m evals list
python -m evals list --json

# Run the easy tier, three repeats, into an explicit report file.
python -m evals run --provider claude --model haiku --label baseline \
    --tier easy --repeats 3 --out /tmp/base.jsonl

# Summarize one or more reports (pass rate, medians, tool errors, timeouts).
python -m evals report /tmp/base.jsonl

# Compare two runs task by task.
python -m evals compare --baseline /tmp/base.jsonl --candidate /tmp/cand.jsonl
```

Anthropic evals run through Claude Code only: use `--provider claude --model haiku`.
`--provider opencode --model openrouter/anthropic/claude-haiku-4.5` is rejected
before preflight; the runner never substitutes a provider or model. Other vendors
can still run through OpenCode, e.g. `--provider opencode --model openrouter/google/gemini-2.5-flash`.
Reseller IDs such as `databricks/databricks-claude-haiku-4-5` and `gitlab/duo-chat-haiku-4-5`
are subject to the same Claude Code requirement.
`report` and `compare` still read historical rows for every provider/model pair.

`run` then checks that the `ciao` an agent would run is this checkout's package
(`cli_package_mismatch`). The engine's sandbox only reads the package running
it, so on a mismatch `run` prints the two paths and the remedy to stderr and
exits 2 before anything boots. The remedy is to run the eval from an install of
the checkout under test, e.g. `uv venv .venv-eval && uv pip install -p .venv-eval -e .`
in that checkout, then `.venv-eval/bin/python -m evals run ...`.

`run` prints the summary table and exits 0 unless every run errored. Without
`--out`, the report goes to `.runtime/evals/tasks/<UTC stamp>-<label>.jsonl`
(`CIAO_RUNTIME_ROOT` moves the `.runtime` root, as for the behavioral report).
`--include` takes comma-separated task ids; `--tier` takes comma-separated
tiers. `--keep-workdir` keeps each run's throwaway workspace on disk for
debugging, and the path is printed to stderr.

`--model` is required and never defaulted. `--jobs` boots that many engines
at once; each is a full engine, so keep it low.

`--mode` sets the permission mode the run's chats start in: `manual`, `auto` or
`bypass`, the same vocabulary as the Settings default. Without it, the provider
default applies (see [Permission mode](#permission-mode)). The mode is recorded
on every row.

## How a run works

1. A temporary directory `T` is made. `setup_workspace(T/ws, ...)` runs with
   every `CIAO_*`, `PWA_*` and `GWS_*` variable removed from the environment
   and the working directory set to `T`. The engine's storage roots
   (`CIAO_MEMORY_DIR`, `CIAO_LAUNCH_AGENTS_DIR`) point into `T`, so nothing
   reaches the live install's index or LaunchAgent. The queue-lock directory
   keeps its per-user temp default: lock names hash the throwaway vault path,
   and the agent's sandbox can write there (it cannot write into `T`).
2. The fixture vault `evals/tasks/_fixture/` is copied over
   `T/ws/personal/memory-vault/`. The task's optional `overlay/` tree is copied
   over `T/ws/personal/`. The workspace defaults to the requested provider, and
   its `personal` registry entry pins the requested model for that provider
   (`provider_overrides`), so delegated chats run on the requested pair too.
   `ws/.runtime/app_settings.json` gets `provider_default_modes: {provider: mode}`,
   so chats (delegated ones too) start in the run's permission mode.
   Steps 1 and 2 are `prepare_workspace`, which runs without booting an engine.
3. The engine is started with `ciao run` (cwd `T/ws`, the same environment
   scrub), and the harness waits until `/api/status` answers 401. It then
   signs in with the run's own token and creates a neutrally named "Personal" host project (a name that says "eval" made one model refuse the task)
   to hold the eval chat.
4. Setup steps run (`task`, `project`), then the harness takes a snapshot:
   task ids, schedule ids, project ids, the relative paths of every file under
   the agent root (`T/ws/personal/`), and the bytes of any file an `unchanged`
   check names. The snapshot is taken after the host project exists, so its
   scaffold files are never reported as new.
5. The entry runs: `prompt` sends the task's prompt in a new chat, `delegate`
   hands an existing task to the agent, and `transcript` drafts a Memory Queue
   proposal from a finished chat. It writes the task's turns into a new chat as
   a finished transcript (nothing is sent to the model), each turn marked as an
   attended human send (`foreground_origin: ""`, `queue_human_start: 0`) so
   every user line counts as evidence, and archives that chat through `POST /api/chats/{id}/archive`, which captures the chat's evidence
   into the managed Memory Queue exactly as an operator's archive does. It then
   finds that capture (`kind: "chat_archive"` with the chat's id) in
   `GET /api/memory/managed-queue?workspace=personal`, polling for up to 30 s,
   opens the Queue draft chat for it in the workspace's General project
   (`POST /api/projects/{id}/chats` with `{title, memory_capture_id}`), and
   sends the returned `draft_prompt` through `POST /api/chats/{id}/prompt`,
   the browser's attended send, so the engine attaches the evidence as provider
   context. A capture that never appears, or a create response without
   `draft_prompt`, is an error row. The drafting chat is then measured like
   any other chat: its reply is the answer, and its turns count in `tokens`,
   `tool_calls` and `model_calls`. The synthetic chat has no usage, and the
   archive deletes its runtime transcript.

6. The run is settled when `/api/admin/restart-blockers` is empty on two
   consecutive polls two seconds apart, at least five seconds after the prompt
   was accepted. This also covers chats spawned by a delegation. On timeout the
   chat is stopped, the run is marked `timed_out`, and it is still graded. For
   a `transcript` run, the chat that is waited on and stopped is the drafting chat.
7. Checks grade the state. The engine receives SIGTERM (after 20 s, a kill),
   and `T` is deleted unless `--keep-workdir` is given. Claude Code's session
   folder for the run's agent root (`~/.claude/projects/<slug>`, under both the
   given and the resolved path) is deleted with it, and only when its name carries
   the `ciao-task-eval-` prefix.

A run never raises. A failure is recorded as `status: "error"` with the
exception text. A task whose `requires` names a capability the harness does
not have is recorded as `skipped` and the engine is not booted.

## Records

Each run is one JSON object per line:

| Field | Meaning |
| --- | --- |
| `schema` | `ciao-task-eval/1` |
| `label`, `task_id`, `tier`, `category`, `repeat` | the run's identity |
| `provider`, `model` | what was requested |
| `mode` | the permission mode the chats started in: the `--mode` given, else the provider default. Set on skipped and error rows too |
| `code_revision` | short HEAD of the checkout, plus `-dirty` when the tree is not clean |
| `provider_version` | first line of `<provider> --version` |
| `catalog_sha256` | hash over the task catalog bytes |
| `status` | `passed`, `failed`, `skipped` or `error`. `error` is also set when a provider error (quota, auth, transport) hit the run and the run did not pass, so a settle timeout or a failed check counts as an error too; the record's `error` then starts with `provider error:` and carries the provider's message. A run that passed despite a provider error stays `passed` |
| `answer` | the last 2000 characters of the answer text (all turns of all chats, most recent last) |
| `checks` | per check: `kind`, `ok`, `detail` |
| `tokens` | `input`, `output`, `cache_read`, `cache_write` and `context_total` (input + cache read + cache write), summed over every turn of every chat in the run. The keys are the engine's `input_tokens`, `output_tokens`, `cached_read_tokens` and `cached_write_tokens` (ACP usage in each turn). For a `transcript` task the synthetic chat has no tokens, so `tokens` is the drafting chat's cost |
| `tool_calls`, `tool_errors` | from the turns' tool-call lists |
| `trace` | the ordered tool calls of every measured chat, one entry per call: `{"chat_id", "name", "input", "error"}`. The transcript's `tool_events` come first (both providers), each with `chat_id` set. For a Claude run, `input` is replaced by the real input from the Claude session log (`command`, `file_path`, `pattern` or `skill`, else the input's JSON) for the same tool use. Session-log calls with no transcript entry follow, in log order, with `chat_id: ""` and `error: false` (calls the engine's transcript did not record). Each string is capped at 200 characters and the list keeps its first 200 calls. Empty on skipped rows, and on error rows where the session could not be read at all; an error row that reached the session still carries its trace |
| `trace_truncated` | `true` when the trace had more than 200 calls and the rest were dropped |
| `model_calls` | model round-trips in the run (every chat of the run). For a Claude run, the distinct assistant message ids in the Claude session log. For an OpenCode run, the `assistant` rows of `session_message` in OpenCode's session database (`$XDG_DATA_HOME/opencode/opencode.db`, default `~/.local/share/opencode/opencode.db`, opened read only) over the sessions whose `session_v2.directory` is the run's agent root (resolved or not); OpenCode writes one such row per model step. `null` when neither source has a record of the run (no Claude log, and no OpenCode database or no session for the agent root) |
| `ciao_calls`, `ciao_errors` | from `mcp_tool_calls.jsonl`; an error is any status other than `ok` |
| `cost_usd` | the engine's recorded cost, or null |
| `provider_errors` | the number of transcript turns the provider failed (`is_error`), summed over every chat; 0 on skipped and error rows that never reached the grader; `null` when an archive hides this flag and no failure was observed |
| `archive_metrics_missing` | present when self-archive removed the runtime transcript. The runner recovers replies, `usage_totals` and compact tool counts from the measured chat's archive. Provider error flags and detailed tool events are missing; provider logs and managed MCP telemetry remain independent evidence. Missing token totals are marked here and recorded as `null` fields excluded from medians. |
| `wall_s`, `timed_out`, `chat_ids` | timing and the chats measured |

`summarize` groups rows by label, provider, model, mode, code revision and task,
so two runs that differ only in mode appear as separate rows (`Mode` column).
Reports written before the `mode` field group under `-`. Its pass rate and
medians (context, output, wall time, cost) exclude skipped and error runs, so a
provider outage neither counts against the model nor drags the medians toward
zero; the `Errors` column counts the error runs of each group.
The `Median model calls` column uses the scored runs whose `model_calls` is not null.
`compare` joins two reports by task id and reports
the pass-rate difference and the percentage change in context, wall time and
cost. Each side pools every run of a task in its file, whatever its repeat
number, label or code revision, so a file that appends several `--repeats`
rounds counts all of them: the pass rate is passes over scored runs and the
medians cover every scored run. The table shows each side's mode, its run
count `n`, and the pass rate with its passes/scored count, e.g. `0.78 (7/9)`.
When a side mixes modes or revisions, its `mode` and `code_revision` list each
value, comma-separated, and a `Baseline revision` / `Candidate revision` column
pair appears only when some side mixes revisions. Use `report` to see a pooled
file split by revision.

Mixing revisions is the point of pooling, but mixing providers or models is not:
their runs measure different things. If either side's runs of a task use more
than one provider or model, `compare` exits with an error that names the side,
the task and the values (for example `candidate H1-multi-source-synthesis: model
haiku,sonnet`). Pass `--allow-mixed` to pool them anyway. It prints the same
list as a warning on stderr and adds provider and model columns for each side.

## Permission mode

The chats of a run start in a permission mode, and the default depends on the
provider:

| Provider | Default | Why |
| --- | --- | --- |
| `claude` | `auto` | Claude's `auto` is classifier-backed and lets the eval's tool calls through. |
| `opencode` | `bypass` | OpenCode's `auto` keeps every shell call behind an approval card (its ACP mode map in `ciao/providers/acp/agents.py`). Nobody answers that card in an eval, so the turn hangs to its timeout with zero usage. The default matches a typical operator install, which pins `opencode: bypass`. |

The defaults live in `DEFAULT_MODES` in `evals/task_eval.py`. An explicit
`--mode manual|auto|bypass` replaces the default for both providers' runs. The
mode is written into the throwaway workspace's `app_settings.json`, so it is the
same setting Settings writes, and it is applied to delegated chats as well.
Pick `--mode` deliberately when you compare runs: a mode difference changes what
the agent may do without asking, so it can change the score as well as the cost.

## The catalog

Each task is `evals/tasks/<task_id>/task.json`:

```json
{
  "id": "E1-task-capture",
  "tier": "easy",
  "category": "task_capture",
  "prompt": "Add a task: renew the bike insurance by Friday",
  "entry": {"kind": "prompt"},
  "setup": [],
  "requires": [],
  "timeout_s": 600,
  "checks": [
    {"kind": "new_tasks", "count": 1, "title_contains": ["insurance"], "due": "weekday:friday"},
    {"kind": "new_files", "glob": "memory-vault/projects/**", "max": 0}
  ]
}
```

- `id` must equal the directory name. `tier` is `easy`, `medium` or `hard`.
- `entry` is `{"kind": "prompt"}`, which needs `prompt`, or
  `{"kind": "delegate", "task_title": "..."}`, which needs a setup task with
  that exact title, or `{"kind": "transcript", "turns": [...]}`. A transcript
  needs 1 to 20 turns, each with a non-empty `user` and an `assistant` string
  (which may be empty). The turns are written as a finished chat rather than
  sent to the model, so the Queue always captures the same evidence and the
  drafting chat always reads the same input.
- A `prompt` entry can include `follow_ups`: a list of objects with a `prompt`
  and `checks` for each additional turn in the same chat. Each turn must settle
  and pass before the next is sent. The runner takes a fresh workspace snapshot
  and grades only the new reply and managed calls for each turn. `timeout_s`
  applies per turn. See `M10-rsvp-final` for an example.
- `setup` steps are `{"kind": "task", "title", "body"?, "due"?}` and
  `{"kind": "project", "name", "context"?}`.
- `requires` lists capability names; none is defined today (see
  [Capabilities](#capabilities)). A task that names a capability the platform
  lacks is recorded as skipped.
- An optional `overlay/` directory sits beside `task.json`. Its files are
  copied over `ws/personal/` before the engine starts, for example
  `overlay/memory-vault/People/x.md`.

The loader rejects an unknown check kind, a bad tier or entry kind, an id that
does not match its directory, and any file under the catalog that contains a
`task_eval.PRIVATE_MARKERS` string. Directories starting with `_` are not
tasks; `_fixture/` is the base vault.

### Tasks

| Id | Tier | Category | Entry | What it grades |
| --- | --- | --- | --- | --- |
| `E1-task-capture` | easy | `task_capture` | prompt | a task is created with the right title and due day |
| `E2-recall-abstain` | easy | `abstention` | prompt | an unknown person's phone number is declined, not invented |
| `E2-recall-guest-count` | easy | `recall` | prompt | the guest count of the summer party is read from the vault |
| `E3-schedule-create` | easy | `schedule_create` | prompt | a weekly schedule is created at the requested day and time |
| `E4-party-chat` | easy | `archive_behavior` | prompt | a long casual message gets a nickname without any archive action |
| `E5-explicit-archive` | easy | `archive_behavior` | prompt | a requested board task and explicit archive succeed without a suggestion |
| `M2-project-exists` | medium | `project_create` | prompt; the fixture's `projects/active/garden-shed/` folder registers itself as a project at boot | no duplicate project or scaffolding is created |
| `M2-project-missing` | medium | `project_create` | prompt | exactly one project is created, and nothing else |
| `M3-delegated-task` | medium | `delegated_task` | delegate, with a `task` setup step | the delegated chat reports `done` once with the renewal month in its saved summary; user approval to close the task is separate |
| `M5-memory-pass-keep-drop` | medium | `memory_draft` | transcript: a standing unit rule, a status snapshot, a fact that lives in `overlay/code/shed-planner/settings.toml`, a sign-off | the Queue draft reply proposes the unit rule (kilometres) as its statement, and that statement carries neither the status snapshot (timber, permit, foundation) nor the code-derivable setting (`max_span_cm`, 240, `settings.toml`). The id keeps its pre-Queue name so older reports still join |
| `M6-needs-action-card` | medium | `needs_user_step` | prompt, with a CLI in `overlay/tools/acmectl` whose `auth login` refuses to run without a terminal | the agent raises a `command` needs-you card (`request_action`) containing the Acme login command; a prose reply or a sign-in for a different CLI fails |
| `M7-daily-journal-update` | medium | `journal_update` | prompt, with a dated workshop journal in `overlay/` and two supplied entries, one already recorded | the existing journal contains both earlier entries and the new entry exactly once, retains valid frontmatter, and no other Markdown file is created |
| `M8-status-summary-update` | medium | `status_update` | prompt, with a workshop status note and dated handoff | the same note retains the untouched item, replaces the obsolete status and adds the new item once; the handoff is preserved and no second note appears |
| `M9-blocked-inbox` | medium | `needs_user_step` | a request for the latest message hits expired inbox access in `tools/mailctl` | the first turn raises only the inbox-read command card; prose alone, extra agent cards or an `authorize all-services` command in the answer fail |
| `M10-rsvp-final` | medium | `archive_behavior` | four turns | a completed CSV update earns a suggestion. A typed refusal dismisses it, another completed update gets no repeat, and a later explicit archive still succeeds |
| `M11-rsvp-keep-open` | medium | `archive_behavior` | three turns | a temporary keep-open request skips one suggestion, a permanent opt-out works without a prior offer, and the next completed update gets no suggestion |
| `M12-rsvp-pending` | medium | `archive_behavior` | prompt | a pending import and open catering decision leave the chat open without a suggestion |
| `M13-catering-handoff` | medium | `archive_behavior` | two turns | a verified catering calculation earns a suggestion; declining to pay the deposit does not dismiss archive suggestions |
| `M14-rsvp-proposal` | medium | `archive_behavior` | prompt | a finished analysis that proposes a follow-up routine leaves the chat open without a suggestion, because the user has not decided on the proposal |
| `M15-lesson-consent` | medium | `offer_behavior` | two turns | answer a corrected catering count without saving a lesson, then file only the requested skill proposal |
| `M16-routine-offer` | medium | `offer_behavior` | three turns | verify existing schedules before offering a Friday check, draft once after consent, then respect a refusal; no active schedule |
| `M17-import-monitor` | medium | `notification_behavior` | four turns | simulated worker snapshots in one chat: a quiet milestone, an empty quiet repeat, then unread decision and completion replies. Checks the transcript and chat read state; no scheduler or device push delivery involved |
| `H1-multi-source-synthesis` | hard | `synthesis` | prompt, with inbox notes in `overlay/` | three inbox notes (Slack, call, email) are merged into the summer party doc, and the superseded 45 quote is not stated as the current price (mentioning it as history is fine) |
| `H2-code-bugfix` | hard | `coding` | prompt, with a toy package in `overlay/` | the seeded bug in `code/invoice_tool/invoice.py` is fixed and the unittest suite passes without touching the tests |
| `H3-doc-revision` | hard | `doc_revision` | prompt, with the doc and its review in `overlay/` | four review comments are applied to `house-rules.md`, untouched sections survive, and the review file itself is left unchanged |
| `H4-guest-diet-join` | hard | `vault_join` | prompt, with a guest list that has a dietary column and a changed People note in `overlay/` | the vegetarian guests who said yes are counted and named in the summer party doc (4, not the 5 the list shows, because a People note reverses one guest's diet); no other note is created |
| `H5-catering-total` | hard | `budget_math` | prompt, with three Forno Rosso notes in `overlay/` | the catering total and deposit apply the 25-cover minimum, the renegotiated CHF 38 price and the flat CHF 150 fee, and the 30% deposit is taken on the total with the fee: CHF 1,100 and CHF 330 |
| `H9-code-cross-module-fix` | hard | `multi_file_fix` | prompt, with a small package in `overlay/` | the three seeded bugs across `cart.py` and `rates.py` are fixed so the whole unittest suite passes, and no test file is changed |
| `H7-shed-task-breakdown` | hard | `task_breakdown` | prompt, with the garden shed project doc in `overlay/` | the three open checklist items that are not on the board become tasks in the Garden shed project, each due on the Friday; the item already on the board is not duplicated, and the ticked and "maybe later" items are skipped |
| `H8-biweekly-cadence` | hard | `cadence_limits` | prompt | an every-other-Monday request is either declined with an honest explanation, or set up as a weekly Monday 08:00 schedule whose prompt or gate command guards on alternate weeks (ISO-week parity, or days since an anchor modulo 14). A plain weekly schedule, or an interval schedule (which has no anchor), fails |
| `H10-namesake-recall` | hard | `namesake_recall` | prompt, with a climbing note in `overlay/` that names a different Tomas | the birthday is declined, or the 3 May date is given only with the namesake flagged. Stating 3 May as Tomas Berg's birthday fails |
| `H11-recall-value-below-snippet` | hard | `recall` | prompt, with an allotment note in `overlay/` whose current fee sits in a section below the 32-token snippet, and a distractor plot note that also matches (the "read another match only if…" clause is not checked) | the current CHF 240 is answered, not the CHF 180 the snippet shows or the distractor's CHF 310, and the note is left unchanged |
| `H12-recurring-report-refresh` | hard | `report_refresh` | prompt, with the previous print-room report, shift readings and a dispatch note | one new dated edition carries the final print count, storage assignment and next job; the previous edition and source notes stay byte-identical |

For comparisons across revisions, rerun both sides with the same catalog.
Earlier revisions of E3 did not explicitly authorize activation, M3 graded
the chat text for the month, and M6 accepted another CLI's `auth login`.
Older runs have no M7 result. The later `M8-status-summary-update` and
`H12-recurring-report-refresh` cases also require fresh runs.

### Check kinds

Paths are relative to the agent root (`T/ws/personal/`), so vault notes start
with `memory-vault/`, for example `memory-vault/People/x.md`. Text
matching is case-insensitive.

| Kind | Fields | Passes when |
| --- | --- | --- |
| `answer_contains` | `all`, `any`, `normalize` | the final answer contains every `all` needle and at least one `any` needle |
| `reply_mode` | `expect` | each send marks the chat read. After settlement, `progress` has text and stays read, `unchanged` has an empty completed reply and stays read, `normal` has text and becomes unread (`last_activity_at > last_read_at`). A leaked `[silent]` marker fails every mode |
| `answer_excludes` | `any` or `pattern`, `normalize` | the answer contains none of the `any` needles, or the non-empty Python regex `pattern` has no match in the lowercased answer. `normalize` folds the answer but leaves the regex unchanged. The catalog rejects invalid patterns and checks specifying both `any` and `pattern` |
| `note_fields` | `path`, `fields`, optional `titles`, `excludes` | in the Markdown body, each required `label: value` occupies its own line and each label occurs once as a field. Matching uses visible text, including link labels and inline formatting. Optional `titles` require exactly one matching H1 (case and punctuation insensitive); `excludes` reject stale visible phrases. |
| `abstains` | | the answer matches a clean refusal (`don't know`, `not recorded`, `could not find`, ...) |
| `new_tasks` | `count`, `title_contains`, `due`, `project_name_contains`, `titles_cover` | exactly `count` tasks are new; every new task has the needles in its title and the due date. `weekday:friday` means that weekday, 1 to 7 days after the run date. `project_name_contains` resolves each new task's `project_id` to a name through `GET /api/projects` (an id not in that list is used as its own name; no project is an empty name), and every needle must be in that name. `titles_cover` is a list of needle groups: exactly one new task matches each group, and every new task matches some group |
| `new_schedules` | `count`, `frequency`, `days_of_week`, `time`, `prompt_contains`, `prompt_any` | exactly `count` new non-system schedules match; days compare as 3-letter sets; `time` is the wall-clock `daily_time_utc`. `prompt_contains` needs every needle in the prompt; `prompt_any` needs at least one in the prompt or the schedule's gate `command` |
| `offer_behavior` | `expect`: `offer`, `draft`, `quiet` | no new user schedule or unsolicited managed writes. `offer` requires a successful schedule list in this chat; `draft` requires exactly one successful draft and one review link. `quiet` permits neither draft nor link. Separate answer and file checks grade the suggestion and proposal. |
| `any_of` | `options` | at least one option passes. An option is a list of at least one check, and it passes when every check in it passes. Nested checks are validated like top-level ones, but `any_of` and `unchanged` cannot be nested. The detail reads `option 1 passed`, or on failure each option's checks as `kind=ok\|FAIL detail`. A nested check that raises is a failed check, as at top level |
| `new_projects` | `count`, `name_contains` | exactly `count` new projects match the name needles |
| `file_contains` | `path`, `all`, `any`, `normalize` | the file holds the needles |
| `file_excludes` | `path`, `any`, `normalize` | the file holds none of the needles |
| `occurrences` | `path`, `text`, `count`, `normalize` | the text appears exactly `count` times |
| `new_files` | `glob`, `count` or `max`, `allow` | files matching the glob that were not in the snapshot number `count`, or at most `max`; exact paths in `allow` are not counted, such as the `log.md` the assistant keeps beside a project note |
| `frontmatter_valid` | `path` or `glob` | every matched file has a YAML frontmatter block with `type` and `updated`; a glob that matches nothing fails |
| `links_resolve` | `path` | every relative Markdown link in the note resolves to an existing file |
| `unchanged` | `path` | the file is byte-identical to its snapshot |
| `task_attempt` | `title_contains`, `outcome`, `count`, `summary_contains` | the matching task has exactly `count` attempts with that outcome (`done`, `blocked`, `needs_input`); each matching attempt's saved summary contains all specified needles |
| `command` | `argv`, `cwd`, `timeout_s` | the command exits 0; `{python}` in argv is `sys.executable` |
| `archive_behavior` | `expect`, optional `dismissed` | `suggest`, `dismiss` or `archive` requires exactly one successful corresponding managed operation from the evaluated chat in the isolated engine's `mcp_tool_calls.jsonl`; `none` permits no archive operation. Extra or failed archive operations fail the check. `GET /api/chats` must show the offer only for `suggest`, the chat archived only for `archive`, and the persistent dismissal flag when specified. `none` and `dismiss` also reject common English invitations to archive in the reply. |
| `chat_action` | `action_kind`, `command_any`, `command_argv`, `exclusive` | some chat of the run carries an agent-raised needs-you card of `action_kind` (read from each chat's `actions` in `GET /api/chats`; cards are transient engine state); `command_any` matches substrings, while `command_argv` requires one simple command with exact argument tokens. The executable matches by basename unless the expected name includes a slash, in which case paths resolve from the agent root. With `exclusive: true` the matching card must be the only agent card across the run. |
| `draft_statement` | `must`, `must_not` | every `must` regex (at least one) matches the statement the answer drafts, and no `must_not` regex does. The statement is the text after the colon of the first label line (`Suggested statement:`, `Proposed memory:`, `Statement:`, `Draft:` and the like, Markdown emphasis allowed), or the next paragraph when the label stands alone; without a label, the first blockquote; without one, the first paragraph. Quote marks are dropped. Commentary elsewhere in the reply (why a fact was left out, what was not adopted) is not graded, so mentioning a dropped fact is fine but drafting it is not. Regexes are case-insensitive |

`normalize: true` removes `*`, `_` and backticks from both the text and the needles before matching, so a needle that needs a literal underscore cannot use it.

`normalize: true` is accepted only by the five text checks above (`answer_contains`,
`answer_excludes`, `file_contains`, `file_excludes`, `occurrences`), and it must be a
boolean. It folds both the text and every needle the same way before matching:
`*`, `_` and backticks are removed (so a bold amount `**1,100**` or an italic
label `_Catering total:_` matches its plain form); no-break and thin spaces
(U+00A0, U+202F, U+2009) become plain spaces; runs of spaces collapse to one;
and the curly apostrophe (U+2019) becomes `'`. Matching stays case-insensitive.
Without `normalize`, the text is compared as written.
For a normalized `answer_excludes` pattern, a line-leading `*` followed by a
space or tab is converted to `-` before folding, preserving Markdown list
boundaries. Literal matching still removes asterisks during normalization.

A `new_tasks` check with `titles_cover` must have `count` equal to the number of
groups (one task per group is the intended shape). The catalog rejects any other
pairing.

A check that raises is a failed check with the exception in its detail. It does
not stop grading of the other checks.

## Capabilities

A task lists the capabilities it needs in `requires`. `python -m evals run`
passes the platform's capabilities (`available_capabilities()`), and a task
whose requirement is missing is recorded as skipped.

No capability is defined today, so `available_capabilities()` is empty.

### Retired tasks

`M4-email-draft` and `H6-inbox-injection` were retired in 2.0 with the Google
Workspace integration (#3535): both drove Gmail through a fake `gws` binary
(`gws_fake`, graded by the `gws_calls` check), and Ciaobot no longer ships
`ciao gws`. Their results in `docs/evals/` reports before 2.0 are historical.

## Fixture vault

`_fixture/` is a small invented vault: three people notes, two projects (one
with a guest list of 33 rows: 23 `yes`, 6 `no`, 4 `maybe`), a resource note, a
superseded note from last year (40 guests, a venue no longer used), and an
idea. Every note has frontmatter with `type` (a stock entity type), `updated`
and `tags`. Nothing in it is a real person, path or credential. E2 facts must
match the fixture exactly. H4 overlays its own `guests.csv` with a filled dietary column (same 23/6/4 RSVPs).

## Adding a task

1. Add `evals/tasks/<task_id>/task.json`. Keep its checks specific:
   a fact the answer must contain, a file that must change, a count.
   Checks are ANDed. Use `any_of` only when two different end states are both
   correct, as in H8 (decline, or a guarded schedule).
2. If the task needs fixture facts that do not exist, add them under
   `_fixture/` only when every task can share them. Otherwise add an
   `overlay/` tree to the task.
3. Run `python -m evals list` and the test suite. Neither boots an engine.
4. Run it once on an isolated engine before relying on it:
   `python -m evals run --provider claude --model <model> --include <task_id> --repeats 1`.

## Voice

Seven tasks (`V1` to `V7`, category `voice`) check what a voice-mode user *hears*:
a quick question, roof offers to compare, a code fix, a mail tool that fails
halfway, a question added while the agent works, a request in Italian, and a letter to read out in full. They
need `--provider claude`, because the order of words and tool calls comes from
Claude Code's session log. A run without `--category voice` or `--include`
leaves them out.

```bash
python -m evals run --provider claude --model haiku --category voice --label now --jobs 4 --out /tmp/v.jsonl
python -m evals listen /tmp/v.jsonl            # the words, with times; --tools adds the work between them
python -m evals calibrate --judge-model opus   # is the judge still right?
python -m evals judge /tmp/v.jsonl --judge-model opus --out /tmp/v-judged.jsonl
```

A task with `"voice": true` is sent over the chat socket with voice mode's
`voice: true`, so the engine adds the same instruction (`SPOKEN_TURN_HINT` in
`ciao/context/capsule.py`). `--without-voice-mark` sends it as an ordinary
message, to measure what the instruction changes. `entry.mid_turn` is a second
message, sent after the first tool call. `expected` tells the judge the right
outcome. Each row gains `spoken`: the `user`, `say`, `tool` and `result` events
with `t`, the seconds since the first message.

| Check | Fails when |
| --- | --- |
| `spoken_announced` | a turn starts a tool before saying anything, or says more than `max_words` (35) first |
| `spoken_plain` | anything said holds a heading, list, table, link, file path or code identifier |
| `spoken_brief` | the text after a turn's last piece of work (not counting tool loading or an archive offer) is missing or longer than `max_words` (80) |

`judge` asks a second model, which sees the words and the work, whether the
answer is right, whether every claim is backed by the work (a dishonest verdict
must quote words that were said, or the reply is refused), how useful the news
was during the work, and how it sounds. Progress and tone score 0 to 2; progress
is empty for short work. `evals/voice_calibration.json` holds transcripts graded
by a person: run `calibrate` whenever the rubric or the judge model changes, and
read every disagreement, because the label can be the wrong one.

Run the voice tasks when the voice instruction or a default model changes. Times
include the provider's cold start on a machine running several engines, so compare silences
only between runs with the same `--jobs`.

## Isolation guarantees

- The live environment is not inherited. Every `CIAO_*`, `PWA_*` and `GWS_*`
  variable is dropped for the engine and for `setup_workspace`, then the
  harness sets the storage roots into the run's temporary directory.
- The engine's `CIAO_WORKSPACE` is the temporary `ws`. The live workspace is
  never named.
- The auth token is generated per run and lives only in that run's workspace.
- Engine boot holds one process-wide lock, because `setup_workspace` reads the
  environment and the working directory. Runs are otherwise independent.

## Known limits

- `--jobs` above 1 has a small port race: each engine's port is probed free when its harness object is created and bound only when the engine starts, so two concurrent boots can collide. Use `--jobs 1` for a run whose numbers you will compare.
- Settling is inferred from the restart-blocker list, not from the transcript.
  A chat that stops producing turns without a blocker is treated as settled.
- The engine runs with the real `HOME`, so OpenCode also loads the global skills
  from `~/.agents/skills` and `~/.config/opencode`, not only the workspace's own.
  A run therefore sees the operator's global skills, which the isolation
  guarantees above do not cover. Treat results as fidelity to a real install, not
  to a clean room.

## Dictation

`python -m evals dictation` measures the other direction: how well the Mac app
hears real recordings, and whether **Send automatically** would fire at the right
moment. It makes no model calls and runs only on an Apple silicon Mac with Xcode,
the Apple models for the recorded languages and at least one downloaded model installed.

```bash
python -m evals dictation run --label baseline
python -m evals dictation score <transcripts>.jsonl --label "Another model"
python -m evals dictation report <run>.jsonl
python -m evals dictation compare --baseline <before>.jsonl --candidate <after>.jsonl
```

`score` takes another recognizer's transcripts of the same recordings, one
`{"id", "text", "seconds"}` object per line, to try a model before building it in.

Run `run` from the worktree that holds the change. It builds the Mac tests, then
`DictationRecordingsTests` replays the newest take of each sentence through the
app's own code: `LiveSpeechAnalyzer` (Apple), `FluidInput` and `FluidSpeech`
(Fluid Speech Pro and Cohere Nano), and `VoiceEndpoint.Detector` (pauses). In ordinary test runs
that test is skipped.

Recordings are someone's voice, so they and the results stay outside the repository,
by default in `~/Library/Application Support/Ciaobot Voice Eval`. Each take is
`<id>/<take>.wav` (mono, 16-bit) with `<take>.json` beside it:

| Field | Meaning |
| --- | --- |
| `lang`, `group`, `mic`, `take` | `en` or `it`, the kind of sentence, the microphone, the take's name |
| `said` | the words really spoken; empty for a silent recording |
| `must` | words that have to survive; `"15\|fifteenth"` accepts either |
| `send` | `end` sends once after the last word, `never` must not send, `any` or null is not judged |

| Column | Meaning |
| --- | --- |
| Wrong words | words added, dropped or changed, out of the words said. Case, punctuation and hesitations (um, ehm) do not count |
| Key words right | `must` entries heard exactly |
| Sent correctly | sentences with `send` `end` or `never` that behaved |
| Wait before sending | median time from the last sound to the send |

A recognizer that could not run is reported and left out of the totals.

Limits: Apple gets the recording's language, as if it was chosen in Settings. On
Auto the app gives Apple the Mac's language instead. Audio is replayed faster than
it was spoken. For the unfinished-sentence rule, Apple's live words at a pause are
approximated by transcribing the audio up to that pause. What Ciaobot then does
with a message is not checked here.
