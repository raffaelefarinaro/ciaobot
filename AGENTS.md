# Ciao Contributor Guide

## Before changing code

- Search the relevant sections of [Architecture](docs/ARCHITECTURE.md) and
  [Development](docs/DEVELOPMENT.md). Keep changes scoped and tested.
- PWA: read [web/README.md](web/README.md) and [DESIGN.md](DESIGN.md). Keep the
  design contract in sync; use production tokens and update affected stories or app tests.
  Every new or changed page needs a layout-matched skeleton for lazy loading
  and initial data waits. Test both with delayed responses, including mobile.
  Preserve visible content on refresh and verify empty, error and retry states.
- Mac: read [mac/AGENTS.md](mac/AGENTS.md) before changing anything under `mac/`.
- API, WebSocket or host-only access: read [Remote boundary](docs/REMOTE_BOUNDARY.md).
  One engine, one origin, one session. Preserve the signed session cookie for `/api/*`
  (documented exceptions only), same-origin `/ws/*` handshakes and actual TCP-peer
  checks for `_LOOPBACK_ONLY_API` in `ciao/web/auth.py`.
- One-shot model calls that expect JSON: read [One-shot model output](docs/DEVELOPMENT.md#one-shot-model-output)
  before implementing or changing a caller. Parse and validate the output locally.
- Bounding, redacting, filtering or fencing untrusted text: read
  [Testing untrusted text guards](docs/DEVELOPMENT.md#testing-untrusted-text-guards)
  before implementing the guard or its tests.
- Remove superseded code rather than adding fallbacks or compatibility shims.
  Ask the maintainer before removing a fallback an existing install needs.
- Use constants for defaults and Settings for per-user choices. Add environment
  variables only when those cannot work (secrets, install paths, test isolation).

## Live installs and worktrees

- The operator deploys from Settings. Never restart the running engine yourself
  or apply a checkout-only migration or schema change to a live workspace.
- Keep user vaults and runtime data outside the repo. Keep secrets, private
  workspace data and operator credentials out of commits.
- Standalone harnesses do not get pytest isolation. Use a disposable home and
  workspace; set `CIAO_MEMORY_DIR` and `CIAO_LAUNCH_AGENTS_DIR` to scratch paths.
  A shell started from a Ciaobot chat inherits that chat's `CIAO_WORKSPACE` and
  other `CIAO_*` variables: unset or override them to the disposable workspace
  before starting any engine.
  Live `python -m evals` requires a detached worktree and its own venv.
- When renaming an eval, remove its empty old directory. The catalog reads
  every task directory, including untracked empty ones, and requires `task.json`.
- Use a branch off `develop`, preferably in a worktree. If reusing the main
  checkout's editable venv, set `PYTHONPATH=$PWD` from the worktree root.
  Remove any linked `web/node_modules` before staging; ignore rules cover the directory only.

## Verification and PRs

- Run focused tests and all applicable blocking gates before pushing; see
  [CI and reruns](docs/DEVELOPMENT.md#branching-and-releases) and [ci.yml](.github/workflows/ci.yml).
  Backend work needs venv `mypy ciao` and full `pytest -n auto tests/` before
  it is complete. Use `cd web && npm test` to get the Node preflight before
  Vitest, and `npm run build` for PWA changes. Run `npm run check:bundle` there
  when a change adds code to Home or chat. Avoid overlapping full suites.
- Archive tests: `_unlink_chat_images` resets `user_turn_count` to zero. Use
  the archived transcript for turn counts; setting `archived=True` alone
  misses that cleanup.
- UI: use the [browser QA checklist](web/README.md#testing) before pushing.
  OpenCode provider changes: follow [ACP verification](docs/DEVELOPMENT.md#provider-context-and-native-memory).
- For [linked project skills](docs/DEVELOPMENT.md#skills-subagents-and-slash-commands),
  verify both picker scope and the outgoing ACP prompt. Keep contributor skills
  in the linked checkout, outside workspace sync.
- Antigravity or managed MCP changes: verify an actual `context` call in a
  disposable chat. AGY can complete `tools/list` and then drop every tool if
  `notifications/roots/list_changed` is rejected.
- Document new explicit routes in [PWA_API.md](PWA_API.md). New POST/PATCH/DELETE
  `/api/*` routes need an Agent recipe or a justified `BROWSER_OR_INTERNAL_ROUTES`
  entry in `tests/test_pwa_api_docs.py`.
- Document new `CIAO_*` variables in [INTEGRATIONS.md](INTEGRATIONS.md); see
  `tests/test_env_vars_documented.py` for internal/test-only exceptions.
- Update `ciao/stock/skills/ciao-capabilities/` in the same PR as a user-facing
  addition, rename, behavior change or removal. Check the reference, index and
  question triggers. If existing help still applies, cite it in the PR.
- Index new `ciao/*.py` and `ciao/web/*.py` modules in [App repo layout](docs/ARCHITECTURE.md#app-repo-layout).
- Installer, migration, service, provider lifecycle, auth or release changes:
  follow the [PR security review and platform checks](docs/DEVELOPMENT.md#pr-security-review-and-platform-checks).
- Feature and fix PRs target `develop`. Only the admin cuts releases from it
  ([release runbook](skills/ciao-release/SKILL.md)). Before running the issue loop
  or merging into `develop`, read [Integration and issue loop](docs/DEVELOPMENT.md#integration-and-issue-loop).
  A known failure of a required `develop` check stops merges until cleared.
- Record maintenance findings in [UPKEEP.md](docs/UPKEEP.md). Explain defects or
  worthwhile enhancements to the user and [suggest filing an issue](CONTRIBUTING.md#opening-a-github-issue).
- On every release cut or refresh, follow the release runbook's upkeep,
  notes, website and demo checks, including features added after the first cut.

<!-- ciao:memory:start cap=3000 -->
## Agent memory

<!-- ciao:memory:end -->

<!-- ciao:profile:start cap=1375 -->
## User profile

<!-- ciao:profile:end -->
