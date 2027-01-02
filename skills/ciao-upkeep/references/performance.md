# Release performance comparison

For each cut and refresh, record the candidate SHA, previous release tag and
last reviewed SHA. Use the same machine, power mode, runtime versions and
fixtures. Avoid competing builds. Run the same benchmark on both revisions
in isolated checkouts; copy only the benchmark into a disposable older
checkout when needed. Keep the original release baseline across refreshes.

1. **Catalog.** From each repository root run
   `PYTHONPATH=$PWD .venv/bin/python -m pytest -q -s tests/benchmark_chat_catalog.py`.
   This exercises 2,000 synthetic local sessions across 40 projects, with 40
   active chats. It checks identical output across 30 warm reads. Report full
   catalog and active row construction separately. Neither includes HTTP,
   archive eligibility, network transfer or rendering.
2. **Engine and search.** Follow `AGENTS.md` isolation rules. Measure five
   fresh process launches to `overall_ready` on an empty disposable workspace.
   After 10 s settling, sample engine RSS and CPU for 30 s. Keep provider
   processes separate. On the same synthetic vault, measure 20 warm searches
   each for common, rare and absent terms; check result counts.
3. **Browser.** Run `npm run check:bundle` in `web`. Follow the browser QA
   checklist using the production build and synthetic fixture on the same
   machine. Time navigation to visible Home chat rows and to a populated
   direct chat with composer ready. Separate first load and five repeat
   loads. Check desktop and phone widths, open a reply duration, refresh the
   history and verify its values. Check a visible live reply for the local
   frame estimate; replay must never invent a local sample.
4. **Turn timing.** Verify the synthetic prompt, overlapping tool, stopped
   turn and replay cases with
   `python -m pytest -q tests/test_chat_streaming_boundary.py tests/test_chat_stop_force_close.py tests/test_ws_chat_send.py`.
   After installation, use authorized, workspace-scoped chat metadata only.
   Compare equal windows split by installed build, provider, model and similar
   output lengths. Separate tool use and cold/warm sessions only where known.
   Report coverage and median for each available `turn_timing` field defined
   in `PWA_API.md`. Memory is inside context; the stream includes tool waits.
   First text may be progress. Never sum these times or infer pure model speed.
   Keep content, identifiers, paths and individual records out of reports.

5. **Agent efficiency and recall.** On each cut, refresh and new model
   evaluation, follow [the comparison procedure](../../../docs/TASK_EVAL.md#comparing-efficiency-and-vault-recall).
   Run offline retrieval and `tests/test_task_eval.py`. Compare matched task
   reports for token totals, tokens per pass, cache-read share and coverage,
   cost, tool errors, pass rate, facts found/expected and abstention. Use the
   same model for release comparisons and the same build for model comparisons.
   Keep cold and repeated runs separate. Use authorized live runs only;
   report missing model evidence explicitly. Investigate a lower cache share
   alongside actual token spend. Reject apparent savings from lower recall,
   incorrect answers or more failures. Add a synthetic regression case for
   each new failure pattern without changing the existing comparison set.
   Include the [standard model comparison](#standard-model-comparison).

Use one row per metric: `revision pair | environment | metric | n | baseline
median | candidate median | change | p95 (n ≥ 20) | decision`. Label unavailable
or incomparable checks and explain why. For fewer than ten live turns per
group, mark the result preliminary. Repeat a slowdown with alternating runs
on a quiet host. For a repeatable regression, identify the affected step and
record a fix, owner or explicit deferral before signing off. Do not raise a
budget merely to make a check pass. Update `docs/UPKEEP.md` only with actual
measurements; a missing check cannot count as a pass.

## Standard model comparison

Use all four routes for non-voice release evaluations. Run identical tasks
and repeats with an explicit common permission mode, one engine at a time.

| Label | Provider | Model |
| --- | --- | --- |
| DeepSeek Flash 1214 via Ollama Cloud | `opencode` | `ollama-cloud/deepseek-v4.1-flash:1214` |
| Terra via Codex | `codex` | `gpt-6.1-terra` |
| Terra via OpenCode | `opencode` | `openai/gpt-6.1-terra` |
| Strongest available Gemini via Antigravity | `agy` | `gemini-helium-xhigh` as of 2027-01-02 |

Keep the first three IDs pinned. At each cut and refresh check `agy models`
and Google's current model guidance. Select the strongest available Gemini
at its highest reasoning level; record the exact ID. When it changes, rerun
the previous Gemini on the same build if available to separate model and
engine effects. Verify all selections before running, record the actual
reasoning settings and flag mismatches between Terra routes. Mark unavailable
routes explicitly. Never silently substitute a model.
