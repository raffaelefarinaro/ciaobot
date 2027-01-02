---
name: ciao-upkeep
description: Keep Ciaobot current between releases — check every dependency and pin we install and whether its upstream is still alive, keep the stock skill catalog, ciao-capabilities and the marketing site in sync with the code, sweep doc rot (README, docs/CREDITS.md, docs/), look for newer or faster engines and models for voice and other native parts, scan OpenClaw and Hermes releases for features worth copying, check Storybook coverage and design consistency, translations on every surface and iOS/Android parity, measure whether new agent tools and care pay off in real use, and maintain the watchlist in docs/UPKEEP.md. Trigger on "keep ciao up to date", "check dependencies", "any updates", "check the site", "watchlist", "upkeep", "what did OpenClaw or Hermes ship", "is there a faster engine", "new model version", "storybook coverage", "is the design consistent", "missing translations", "Android and iOS parity", "are the new tools working", or after a feature ships that adds a user-facing capability.
---

# Ciaobot upkeep

> Contributor skill. The project picker reads it directly from the linked checkout. Keep it out of stock skills and workspace sync.

Run these checks between releases and whenever `/ciao-release` prepares a
candidate. For a refresh, use the release PR's reviewed SHA to identify
affected checks and retry outstanding ones. Run the full pass if the baseline
is missing. Report findings in the release PR and keep maintenance changes
on their own reviewed PRs against `develop`.

Two things to keep straight:

- **Check** — compare, report, file. Cheap, safe, repeatable.
- **Adopt** — change a pin, fix a doc, edit the site. A normal PR against
  `develop`, with the gates. Never bundled into a release.

Work on a branch off `develop`, preferably in a worktree (`AGENTS.md`).

## 0. Adapt this skill, then read the watchlist

The product changes every release, so this skill must change with it. Before
any check, compare it with what landed since the last release tag:

```bash
git diff --stat "$(git describe --tags --abbrev=0 --match 'v[0-9]*' origin/main)"..origin/develop
python3 scripts/upstream_pins.py --offline      # every engine, model and library pinned today
```

1. **New part** (engine, model, library, service, CLI): it must be discovered by
   `upstream_pins.py`, `upstream-health.py` or `dependency_updates.py`, and have a
   role in [references/components.md](references/components.md) if something
   else could do its job better. CI fails on an unread pin or a missing role.
2. **New feature or surface** (app, widget, language, page, store): find the
   section that checks it. If none does, add the check, not only the finding.
   Extend the tables in §7, the parity table and the release coverage columns.
3. **Removed or renamed**: delete its checks, rows and examples here.
4. **New agent behaviour** (tool, prompt rule, offer, care step, learning): add a
   row to [references/agentic.md](references/agentic.md) saying when it pays off
   and what shows it. If nothing records that, add the signal with the feature.
5. **Missed last time**: for each bug or stale claim found since the last pass
   that upkeep should have caught, add the check that would have caught it.

Prefer a script that discovers over a list someone must remember. Keep this
file short: replace text, do not append history. Ship these edits on the same
`develop` PR as the upkeep results, and merge it before the release is cut. Say
in the report what changed here, or "no change needed" and why.

`docs/UPKEEP.md` is the working document: topics we keep an eye on over time,
with the last-checked date and the decision. **It is edited during ordinary
work**, not swept periodically — the moment you notice a topic worth watching,
add a row. `AGENTS.md` points at it so any agent working in this repo knows it
exists.

Read it before starting. Then pick the section below, run the check, and update
the `Last checked` column for what you actually looked at. A stale date on a
row you did not check is worse than no date.

## 1. Dependencies — everything we install

`scripts/dependency_updates.py::check_available_updates` reports updates for
**two files only**: `pyproject.toml` and `web/package.json`. It is correct for
what it covers, and it covers less than we install. `AUTO_UPDATE_KEYS` is
empty (since #3138 C2b nothing is auto-applied), so `--apply` during a release
bumps nothing; everything is report-only. Treat its output as one section of
this one.

```bash
env -u PYTHONPATH .venv/bin/python -c "
import pathlib, sys
sys.path.insert(0, 'scripts')
from dependency_updates import check_available_updates
for u in check_available_updates(pathlib.Path('$(pwd)')):
    flags = ('auto' if u.auto else 'manual', 'safe' if u.is_safe else 'major')
    print(f'{u.key:28} {u.ecosystem:7} {u.current:12} -> {u.latest:12} {\" \".join(flags)}')"
```

The full inventory — what is pinned where, and what the checker misses:

| Thing | Pinned in | Covered? |
|---|---|---|
| Python deps | `pyproject.toml` | yes — reported only |
| Frontend deps | `web/package.json` | yes — reported only |
| GitHub Actions, Android libraries, Rust crates, Swift packages, models, native downloads | found by `scripts/upstream_pins.py` | yes — reported only |
| Node floor | `.nvmrc` **and** `web/scripts/check-node.mjs` | **no** |
| Playwright | `web/` | **no** |
| ACP adapters (`claude-agent-acp`, `codex-acp`) | `ADAPTERS` in `ciao/adapter_install.py` **and** `ciao/stock/adapters/<name>/package*.json` | **no** |
| Paired Codex CLI install line | `CODEX_CLI_INSTALL` in `ciao/adapter_install.py` | **no** |
| Provider CLIs a release was tested with | `ciao/stock/provider-versions.json` | **no** |

The unchecked ones need their own check:

### Engines, models and native parts: newer, faster, better

Being current is not enough: a different engine can be faster. Two checks, on
**every** release cut and upkeep pass.

**1. Newer versions of what we use.**

```bash
python3 scripts/upstream_pins.py
```

It finds pins in the code rather than reading a list, compares each with
upstream, says whether a model's weights changed or only its docs, and lists
recent advisories and new models by the same authors. Exit 1 means a failed
lookup, an unread pin or a missing role. Fix those first. Read the commits
behind every `NEW` engine line for speed, memory and bug fixes. Check every
advisory against how we use the part; the version range alone does not decide.

**2. Better alternatives for the same job.** For each row of
[references/components.md](references/components.md), search for what appeared
since its `Compared` date: Hugging Face by task, release notes, independent
benchmarks and runtimes for Apple Silicon, iPhone and Android CPUs. Search the
role ("on-device streaming text to speech"), not only the current name. A
shortlisted candidate must:

- run offline on the platforms in that row, in every app language it must serve;
- have a licence that lets us ship it (weights and code are separate);
- beat the current part on that row's **Measure**.

Published speeds are claims. Before proposing a switch, run both parts on the
same device with the same input, and record device, build, input and numbers. If
the row has no baseline, measure the current part first. Report each candidate as
`try` (worth a measured prototype), `watch` (say what is missing) or `no` (why).
Never swap a part during a release. Update `Compared` only for a real search.

### Upstream health: is anyone still shipping it?

Everything above compares our pin with upstream's **latest** release. That
never asks how old the latest release is, so a dependency can go dormant while
its row reads "installed = latest". `gws` did exactly that: no release after
2026-03-31, and the 2026-11-11 check still recorded "0.22.5 installed = npm
latest = pinned". Run this on every upkeep pass:

```bash
python3 scripts/upstream-health.py        # --all to list every upstream
```

It reads the dependency list from the manifests (`pyproject.toml`,
`web/package.json`, the `ADAPTERS` pins and every GitHub project that
`upstream_pins.py` discovers, plus the CLIs in `EXTRA_GITHUB`), so a new dependency is covered without
editing it. A project whose latest release is older than 180 days, that the
registry marks deprecated or inactive, or whose repo is archived, gets an
activity check on its GitHub default branch:

- **slow**: substantive commits in the last 90 days. Alive, just releasing
  rarely. No action.
- **FLAG**: no substantive commits in 90 days (CI, chore, docs and bot commits
  do not count). Each FLAG needs a row in `docs/UPKEEP.md` with a decision:
  *feature-complete, keep* (say why that is safe), *replace* (name the
  replacement and file the issue), or *watch* (say what would change it).

A FLAG on something user-facing that Ciaobot wraps in its own code (as it did
`gws`) is the expensive kind: the wrapper, its skills and its Settings card all
age with it. Decide early.

### ACP adapters and provider CLIs

The engine uses the installed `claude` and `codex` through adapters, and
`opencode acp` and `agy acp` directly. So a pin can be current on
npm and still broken against the CLI people actually run. Check both sides
on every upkeep pass:

```bash
# Our pins against npm latest
grep -nE 'AdapterPin\(|CODEX_CLI_INSTALL' ciao/adapter_install.py
for p in @agentclientprotocol/claude-agent-acp @agentclientprotocol/codex-acp @openai/codex @anthropic-ai/claude-code @opencode/cli; do
  printf '%-40s %s\n' "$p" "$(npm view "$p" version 2>/dev/null)"; done
# The CLI range each pinned adapter is built against
grep -n '"@openai/codex":' ciao/stock/adapters/codex-acp/package-lock.json | head -1
# What a release recorded as tested, and what this machine runs
cat ciao/stock/provider-versions.json
claude --version; codex --version; opencode --version; agy --version
```

On each pass, check [OpenCode #73011](https://github.com/anomalyco/opencode/issues/73011)
and [#69553](https://github.com/anomalyco/opencode/pull/69553) against the latest
released CLI. Record the version, evidence and decision in the OpenCode ACP
session database locks row of `docs/UPKEEP.md`. If a fix ships:

1. Compare the affected and candidate versions in disposable homes with a
   loopback model. Start a second ACP server while the first streams. Exercise
   writes at dispatch and mid-turn. Verify both sessions resume with complete
   replies and each test tool runs exactly once.
2. Before adopting a shared service, open two managed chats in one workspace.
   Call `context` in each and again in the first after the second connects.
   Verify each retains its own chat identity and permissions. Keep private
   processes if isolation fails or cannot be verified.
3. Check whether ACP now reports a typed lock error. Prefer that signal when
   available, retain coverage for supported older CLIs, and verify unrelated
   `-32603` errors stay unclassified. Never replay a failed prompt automatically.

Then prove each installed adapter still opens a session against the
installed CLI. `references/acp-smoke.cjs` sends `initialize` and
`session/new` and prints the time, the model count and any error; exit 1 is
a failure. Pass the same CLI path the engine does:

```bash
A="$HOME/Library/Application Support/Ciaobot/adapters"   # the engine's adapter prefix on macOS
CLAUDE_CODE_EXECUTABLE="$(command -v claude)" node skills/ciao-upkeep/references/acp-smoke.cjs "$A/claude-agent-acp/node_modules/.bin/claude-agent-acp"
CODEX_PATH="$(command -v codex)" node skills/ciao-upkeep/references/acp-smoke.cjs "$A/codex-acp/node_modules/.bin/codex-acp"
```

A healthy adapter answers in a few seconds with a non-zero model count. To
judge a candidate bump, `npm install --omit=optional` it into a scratch folder
and smoke that bin the same way. Record each result in the adapter row of
`docs/UPKEEP.md`:

- **Behind npm**: bump on a branch. Change the `ADAPTERS` pin, regenerate the
  stock manifests (`npm install --package-lock-only --ignore-scripts
  --omit=optional` in `ciao/stock/adapters/<name>/`), move
  `CODEX_CLI_INSTALL` to the CLI version the new codex-acp lock resolves, and
  update `INTEGRATIONS.md` and `tests/test_adapter_install.py`.
- **Smoke fails**: find which side stalls before blaming the pin. Run the
  CLI on its own (`codex exec --skip-git-repo-check "reply OK" < /dev/null`
  under a time limit). If the CLI hangs too, it is the CLI or the machine:
  note it, and do not roll the pin back.
- **Installed CLI newer than the tested record**: say so in the report; the
  release runbook refreshes `provider-versions.json`.

**The Node floor is a paired edit and the failure is silent.** `.nvmrc` and
`SUPPORTED_RANGE` in `web/scripts/check-node.mjs` must move together. Below the
range, every jsdom-environment vitest file fails to start its worker — and
vitest still prints `Test Files N passed` for the files that *did* run. A green
suite that skipped a third of itself. When raising the floor, change both in
one commit and re-run `cd web && npm test` on the new version.

**Adopting an update is a normal PR, not a release step.** Bump it on a branch,
run the gates (`mypy ciao`, `pytest -n auto tests/`, `npm test`, `npm run
build`), and let the release carry it later. Never blanket-upgrade majors.

### Claude harness trim catalog

Run on every Claude Code CLI upgrade and on every upkeep run. A new CLI release
can add a built-in tool, a bundled skill or a `disable*` setting; each one costs
context in every chat or bypasses Ciaobot's schedules until it is classified in
`ciao/claude_trim.py`. There is no automatic inventory test: it went with the SDK
driver (#3138 C2b), so this check is by hand.

1. Inventory by hand. Read `claude --help` for the flags and compare the
   built-in tool and skill names the CLI reports at session start (the `tools`
   and `skills` lists in the adapter's init payload, which a live Claude chat
   shows) with the catalog in `ciao/claude_trim.py`. A name in neither
   `TRIM_OPTIONS` nor `KEPT_CLAUDE_TOOLS` is unclassified.
2. Classify each one in `ciao/claude_trim.py`:
   - It duplicates a PWA surface or bypasses Ciaobot (scheduling, notifications,
     settings writers): a `TrimOption` with `default_trimmed=True`, or
     `ALWAYS_DENIED_TOOLS` if it bypasses the scheduler and needs no switch.
   - It is useful but costs context: a `TrimOption` with `default_trimmed=False`.
   - It is core to how Ciaobot works: a `KEPT_CLAUDE_TOOLS` entry with a one-line reason.
3. New `disable*` settings, from the CLI the adapter drives (the `claude` on
   PATH, resolved through symlinks):
   `grep -aoE '"disable[A-Z][A-Za-z]+"' "$(readlink -f "$(command -v claude)")" | sort -u`.
   Compare against the setting options in the catalog plus the known-unoffered
   `disableBundledSkills`, `disableClaudeAiConnectors` and `disableAllHooks`. For
   any new key, decide whether to offer it, and record the decision in the UPKEEP row.
4. Stale entries: list catalog tool and skill names absent from the init payload
   and check the Claude Code changelog for removals. Delete removed ones (no shims).
5. Update the `Last checked` cell of the "Claude harness trim catalog" row in
   `docs/UPKEEP.md`.

## 2. Stock skills ↔ capabilities ↔ the marketing site

Run `pytest tests/test_stock_frontmatter.py tests/test_stock_package.py tests/test_terminal_guidance.py` and, in `web/`,
`npm test -- src/capabilities.test.ts`. They check the stock inventory,
reference index, CLI and managed actions, selected triggers, Settings names and documented routes.
Review the meaning and discoverability of the help separately.

**Stock skills** — `ciao/stock/skills/`. A new bundled skill that nobody adds
to the catalog is invisible to the two audiences that matter:

```bash
ls ciao/stock/skills/
```

For each one, check it appears in:

- `ciao/stock/skills/ciao-capabilities/` — the feature goes in the matching
  file under `references/` (the area table in `SKILL.md` says which: workspaces
  and chats, memory, automations, files, models and extensions, tasks, install
  and settings), and a new area gets a row in that table. Keep the `SKILL.md`
  index under 10 KB and its frontmatter `description` under 1,024 characters
  (`tests/test_stock_frontmatter.py` enforces both); add trigger keywords only
  for questions about the feature, not for actions another skill performs. A
  feature that is described but not triggerable does not get found.
- `site/builtin.html` — the stock table, with a link to its `SKILL.md`. Verify
  the links resolve rather than assuming:
  ```bash
  git grep -oh "stock/skills/[a-z0-9-]*/SKILL.md" -- site/ \
    | sed 's|stock/skills/||; s|/SKILL.md||' | sort -u \
    | while read -r s; do
        [ -f "ciao/stock/skills/$s/SKILL.md" ] && echo "OK   $s" || echo "DEAD $s"
      done
  ```
  And the reverse: a stock skill nobody links from the site.
- `site/companions.html` against the tools named under **Companion tools** in
  `ciao-capabilities/SKILL.md`, and `site/memory.html` against the step files in
  `ciao/stock/schedules.json`. Nothing tests either pair.
- Managed MCP discovery uses `OPERATIONS` in `ciao/mcp_server.py`.
  `tests/test_cli_docs_drift.py` checks the care prompt and step files
  against the operator parser. The control plane and its trust boundaries
  are documented in `docs/AGENT_CONTROL_PLANE.md`.

### Release coverage

Use one table in the upkeep report or release PR. Record the release tag,
reviewed head SHA and platform builds. Inspect `git log --first-parent --oneline <base>..<head>`
and `git diff --stat <base>..<head>` from the last release. Include direct
commits, renames, removals and changes to defaults. Cross-check the changelog
even if it is empty. Add one row per user-facing change; explain an empty range.

| Change / PR | Help and docs | PWA and Storybook | Mac | iOS | Android | Widgets, Share, Siri, tiles, permissions | Website and media | Changelog, GitHub and PR | App Store and Play | Language and layout review |
|---|---|---|---|---|---|---|---|---|---|---|

Use **Verified** with evidence, **N/A** with a reason, or **Deferred** with
explicit maintainer approval, scope and follow-up. Blank, failed or unverified
checks block the relevant release step. Split mixed results by surface or locale.
Link shared test results or screenshots once and cite them by ID. Record
unavailable devices and missing reviewers. Never infer approval from silence.

1. **Help and docs.** Trace an example question through the capability trigger,
   index and reference. Cite the implementation and matching instructions.
   Check README, integration and platform guides for affected commands,
   labels, defaults and limits. Search for former names after removals.
2. **Apps.** Run `npm test -- src/i18n src/capabilities.test.ts` in `web/`
   and `python -m pytest tests/test_native_strings.py` at the repo root.
   Compare each app's supported locales with its catalogs and packaged resources.
   Check English and every supported translation, including placeholders,
   plurals, dynamic labels, accessibility text and unintended English fallbacks.
   Include Mac, iOS and Android widgets, sharing, Siri phrases, Quick Settings
   tiles and permission prompts. Follow §7 for Storybook, design and phone parity. Use the native release tests for each affected build, including
   iOS app and extension bundle checks outside normal CI.
3. **Website and media.** Follow §3 across all affected pages, including
   installation, migration, memory, integrations and built-ins. Check navigation,
   links, platform availability, screenshots, captions, alt text and demo playback.
   Run `python -m pytest tests/test_site_i18n.py tests/test_documentation_navigation.py`.
   List the page/locale pairs in `scripts/site_i18n.py`; identify English-only
   pages separately. Check affected copy in every published language.
4. **Notes.** Reconcile each change with `/ciao-release-notes`, the changelog,
   GitHub release draft, PR body, Features and What's new. Explain intentional
   omissions from highlights. Verify version, date, upgrade warnings, issue
   links, demo anchors and actual platform availability. For iOS, review the
   notes for every enabled App Store locale and verify the saved text per locale
   before submission. Compare the published GitHub body and live site after deploy.
5. **Language and layout.** Review the changed wording in context for meaning,
   terminology and natural phrasing in each applicable language. Walk affected
   screens at phone and desktop widths where supported, including small widgets
   and large text. Check clipping, wrapping, overlap and reachable controls.
   Record locale, device or viewport, reviewer and evidence. Catalog parity
   alone cannot verify translation quality or layout.

On refresh retain earlier rows, inspect the delta from the last reviewed SHA
and repeat affected and incomplete checks. Reconcile the full range before
merge. Keep outstanding checks visible until verified at their release stage.
Route product fixes through `develop` and recheck the merged result.

## 3. The marketing site

`site/` contains hand-written HTML pages, published by
`.github/workflows/pages.yml` on any push to `main` that touches `site/**`. So a
wrong claim goes live the moment it merges, and `workflow_dispatch` means a fix
does not need a release.

`site/index.html` and `site/features.html` are also published in the languages
listed in `scripts/site_i18n.py`. Never edit the pages in `site/<code>/`. After
changing the English text, update `scripts/site_i18n/<code>.json` and run
`python scripts/site_i18n.py`; `tests/test_site_i18n.py` fails until every
language matches. Use the app's own labels from `web/src/i18n/catalogs/`, and
have a native speaker read a new language before it is published.

Only its links and a few fixed strings are tested
(`tests/test_documentation_navigation.py`). Nothing compares its claims to the code it
describes. That is the whole argument for checking it.

For each release's removals and renames, sweep it:

```bash
git diff <last-tag>..develop --stat
# for each removed route, env var, page, setting, subagent or skill:
git grep -n -iE "<identifier>" -- site/
```

This range is the worked example. It removed `GET /api/automation`, the
`/api/menubar-notifications` feed, the `push_all_devices` and `trusted_url`
settings, the Settings → Notifications and → Automations tabs, three stock
subagents and three stock skills. `site/features.html` still has a full
**Automations** section with a screenshot. It happens to be *correct* —
`/automations` survives as a redirect to `/schedules` (`web/src/router.ts`) —
but nothing but a human checking knew that, and the same section is one rename
away from being wrong. Sweep, then confirm rather than assume.

Also worth a look each pass: `site/builtin.html`'s skill and subagent copy
against what `ciao/stock/skills/` actually ships, and the feature descriptions
against the current Settings tabs. Screenshots in `site/assets/img/` are the slow rot —
an image of a UI that no longer exists, with the alt text still describing it.

## 4. Doc rot

The sync tests prove structure, not truth — a paragraph describing a removed
engine, a renamed env var or a deleted page passes them. v0.8.0 shipped both:
`PWA_API.md` still documented a cloud transcription engine four releases after
its removal, and `INTEGRATIONS.md` still claimed a policy two releases after it
was dropped.

```bash
env -u PYTHONPATH .venv/bin/python -m pytest \
  tests/test_architecture_doc.py tests/test_env_vars_documented.py tests/test_pwa_api_docs.py
```

Then, for identifiers the range removed, sweep by hand across `README.md`,
`INTEGRATIONS.md`, `PWA_API.md`, `docs/`, `DESIGN.md` **and** `site/`.

**Docs and credits.** Run the per-document checklist in
[references/docs-and-credits.md](references/docs-and-credits.md):
`docs/CREDITS.md` against what ships (manifests, adapters, invoked CLIs, Mac
runtime, fonts and assets), README requirements and install commands against
the code, site claims spot-checked against their source, docs via the doc
tests. **Check, do not bloat:** fix a wrong sentence in place or delete it;
never append a section. Report what you verified and what you could not.

## 5. Advisories and triage

`pip-audit`, `npm audit` and `npm run lint` are `|| true` in `ci.yml` — advisory
by design, so a release is not held hostage by a transitive CVE. But advisory
means *someone reads them*, and today nobody does. Run them, and file an issue
for anything `high`/`critical` that has a fix.

Triage, on the same pass: `gh issue list --state open` and
`gh pr list --state open`. Close what is fixed or dead, label what is not
(`[Bug]` → `bug`, `[Feature]` → `enhancement`, per the support reference in
`ciao-capabilities`), and surface
the rest. A stale open-issue list is how a two-year-old report gets rediscovered
as new.

## 6. Peer releases: OpenClaw and Hermes

OpenClaw (`openclaw/openclaw`) and Hermes Agent (`NousResearch/hermes-agent`)
are open-source personal agents that ship weekly. Read what they shipped since
the `Last checked` date on the "Peer releases" row of `docs/UPKEEP.md`, and
look for features, skills or fixes worth copying. **Check only: report a
shortlist and let the maintainer decide.** Nothing gets built from this pass.

```bash
gh release list -R openclaw/openclaw -L 20 --exclude-pre-releases
gh release list -R NousResearch/hermes-agent -L 20 --exclude-pre-releases
# OpenClaw release bodies only link out; the notes are in the repo:
gh api repos/openclaw/openclaw/contents/CHANGELOG/<version>.md -H "Accept: application/vnd.github.raw"
# Hermes notes are the release body:
gh release view <tag> -R NousResearch/hermes-agent --json body -q .body
```

The notes are large (an OpenClaw minor can be over 600 KB). Read the
Highlights, then the Memory, Skills, Automations, Web UI and Security sections.
Hermes patch releases list their undocumented features in one "Also in the
window" line. Read it, because the curated notes only arrive with the next minor.

Before shortlisting a feature, check two things:

1. **Do we already have it?** `git grep` for it. Many headline items (quota-reset
   retry, unread title badge, forking from a turn, bidi guards, schedule
   catch-up) already exist here.
2. **Does it fit?** It fits if it improves memory, the vault, schedules, the PWA or
   approvals while keeping the Standing rules in `docs/UPKEEP.md`. It does not fit
   if it rebuilds what the provider CLI owns (the model loop, prompt caching,
   compaction, tool search, model catalogs), adds messaging gateways, plugin
   marketplaces or paid-tool billing, or needs a second engine or origin.

Report each candidate in one line: what it is, the release and PR link, fit
(`fits`, `partial` or `no`) with a reason, and whether we already have
something close. Rejected ideas go in "Considered and rejected" so they are not
proposed again. Both projects are MIT. If the maintainer approves copying
code, keep the notice and add the credit to `docs/CREDITS.md`.

## 7. Design, translations and phone parity

Three standing rules: few elements, always the same ones; every surface in
every app language; the same features on iPhone and Android. CI enforces only
parts of them, so check the rest here. Fix clear slips on a normal PR. File an
issue for larger work, and show screenshots before merging a visual change.

### Storybook and design consistency

`npm run build-storybook` and `npm run test-storybook` prove that existing
stories render. They do not notice a component without one, or a new button
that looks almost like an old one. List both:

```bash
python3 skills/ciao-upkeep/references/ui-inventory.py
```

1. **Coverage.** Every component a person sees needs a story, or a parent story
   that shows its states. Judge the `no story` and `parent only` lists: mounting
   a parent does not show a child's empty, error, loading or disabled state.
   Exempt route shells and live connections, and say why. Start with components
   added or changed since the last release. Follow the coverage rules in
   `web/README.md`.
2. **Fewest elements.** The vocabulary is fixed in `docs/DESIGN_SYSTEM.md` §2 and
   `DESIGN.md` Components. For each button class, dialog, menu, chip, badge, empty
   state or row outside it, ask which existing element does the same job. Merge
   into that one and delete the other. Add a variant only when the meaning
   differs, declare it once, and give it a story. Some listed classes only
   position an element or mark its state; those are fine.
3. **Same look for the same meaning.** Open the Storybook pages side by side at
   phone and desktop width, light and dark. The same action, state or fact must
   use the same component, icon, label and place everywhere. Replace colour,
   type and radius literals with tokens.
4. **Native apps.** Compare Mac, iOS and Android screens, widgets and share
   sheets with the PWA: same words, glyphs, workspace colours and order. Keep
   platform controls (back, switches, sheets) native.

The counts must not grow between passes. Record them in the "Design element
inventory" row of `docs/UPKEEP.md`; a rise needs a reason or a fix.

### Translations on every surface

The app languages are `languages` in `web/src/i18n/index.ts`. Each surface needs
all of them:

| Surface | Source | Checked by |
|---|---|---|
| PWA | `web/src/i18n/catalogs/` | `npm test -- src/i18n` in `web/` |
| Mac, iOS and Android apps, widgets, sharing | `mac/Localization/` | `tests/test_native_strings.py` |
| Siri phrases, permission prompts | `ios/App/*.lproj`, `mac/Localization/` | `tests/test_native_strings.py` |
| Android launcher, tiles, widget picker | `android/app/src/main/res/values-*` | `tests/test_native_strings.py` |
| Text the engine writes (push, alerts, errors) | `ciao/` | **nothing** |
| Website | `scripts/site_i18n.py` `PAGES` and `LANGUAGES` | `tests/test_site_i18n.py`, listed pages only |
| App Store and Play listings, screenshots | `ios/AppStore/metadata/`, the store consoles | **nothing** |

The tests see text passed to `t()` or `tr()`, plus PWA templates. They miss a
literal in native code, text built in PWA scripts and everything the engine
sends. Look for those (names such as Ciaobot and sample addresses are fine):

```bash
grep -rnE '\b(Text|Button|Label|Toggle|TextField|Section|navigationTitle|accessibilityLabel)\("[^"]*[A-Za-z]{3}' ios mac/Sources --include='*.swift' | grep -v Tests
grep -rnE '(Text|contentDescription|setContentTitle|setContentText|setTitle|setMessage|makeText)[^"]{0,25}"[A-Za-z]{3}' android/app/src/main/java --include='*.kt' | grep -v 'tr('
grep -rnE '"(title|body)": f?"[A-Z]' ciao --include='*.py'
```

Then walk one screen per app in the longest language (usually German) for
clipping, and in one other language for leftover English. Report each surface
and language that is missing; English-only needs a recorded decision.

### iPhone and Android parity

[references/mobile-parity.md](references/mobile-parity.md) compares the two
apps. On each pass:

1. Read the changes since the row's date: `git log --oneline --since=<date> -- ios android mac/Phonon`,
   and PWA code behind `isIosClient()`, `ciaobotNative` or `messageHandlers`.
2. Check each claim against the code of **both** apps and update the table. A
   new feature in one app needs a row the same day.
3. Each difference is either **platform** (the system does not allow it; say
   why) or a **gap** with an issue. Never leave "not yet" without one.
4. Compare wording, order and icons too, not only whether a feature exists.
5. Check both at the same engine version on a device, or say it was not done.

## 8. Agent behaviour: is it paying off?

Tests and evals show that a tool can work. Only real use shows that agents call
it correctly and that it helps. Run this on **every** release cut and pass, on
each Mac the maintainer uses:

```bash
python3 scripts/agentic_health.py --host <other-mac>    # since the last release tag
python3 scripts/agentic_health.py --since <time the build was installed>
```

It only reads, and prints counts without chat names or text. Use the second form
to judge one change: a merged fix does nothing until that Mac runs it.

1. **Each `IMPROVE`, `WORSE`, `STUCK` or `UNUSED` line** needs a cause, not a
   guess. Read the refusal in the code, then a few of the calls in the local
   transcripts. Usual causes: unclear instructions, an error that does not say
   what to do, a rule that is too strict, or a feature nobody needs.
2. **Offers and learning.** Compare what was offered with what the person did.
   An ignored offer came too early; a chat archived by hand without one was
   missed. Look for what those chats share before changing the rule.
3. **Care and memory.** A successful run is not a useful one. Read the latest care
   reports locally: were the findings right, acted on and not repeated? Evidence
   that never becomes a proposal, or is always dismissed, is not paying off.
4. **Check the last fix.** For each `improve` row in
   [references/agentic.md](references/agentic.md), compare before and after. If it
   did not help, try something else or remove the feature.
5. **Improve.** Ship the fix on a `develop` PR with a test. When the instructions
   change, add or extend a case in `evals/tasks/`, and compare before and after
   per `docs/TASK_EVAL.md`.

Update every row's result and verdict. Fewer than 10 uses is `too early`, never
`working`. If a machine could not be read, say so. Transcripts, reports and
vault notes stay on that machine: commit counts and general causes only.

## 9. Chat and engine performance

Run [the performance comparison](references/performance.md) on every release
cut and candidate refresh. Compare against the previous release and retain
the last reviewed candidate on refresh. Report the measured change, scope,
missing observations and decision in the release PR. Recheck installed turn
timings after rollout when enough comparable samples exist.

## Reporting

Every check ends the same way: what you looked at, what changed, and what you
filed — with the issue number. Include what § 0 changed in this skill and one
line per role in `references/components.md` and per row in `references/agentic.md`. Update `docs/UPKEEP.md`'s `Last checked` column
in the same commit as whatever else you changed, so the document never claims
coverage it does not have.

## Traps

- **A green `npm test` proves nothing about the Node floor.** Below
  `SUPPORTED_RANGE` in `web/scripts/check-node.mjs`, vitest prints `Test Files N passed` for the files
  that ran. Check `node --version` and read the count.
- **`check_available_updates` fails open.** Every network call is wrapped in
  `except Exception: pass`, and `release.py` prints "Dependency update check
  skipped" on any exception. A network failure reads exactly like "no updates
  available". Confirm you got a real report, not a skipped one.
- **Never `git add -A` in this checkout.** Another session may be editing it.
  Stage explicit paths and read `git diff --cached` before committing.
- **Use `rtk proxy git …` for anything you are about to commit on.** The RTK
  hook filters git output, and it has reported a clean tree over seven modified
  files.
- **Editing `site/` publishes on merge to `main`.** It is not a draft. Check the
  claim against the code before you commit it, not after.
