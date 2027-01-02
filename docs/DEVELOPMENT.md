# Ciaobot Development Guide

Setup, dev workflow, testing, and change guidelines. For the system design, read `docs/ARCHITECTURE.md` first.

Provider-settings regressions cover saved defaults and effort options even when
catalog refresh fails. Automatic Session insights inherits the source chat model
for archive memory, titles and schedule attention; an explicit per-provider
insights model wins. History imports without a recorded model use the
workspace/provider default.

Chat file-link regressions cover separate agent roots, exact identities across
text/image/binary/HTML previews, failed pins preserving the modal, and stale pin
completions not dismissing a newer file (#1167).

`ChatPanelUserMessage.test.ts` covers chat-reference link eligibility against
the same openable-chat list used by the mention picker, and preserves the
link-map identity when a chat-list poll changes only activity time (#1807).

Page-load behavior is covered by `tests/test_static_asset_compression.py` and
`web/src/lib/chatComponents.test.ts`, plus `AppEngineOffline.test.ts` for the
bounded startup request and display delay. Static gzip is limited to hashed
JavaScript/CSS, while chat code is prefetched only for chat deep links.
The Home-to-chat rise is covered by `ChatLayoutAsyncChunk.test.ts` (held chunk),
`ChatLayoutRiseLifecycle.test.ts` (ordering, cancellation, same-id replacement,
refused navigation), `ChatPanelRiseContract.test.ts` (the production panel's
instance-owned class), and the held-chunk cases in `web/e2e/specs/chat-motion.spec.ts`
(page clock, reduced motion) (#3086).

`tests/test_is_session_local.py` covers batched chat-list availability, including
session creation/deletion and newly used working directories between requests.
`tests/test_claude_session_lookup.py` covers the independent single-session
lookup freshness contract. Large real catalogs need measurement alongside the
small browser fixture; asset readiness alone does not measure Home's data wait.

## Server install

Every Linux host and every installer-managed macOS install restart the engine
from Settings through `POST /api/admin/restart`; a deployable macOS source
checkout (the running one, or the one set in Settings → Server → Developer)
retains the source deploy workflow.

```bash
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install -e '.[test]'
ciao setup --workspace /tmp/ciao-workspace
ciao run
```

`python -m ciao <command>` runs the same CLI as the `ciao` console script, from any interpreter that has the package installed.

`ciao setup` is idempotent and defers Git history unless explicitly requested with `--initialize-git`. That option creates local history and an initial commit of nonignored workspace and external-vault contents; it configures no remote and uploads nothing. `--yes` is not Git consent. Existing repositories still receive missing ignore guards. It writes the initial `.env` (including the selected port), seeds stock workspace files, copies the editable `AGENTS.md` workspace guide (both providers discover it natively; nothing writes a `CLAUDE.md` any more) and copies `CIAO_CUSTOMIZATION.md`. On macOS it also renders the server plist under `~/Library/LaunchAgents/` and removes retired launcher bundles. Existing custom `AGENTS.md` files and configuration values are preserved. By default setup does not load launchd; add `--load-launchd` on macOS to run `launchctl`. Linux setup creates no desktop/service files unless an explicit `--launch-agents-dir` requests an offline plist export. See [Linux hosting](LINUX.md) for the Linux install, the systemd unit and HTTPS deployment.

For a new installation, `ciao setup --workspace ~/Ciaobot --notes-folder ~/Notes` selects an existing, accessible notes directory separate from the operational folder. First-run browser setup uses this layout for both empty and populated vaults. It asks for the vault only and supplies `~/Ciaobot` as the operational root. Ciaobot stores credentials, runtime data and its database in the operational folder; the notes remain in the selected directory. Setup does not create files in the separate notes folder or initialize its Git history, and refuses `--initialize-git` with this option. A cloud client manages synchronization, and Ciaobot does not report whether cloud synchronization is complete. This option does not rebind an existing installation.

Onboarding lifecycle is recorded separately in the owner-private `.runtime/onboarding.json` receipt; it is not the provisioning timestamp or welcome-password flag. A fresh supported setup starts `in_progress`; an existing receipt is always preserved. Receipt-less established installs are marked `legacy_exempt`, based on setup registry/legacy workspace evidence or durable runtime state—not notes-folder contents, unrelated `.env` files, or bootstrap auth/lock files. Startup creates a pending receipt for a fresh configured install before importing legacy workspace configuration. Invalid existing receipts fail closed and are never overwritten.
A genuinely new install also writes `backup_enabled: false` into its app settings before the engine starts: adopting a folder that already sits inside a repository with an `origin` must not begin unattended commits or uploads. Existing installs, explicit choices and unreadable settings files are left untouched, and local history (`--initialize-git`) is not consent to backup. An operator turns backup on later from Settings → Backup or by running the guided backup setup, both of which are explicit actions.

`ciao service status|start|stop|restart` drives that background service on
macOS (the LaunchAgent). `start --workspace <dir>` registers a service that is not installed yet, and refuses to
repoint one that already serves a different workspace; use `ciao setup --workspace
<dir> --load-launchd --yes` to repoint it. `stop` and `restart`
refuse while a chat would be interrupted (working, or holding an open question/approval card) unless `--force` is given.

`ciao service start` on macOS reports two different things, and its exit code
tells them apart. The launchd submission (`enable`, `bootstrap`, `kickstart`)
is what `start_service()` does and what the move and update workers consume:
it returns as soon as launchd accepted the job. The CLI then waits for the
engine it started to answer *as itself*: the runtime's `server.lock` must name
a new run (a fresh `startup_id`, this install's port and runtime directory,
status `running`) and `/api/startup-status` on the port must report that same
`startup_id`. A bare 2xx from whatever listens on the port, the run that was
there before the kickstart, or another Ciaobot runtime do not count. The wait
ends early on a recorded bind failure or a workspace-access denial written
since the kickstart, and reports those. Reaching the deadline
(`START_SETTLE_TIMEOUT_S`, 30 s) is `"start_outcome": "timeout"` with exit
code 1 — an unconfirmed start, never "started". The deadline rests on a
measurement: a cold `python -m ciao run` from a checkout served its port after
4.1 s and was ready at 4.7 s (2026-10-23, Apple Silicon), so the previous 2 s
wait expired before some engines had bound at all; a launchd-spawned install
adds interpreter start-up and first import on top. A verified start carries
`"verified": true` with the `startup_id` and `pid` it confirmed.

The weekly dependency-changelog review is an operator-owned routine, not part of the public app install. In a maintainer workspace it lives at `scripts/dependency_review.py` and invokes this checkout for the DAG/runtime; public release preparation uses only the generic helpers in `scripts/dependency_updates.py`.

A fresh first logical workspace and workspaces added later in Settings live at
`<CIAO_VAULT_ROOT>/<workspace-name>/`. Their registry path is read-only in the
PWA. Existing-folder setup preserves the selected notes in place so the
onboarding agent can inspect them; `ciao os-audit` then offers a model-guided,
backed-up migration into the standard named folder. Settings → Manage workspaces →
Archive never deletes or merges a workspace: it moves the folder intact to
`<install>/.archived-workspaces/<name>-<YYYYMMDD-HHMMSS>/` and unregisters it
(`ciao/workspace_archive.py`); tests for it live in
`tests/test_workspace_archive.py`.

Common package CLI entry points:

```bash
ciao setup --workspace ~/ciao --workspace-name personal --load-launchd
ciao vault-index --workspace default --format json
ciao vault-search "project keyword" --limit 5
ciao vault-lint --vault-root memory-vault
ciao os-audit --json
ciao create-chat --prompt "Start here" --workspace default
ciao cleanup-sdk-blobs --workspace .       # dry-run by default
python scripts/label_hygiene.py --json      # audit issue labels, dry-run by default
ciao dev                                   # backend :8543 + Vite :5173
python scripts/public_release.py export . /tmp/ciao-public-export
python scripts/public_release.py scan /tmp/ciao-public-export --private-patterns /tmp/private-patterns.txt
python scripts/package_smoke.py --skip-frontend
ciao auth claude --print-only              # show terminal OAuth command
ciao auth opencode --print-only            # show opencode login command
ciao auth opencode                         # run provider login helper
```

### Existing-folder vault selection

Setup decides where the vault lives by reading, and writing nothing, in this order:

1. a nonblank `.env` `CIAO_VAULT_ROOT`;
2. `.runtime/workspaces.json`, when it exists. An unreadable file, invalid JSON or no valid entry refuses the setup;
3. a pending legacy `CIAO_WORKSPACES` (previewed here, and imported once by the existing importer, which then writes its marker);
4. an explicit `vault_root` argument;
5. for an existing folder only, bounded discovery.

Established configuration (1 to 3) is authoritative and is never reinterpreted: a registered `"."` stays `"."`, and an explicit argument never replaces registered targets. The inspection endpoint and the finish endpoint call the same selection, so the wizard reports the location the finish will write.

Discovery looks at the folder and its visible immediate children, never deeper. A real `memory-vault/` directory directly in the folder wins. Otherwise the candidates are the folder itself (when it holds `entity-types.yaml`), each child that holds its own `entity-types.yaml`, and each child's real `memory-vault/`. One candidate is adopted. No candidate adopts the folder as its own vault, as before. More than one is refused with HTTP 400, listing every candidate sorted by path, before any receipt, `.env`, registry, import, scaffold, Git or service write. Symlinks never count as evidence and a symlinked child is skipped entirely. An explicitly chosen vault, including a symlink target, is used as given.

For a fresh install, choose the desired vault itself (for example `<clone>/work/memory-vault`) in **Vault folder**. Application data stays in `~/Ciaobot`. To keep the parent as the main folder, use the recovery procedure below instead of a fresh setup.

### Recovering an incorrectly adopted vault

Setup recorded the vault at the wrong place: for example `.env` has `CIAO_VAULT_ROOT=.` and the notes live at `work/memory-vault`, with generated defaults at the install root. Discovery does not repair an established `"."`. Repair by hand, with the install stopped, as follows. The paths below are relative to the installed operational root `<install>`, not to a source checkout.

1. Finish any active work. Stop the installed engine with its normal controls: `ciao service stop` on a supported desktop service, the configured systemd unit on Linux, or by stopping the foreground process. Do not stop or restart a live engine from an agent session.
2. Make private backups outside any indexed vault folder of `<install>/.env` and `<install>/.runtime/workspaces.json`. Keep file permissions and ownership. Do not paste secrets into an issue.
3. In `<install>/.env`, change the one existing `CIAO_VAULT_ROOT` assignment to `CIAO_VAULT_ROOT=work/memory-vault`. Keep every unrelated line and do not add a second assignment.
4. In `<install>/.runtime/workspaces.json`, find the affected logical workspace by its `name`, not by its position or folder basename. Change only that entry's `vault_root` to `"work/memory-vault"`. In the list shape, that is the object whose `"name"` matches. In the supported legacy mapping shape, it is that workspace's mapping value. Keep every other entry and field (provider, tools, filesystem scope, account settings). Do not replace the whole registry with a one-entry example.
5. Only if the registry is absent and a genuine legacy `CIAO_WORKSPACES` is still pending import, correct the affected entry's `vault_root` inside that `.env` value and leave the other entries alone. Do not delete or fabricate the import marker (`.runtime/workspaces-env-imported.json`). Startup performs the existing import.
6. Validate the edited JSON. Confirm that `work/memory-vault` contains the original notes and its custom `entity-types.yaml`. Do not run `ciao setup` over the affected install as a repair step.
7. Start the stopped engine through its normal controls. Configuration is read at process startup, so editing the files does not hot-reload them. If the fix needs a newer engine release, deploy that release from Settings before the stop, edit and start sequence.
8. Verify workspace health, the expected notes, the indexing target and the custom categories. Leave every previously generated root default in place: it may hold user edits.

For an absolute external location, put the same absolute path in both the global assignment and the affected registry entry. Do not move, merge or delete data.

### macOS venv workarounds

On recent macOS, `scripts/run-ciao.sh` and the `scripts/dev.sh` wrapper source `scripts/ensure-deps.sh`, which injects two self-healing workarounds into `.venv/bin/activate`:

- A `DYLD_LIBRARY_PATH` pointing at Homebrew's `libexpat`. macOS 26+ ships a system `libexpat` missing a symbol Homebrew Python's `pyexpat` needs, which otherwise crashes pip and venv creation with `ImportError: ... Symbol not found`.
- An `SSL_CERT_FILE` pointing at the venv's certifi CA bundle. The python.org Python build ships no CA bundle, so the bare `urllib` calls in the server (e.g. OAuth token refresh in `ciao/web/auth.py`) fail with `SSLCertVerificationError`.

No manual step is needed; `ensure-deps.sh` handles both. If you set up the venv by hand and hit either error, run `scripts/ensure-deps.sh` once to repair `activate`.

### End-user distribution

Two install paths ship, and both install the same engine wheel. The documented one-liner is

```bash
curl -fsSL https://github.com/raffaelefarinaro/ciaobot/releases/latest/download/install.sh | sh
```

It is the Linux installer; on macOS it refuses and names the app. Install paths:

- **macOS:** the Ciaobot app (DMG from the latest GitHub release). The app carries the engine. `scripts/install.sh` refuses macOS and names the app.
- **Linux:** `scripts/install.sh`, run as the account that will own Ciaobot (`sh install.sh`). It installs the release wheel with uv for the invoking user, runs `ciao setup`, and installs the systemd unit through `ciao service install` (asks for sudo). Flags: `--workspace DIR`, `--no-service`, `--replace-unit`, `--wheel PATH`. It refuses to run as root and refuses to run from a source checkout, naming the release asset instead. See [Linux hosting](LINUX.md).

**Engine updates.** Ciaobot for Mac uses Sparkle. Official Linux systemd installs use the unprivileged supervisor for Settings updates. `ciao update` still re-runs the latest stamped installer (`linux_service.run_update`; see [Linux hosting](LINUX.md)). The legacy `update_package()` path only provides guidance. The 1.x migration keeps `ciao update status` and hidden `run-apply` and `run-recover` verbs (`ciao/engine_update.py`, `update_host.MacUpdateHost` on launchd).

`ciao setup` deletes the `com.ciao.menubar` LaunchAgent the pre-1.0 macOS app left behind. That app's updater, the native verifier and its signed `.app` feed are not published.

The engine release carries the wheel and the stamped `install.sh` that pins it. The signed manifest (`ciaobot-engine-manifest.json` and `.sig`) is attached to 2.0.0 only, for 1.x engines. `python -m ciao.release_manifest verify` checks the manifest against the embedded minisign key; see Publish under Branching and releases. The server host archive is not built or attached.

## Branching and releases

- **`develop`** is the integration branch. Feature and fix PRs target `develop`.
- **`main`** is release-only. Direct pushes and merges to `main` are blocked; only release PRs land there.
- **CI** (`.github/workflows/ci.yml`) runs on pull requests into `develop` or `main`, on each merge into `develop` and on manual dispatch.
  A merge into `develop` runs only `linux-server`, `linux-web` and `linux-install-smoke` on the
  merged commit (about 7 minutes). Do not dispatch a full run after an ordinary merge: the nightly run covers macOS and Python 3.14.
  Every PR runs three Linux jobs in parallel: `linux-server` (`mypy ciao`,
  `pytest -n auto tests/`, about 4 minutes), `linux-web` (`npm test`,
  `npm run build` and a package smoke test of the built wheel, about 3
  minutes) and `linux-install-smoke`, which builds the PWA and the engine
  wheel this checkout would publish and proves the Linux one-line installer
  by installing that wheel with `scripts/install.sh` inside a clean
  `ubuntu:24.04` container as an unprivileged account (`--no-service`; the
  planned service unit is only dry-run in the container and
  `systemd-analyze verify` re-checks it on the host, #3131). For a PR into
  `develop` whose three-dot diff from its base changes
  `web/` or `.github/workflows/ci.yml`, `linux-browser` runs alongside `linux-web`,
  after the fast `web-scope` detector, as three parallel jobs: Storybook and
  two halves of the Playwright suite. The required `linux-e2e` check reports
  their combined result. Each runs in the official Playwright
  container image (`mcr.microsoft.com/playwright:v<playwright>-noble`), which
  already holds Chromium, WebKit and their system libraries, and runs
  `npm run test:e2e -- --shard=<n>/2` from the PR merge checkout. The image also supplies the
  interpreter (Node 26.13.0 for the current tag, which `web/package.json`'s
  engines admits), so the job pins no `setup-node`. That command's npm
  prehook builds both the PWA and terminal harness from the tested checkout.
  The Storybook job builds Storybook and runs its Chromium interaction tests.
  The image is used so the job never runs `apt-get`: on 2026-12-08 the
  `playwright install --with-deps` step spent the whole 30-minute bound on
  Ubuntu mirror retries across three runs without reaching a test, blocking
  every web PR. The image tag must equal the `@playwright/test` version in
  `web/package-lock.json`; the job's first step fails with both values named
  if they drift, and `tests/test_ci_parallelism.py` also checks it. A PR that
  changes this workflow runs the job too, so a change to the browser gate is
  proven before merge rather than on the next web PR.
  PRs changing neither skip `linux-browser` and `linux-e2e` passes. A detector
  failure fails the stable `linux-e2e` check rather than silently skipping it.
  Failed Linux browser runs upload
  `linux-playwright-traces-<suite>` when Playwright produced traces.
  `linux-server-latest-python` repeats the `linux-server` gates on
  Python 3.14, the newest interpreter `requires-python` admits, on release PRs
  and manual full runs. The checked-in `scripts/configure-github-branches.sh`
  declares it a required check on `main`. The
  full macOS `test` job (coverage, browser tests, and the engine wheel this
  branch would publish, installed into a throwaway venv and cold-started — the
  launchd, installer, engine-update and migration coverage — about 23-32
  minutes) runs on release PRs and manual full runs, not ordinary develop PRs.
  Its browser steps reuse the PWA build the job already made
  (`npm run build:harness` then `npx playwright test`) instead of running the
  `test:e2e` prehook a second time. Every CI job and every pytest step has a
  timeout, listed under "CI time bounds" below. The Swift
  Mac app in `mac/` is built by its own `mac-app` job (`swift test`,
  `swift build`, `scripts/build-app.sh`, which builds the bundled engine, the
  asset test and a plist lint on `macos-15`), which runs on develop PRs whose
  three-dot diff changes `mac/`, `pyproject.toml`, `uv.lock` or a web file the
  Mac tests pin (listed in [mac/AGENTS.md](../mac/AGENTS.md); decided by the
  fast `mac-scope` detector), and on every release PR and manual
  run; other develop PRs run only its scope check, on Linux. Changes under `ciao/` or
  `web/` alone therefore do not trigger `mac-app` on a develop PR (#3128 M4); the
  engine build of such changes runs on release PRs and manual dispatch. The engine
  build needs Python 3.12 or 3.13 (the job installs 3.12; a developer machine whose
  `python3` is newer needs `python3.12` or `python3.13` on `PATH`) and Node. The engine's wheelhouse
  is cached (`actions/cache`, keyed by the four engine input hashes); the nightly
  dispatch on `develop` seeds a cache every develop PR can read, while release PRs
  into `main` cannot read it and build cold. Web changes in develop PRs get the
  Linux browser check before merge; the macOS browser run is the release PR.
  A full macOS or Python 3.14 failure therefore surfaces on the release PR, and `/ciao-release` merges into
  `main` only when that PR's `linux-server-latest-python`, `test` and `mac-app` checks are green.
  Superseded PR runs are cancelled by PR number; manual full runs are independent.
  A nightly dispatcher starts full CI on the current `develop` at 02:23 UTC.
  GitHub requires both workflow files on its default branch (`main`) before
  nightly or manual dispatch becomes available, so this starts after release.
  Until then, use a release PR for full platform checks.
  The `discover-agents` workflow (`.github/workflows/discover-agents.yml`, manual
  plus weekly, never on a PR) records where Claude Code and OpenCode keep their
  files (#696, D-04). On `macos-latest` it installs both
  tools, runs one tiny real turn each in three workspaces whose paths contain a
  space, a dot and an underscore, and uploads `agent-discovery-macos`
  (new-file list, Claude project folder to workspace
  map, tool locations, turn logs). The Claude turns need the `ANTHROPIC_API_KEY`
  repository secret and are skipped without it; OpenCode uses the free
  `opencode/big-pickle` model. Run it with `gh workflow run discover-agents.yml`
  and fetch the result with `gh run download <run-id>`. Dispatch and the weekly
  schedule only work once a release has put the file on `main`; before that, run
  it from a throwaway branch with a temporary `push` trigger.
- **Release prep:** from a clean checkout, run:

```bash
scripts/prepare-release --apply --create-pr --ready
```

  That cuts `release/vX.Y.Z` from `develop`, aligns the Python and PWA versions
  and lockfiles, refreshes `CHANGELOG.md`, runs release
  checks, and opens a PR into `main`. Use
  `--bump minor` or `--version X.Y.Z` when needed.

- **Publish:** merging the release PR into `main` triggers `.github/workflows/release-on-main.yml`, which creates the `vX.Y.Z` tag and a GitHub release that is a pre-release and not latest (`--prerelease --latest=false`; a pre-release still fires `release: published`, a draft would not). `releases/latest` feeds the download page, the `install.sh` one-liner and the 1.x updater, so the release stays off it until the operator has attached the signed manual `Ciaobot-<version>.dmg` and byte-identical updater `Sparkle-<version>.dmg` by hand and run `mac/scripts/promote-release.sh --tag vX.Y.Z` (the runbook, appcast order and rollback are in `skills/release-mac/SKILL.md` sections 6 and Rollback). `publish.yml` then builds the PWA and the engine wheel, verifies the wheel in a clean environment, and signs the engine manifest with the release minisign key (`ciaobot-engine-manifest.json` + `.sig`, gated by `ciao.release_manifest verify`), which lists the wheel alone. It attaches the stamped `install.sh` and the wheel it pins on every release. The signed manifest and its signature are attached to 2.0.0 only, the one release 1.x engines update to (#3131 Q3); before upload a 1.x engine must stage that release through `scripts/legacy-update-gate.py`. The server host archive and the installer scripts are no longer built, listed or attached. Cutting a patch release before 2.0.0 strands 1.x engines, because the manifest is 2.0.0-only. `release-smoke.yml` installs the published Linux `install.sh`, re-runs it as a same-version reinstall (the service must restart under a new main PID), and (for the 2.0.0 release only) runs the 1.x update gate against the published assets. After the upload it re-downloads the attached files and fails unless the installer pins this version and the attached wheel's sha256, and, for 2.0.0, `ciao.release_manifest verify --asset` matches the wheel to its signed entry. Since #653 it publishes no app, no `latest.json` feed, no native verifier and no bundled runtime, and its signer is `@tauri-apps/cli` run standalone, so it never depended on the now-deleted `desktop/` tree. It does not publish PyPI, Homebrew, or DMG artifacts. A follow-up job merges `main` back into `develop`.

- **Release rehearsal:** `.github/workflows/release-rehearsal.yml` builds the same artifact set a release would publish (the engine wheel, the stamped `install.sh`, the signed engine manifest and its `.sig`) without creating a release. Dispatch it from `develop` or `main` only; other refs are refused:

```bash
gh workflow run release-rehearsal.yml --ref develop
```

  GitHub offers `workflow_dispatch` only for workflow files on the default branch, which is `main` (`git symbolic-ref refs/remotes/origin/HEAD`). Until `release-rehearsal.yml` is merged to `main`, the command above cannot start it. For the first 2.0 rehearsal, both build jobs stamp a disposable 1.10.0 `develop` checkout as 2.0.0 with the release tool before packaging. This exercises the legacy updater with the real wheel version; the temporary commit is never pushed. The acceptance proof is one green run dispatched from `develop` after that merge, with its artifact list recorded in the issue or PR.

  The `engine` job uploads `rehearsal-<sha>-<run_attempt>` (the wheel, `install.sh`, the manifest and its signature) and runs the 1.x update gate against those files through `file://`. The gate runs only for 2.0.0, the one release that ships the 1.x manifest; other versions skip it with a notice. The `linux` job installs the rehearsal wheel with the service and runs the same service asserts as `release-smoke.yml`. The `mac-adhoc` job packages the ad-hoc Mac app with `mac/scripts/package-app.sh` and uploads the archive, its `MANIFEST.txt` and `SHA256SUMS`. The signed and notarized DMG is not built here; it comes from `mac-app-signing-rehearsal.yml` (#3128 G) once the credentials exist. The `engine` job runs in the `release-signing` GitHub Environment, and the manifest signing secret is read by one step only. The maintainer must move `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` into that Environment and restrict its deployment branches to `develop` and `main`; until then the in-file ref guard is only a convenience. Nothing in the run has write access to the repository, and nothing is uploaded to a release.

One-time GitHub setup for a fresh clone or repo admin:

```bash
./scripts/configure-github-branches.sh
```

When run by an admin, the script sets `develop` as the default branch, allows
auto-merge and applies protection to both branches. The checked-in declaration adds
`linux-e2e` to develop's required contexts; without a `web/` change it still
reports the scope check and skips the expensive steps. `mac-app` is required
on both branches: on develop PRs without a change to `mac/`, `pyproject.toml`,
`uv.lock` or a web file the Mac tests pin, it reports only the scope check.
Activating `mac-app` in branch protection is a separate admin action, after it
has reported on a PR. `linux-install-smoke` is likewise required on both
branches, with no scope condition. Activating its context after the workflow
has reported on a PR is the same admin action. Admins remain
exempt on `develop` so the
post-release sync PR can merge. The checked-in script continues to declare
`linux-server`, `linux-web`, `linux-install-smoke`, `linux-server-latest-python`, macOS `test` and
`mac-app` required on `main`, including for admins.
This source change does not update live branch protection: activating the new
required context needs separate maintainer approval and an admin action after
the workflow is present and `linux-e2e` has reported on a PR.

### CI reruns

Rerun a red check with `gh run rerun <id>` for the whole workflow. A
failed-jobs-only rerun can leave the PR rollup missing required checks from the
previous attempt, even while the displayed jobs are green.

### Integration and issue loop

- A known failure of a required `develop` check stops all merges into `develop`
  except its fix, even for green PRs and while a rerun is pending. Judge it by
  the newest completed result of each required check: the push run for the Linux
  checks, the nightly run for `mac-app`. Resume after the required
  checks pass on a whole-workflow rerun or on the corrected integration head.
- A pending run does not stop merges, and neither does a job that GitHub never
  started. Such a job is `cancelled` with no steps and the annotation "The job
  was not acquired by Runner". It says nothing about the code: do not rerun
  the whole workflow for it. A PR whose own `mac-app` job was not acquired still
  needs those steps to pass on a Mac before it merges.
- Queue a reviewed PR with
  `gh pr merge <n> --auto --merge --match-head-commit <sha>`. GitHub merges it
  once the required checks pass, so no agent has to poll. Auto-merge does not
  look at `develop`'s health: check the rule above before queueing, and turn it off
  with `gh pr merge <n> --disable-auto` if a required check fails there.
  It also ignores checks that are not required on `develop`.
- Log a failure as a flake only after a whole-workflow rerun passes on the
  unchanged SHA. Accept a release candidate only after full-platform CI passes
  on its final combined SHA.
- Record the tree, commands, toolchain and dependency fingerprint for full
  gates. Reuse a pass only while its inputs match; rerun affected gates when
  they change. Deferral by the suite lock is not a test failure.
- `Closes #N` does not close an issue on `develop`. Close it explicitly only
  after all acceptance criteria pass; leave partial work open.
- Keep both sets of changes when parallel PRs touch shared docs such as
  `PWA_API.md`, `DESIGN.md`, `web/README.md` and `docs/ARCHITECTURE.md`.
  If an engine has run in a worktree, compare the remote head to the intended
  head before pushing; a session or backup can add commits.

### PR security review and platform checks

Installer, migration, service, provider lifecycle, authentication and release
changes require a security review of the actual PR diff. Installer, service,
engine update and engine migration changes also require a real macOS install
test against a disposable installation and workspace. A green ordinary
`develop` PR does not exercise the full macOS installer path. Follow the live
install and harness boundaries in [AGENTS.md](../AGENTS.md#live-installs-and-worktrees).

#### Mac upgrade rehearsal

For changes to the Mac takeover, run from the repository root on a Mac with
a GUI login, local release tags, an independent Python 3.12, `uv`, Node and npm:

```sh
python3.12 -I scripts/rehearse-legacy-mac.py --legacy 1.9.0 1.6.1 1.10.0 \
  --revision "$(git rev-parse HEAD)" --backend-tree "$(git rev-parse HEAD:ciao)"
```

The pins exclude uncommitted backend changes. The script builds in a temporary
home and limits the disposable engine to loopback. It substitutes a random
test LaunchAgent label and loopback port, exercises consent and rollback, then
retries and checks the new engine before unloading the test job. It does not
install a login item. Use only disposable workspaces; never point a test at a
real `com.ciao.server` job. The matrix includes `1.6.1` for the pre-startup-ID
listener and `1.10.0` for the last legacy engine.

In the Mac app, check that **Later** keeps the old service available and that
opening the window after a background launch offers the upgrade. Verify the
active chat count, upgrade progress and a rollback failure message. Confirm
that no old engine files are offered for disposal until the new process owns
the workspace and the original projects, chats and user schedules are present.
Keep the verified workspace backup private: it includes configuration and
ignored files.

### CI time bounds

Run 45669361072 (PR #3635) hung at 99% in `linux-server` after every test had
passed, leaving orphan pytest processes. `faulthandler_timeout` is per test
and cannot fire once the suite has finished, so each job and each pytest step
now has a `timeout-minutes` bound, sized at roughly 2-3x the slowest
successful run measured on 2026-11-26 (14 recent PR runs and 10 manual full
runs of `ci.yml`; wall-clock minutes of the slowest success):

| Job | Slowest success | Job bound | Step bound |
| --- | --- | --- | --- |
| `linux-server` | 6.9 (tests 6.1) | 20 | 15 |
| `linux-server-latest-python` | 5.5 (tests 4.8) | 15 | 12 |
| `linux-web` | 5.8 | 15 | |
| `linux-install-smoke` | 2.1 | 10 | |
| `linux-e2e` | 9.9 | 30 | |
| `mac-app` | 8.5 | 25 | |
| `test` (macOS) | 32.5 (pytest 13.3, browser 9.6) | 75 | 30 (pytest) |
| `web-scope`, `mac-scope` | 0.3 | 5 | |

After each pytest step an `if: always()` step lists leftover pytest processes,
sends them SIGABRT (pytest enables `faulthandler`, so every thread's stack is
printed) and then SIGKILL. The Linux pytest steps pass `--durations=15` so the
log records the real slowest tests. `tests/test_ci_parallelism.py` asserts the
bounds are present, at least twice the measured maximum, and below 90 minutes.

`faulthandler_timeout = 600` in `pyproject.toml` is deliberately far above any
real test. A local full run on macOS (17,937 tests, 243 s with `-n auto`) had
the slowest test at 35 s (`test_host_stop_escalates_stalled_child`), then 25 s
and 15 s; earlier CI logs print no durations, so the Linux per-test figures
arrive with the first run of this change.

### GitHub code scanning

CodeQL runs through GitHub's repository-level default setup and is independent of
Ciao CI. GitHub also offers an optional **AI Scan for pull requests** workflow;
that workflow is GitHub-managed (`dynamic/agents/github-advanced-security`) and
its model is injected by GitHub, so there is no model pin in `.github/workflows`
to update in this repository. If a run reports `The requested model is not
supported`, check the repository setting before changing application code:

```bash
gh api repos/raffaelefarinaro/ciaobot/code-scanning/ai-scan
```

If the owner chooses to remove the failing advisory invocation (while keeping
CodeQL enabled), disable it explicitly:

```bash
gh api repos/raffaelefarinaro/ciaobot/code-scanning/ai-scan \
  --method PATCH -f pr_scan=disabled
```

The setting is reversible. Re-enable AI Scan only after GitHub/Copilot reports
that its configured model is supported; do not make Ciao CI pass or fail based
on this advisory workflow. The GitHub Settings → Code security → Code scanning
page provides the same toggle when the REST API is unavailable.

### The pinned uv

One uv version writes `uv.lock`: `[tool.uv] required-version = "==X.Y.Z"` in
`pyproject.toml`. Every `astral-sh/setup-uv` step in `.github/workflows/` sets
`version:` to the same number, and `tests/test_release.py` fails when they
differ. A different uv can rewrite the lock header (0.12.17 turned revision 5
into 3, #3188), and uv itself refuses to run against the pin. `prepare-release
--apply` checks `uv --version` against the pin first and stops with the
version to install. To bump uv, change the pin and every workflow `version:`
together, run `uv lock` once and commit any lock change in the same PR. This is
separate from the uv that `scripts/install.sh` installs for users.

## Frontend build

Node 22 is the supported version (`.nvmrc`, and what CI uses). The floor is
`^22.22.2 || ^24.15.0 || >=26.0.0`, set by jsdom 30 — below it every jsdom test
file fails to start its worker, and vitest still reports a pass for the subset
that ran. `npm test` preflights this and exits with an explanation rather than
producing a misleading green summary.

The floor was `^20.19.0 || ^22.13.0 || >=24.0.0` under jsdom 29, which is why
Node 20 was supported. jsdom 30 raised all three lines and dropped the 20.x one,
so Node 20 is no longer supported here — it is EOL, and following jsdom keeps
the declared range and the real one identical.

```bash
nvm use              # reads .nvmrc → Node 22
npm install          # optional root Node tooling
cd web
npm install
npm run build        # typecheck + Vite build, outputs to ciao/web/static/
npm test             # full frontend suite under web/src
```

The build's TypeScript check rejects unused locals and parameters. Remove dead
code; prefix an intentionally unused callback parameter with `_` when its
position is required by the callback contract.

## macOS engine development

The macOS app is retired and its source tree is gone (`#656`): the release is the
engine, and the one-line installer installs that. Nothing under `desktop/` is
built, so there is no Rust or native-shell step to run here.

After PWA changes, rebuild and either restart the service or use the **Deploy** button in PWA Settings. **Never restart the ciao service from inside a PWA chat** (you'd sever your own session); ask the operator to deploy.

Restart requests made through the running server enter a drain phase: existing chats finish before shutdown, and new turns are not admitted during that window. Directly killing the process bypasses this protection. A drain that is cancelled (an update whose drain timed out) replays the background-run and CLI-task wakes it deferred instead of losing them, since no restart follows to deliver them.

On a first launch (or after an adapter pin changes) the ACP adapters install in the
background while the engine is already up. A chat, one-shot or startup job (error triage,
schedule catch-up, memory pass, care) that opens an adapter in that window waits for the
install, up to the 300 s npm timeout, behind a "Setting up Claude, one moment." status line;
a failed install ends the wait with the installer's reason in the error card. Startup error
triage after a Ciaobot for Mac takeover reads only the records logged after the handover
(`mac_takeover.handed_over_at()`), so the 1.x engine's old `server_errors.log` does not open
a triage chat.

## Local PWA dev

The installed-app share target is a service-worker-intercepted multipart POST
to `/share-target`, not an API endpoint. The worker stores the received payload
in browser IndexedDB; Home reviews it before adding it to a draft. Keep that
request off the authenticated `/api/*` surface and do not auto-send it. Browser
support for OS share targets varies; test the incoming path in a real installed
Chromium PWA and check the unsupported-browser attachment path as well.


```bash
ciao dev
```

- Frontend: `http://localhost:5173`
- Dev backend: `http://127.0.0.1:8543`
- `ciao dev` intentionally avoids `localhost:8443` because editor/webview proxy processes can hijack that port and serve stale UI.
- The login page's *Sign in on this computer* (`POST /api/auth/host-sign-in`) cannot be exercised through `:5173`: the Vite proxy forwards `Host: localhost:5173` to `:8543`, and the route refuses a Host port that differs from its listening socket (the guard against redirecting the one-time token to another local port), so it answers 403 `not_on_host`. Check it against a built engine (`npm run build`, then `http://localhost:8543`). Do not relax that check for dev.
- A development backend refuses to start when another Ciaobot backend already owns the same runtime directory. Stop the launchd service first, or use a separate `CIAO_RUNTIME_ROOT`; changing only the port is not sufficient because both servers would otherwise mutate the same project/chat registry.

## Testing


Claude slash-invocation regression coverage lives in `tests/test_providers.py`
(`-k 'slash or non_commands_keep or exact_trusted or forged'`). The SDK wire
message must start with the native command, while the shared context capsule
arrives exactly once through `UserPromptSubmit.additionalContext`; it must never
become command arguments. Capsules travel with images and arguments, and the
image manifest is part of the prompt the submit hook matches. Trust is
`AgentRequest.injected_context_prefix`, set by `build_agent_request` and extended
by `prepend_stable_context`: a forged second capsule block, a capsule-shaped
prompt with no recorded prefix, or mismatched metadata stays inline as ordinary
user text. Request-construction provenance is covered in
`tests/test_project_chat_persistence.py`.

```bash
source .venv/bin/activate
pytest tests/                  # Python backend tests
pytest tests/test_schedule_workspace_routing.py  # Workspace/provider/model inheritance for schedules
python scripts/public_release.py scan <export-root> --private-patterns <file> # Public export private-data preflight
python scripts/public_release.py export . /tmp/ciao-public-export # Copy allowlisted public tree
python scripts/package_smoke.py --skip-frontend # Wheel install smoke test
ciao vault-index --workspace default --format json  # Query the vault index
ciao vault-index --format category-review  # Preview recurring filing patterns without writing
ciao vault-search "keyword" --limit 5 # FTS search over the configured vault
ciao vault-lint --vault-root memory-vault # Vault hygiene lint
ciao project-notes check # Which projects differ from the standard main note + log.md (read-only)
ciao project-notes keep --project atlas # Join two main notes into atlas.md; --main README.md puts that one first
ciao os-audit --json # Strict AI OS setup and context-hygiene audit
ciao memory-audit --json # Bounded-memory rot only (regions; add --with-vault for note aging)
cd web && npm test             # Frontend unit tests
cd web && npm run build        # Typecheck + Vite build (frontend smoke test)
```

When removing a background job, add its id to `job_runs.RETIRED_JOBS`:
`job_runs_latest.json` keeps the last run of every job it ever saw, and the
debug report would otherwise keep listing it with a stale last run.

- Run at most one full backend suite and one full frontend run at a time;
  competing runs can make the 20-second component mount tests time out. Rerun
  an isolated pytest failure with `--lf` before calling the gate red. Assert
  relative timing behavior with a small absolute allowance, rather than a
  fixed elapsed-time budget on a loaded machine.
- After removing a Python module, search for stale references and import every
  `ciao` module in an isolated test process. With `ignore_missing_imports`,
  mypy and ordinary pytest coverage can miss function-local imports.

For memory-backup changes, use `tests/test_backup_service.py`: it drives a temporary
install against a local bare remote on an injected clock, so it never touches a real
repository, a real remote or wall-clock time. The cadence assertions are about what the
loop asked to wait for, the offline path is exercised by making a push time out, and the
run's own scope and readiness rules are pinned from both sides (a note is committed, a
file outside the scope is not, a clean run creates nothing). `tests/test_local_routes.py`
covers the three routes. The five-minute interval is the named constant
`BACKUP_INTERVAL_S` in `ciao/backup_service.py`, and its runs are recorded in
`job_runs` under the id `branch_backup`.
Settings → Backup shows a compact online backup state and last successful upload;
the configured scope, repository, and raw diagnostic are in a native "Backup details"
disclosure ("Review details" when attention is needed). A coverage gap — paths git
already tracks that the scope refuses to commit, so a repository that is also a
checkout is only partly covered — is a neutral note under whatever the state says,
driven by the status's `coverage_gap` count rather than by parsing the `reason`
sentence, and it never reddens a backed-up install (#733). The five-minute cadence is
in the section description. There is no separate backup guide.

For chat rendering changes, verify the compact `Activity` disclosure, `Outputs` placement, readable token labels, keyboard operation, and 44px touch targets at both desktop and narrow-phone widths. Markdown tables should shrink-wrap on desktop and keep readable first-column labels inside a horizontally scrollable table viewport on narrow screens.

For whole-install workspace moves, `tests/test_workspace_move.py` uses a temporary source, target, service definition and operation state; never test by moving the operator's live workspace. The detached worker probes destination write/delete access before draining, and macOS may deny that access without showing a prompt. When destination startup exits with 78 or records a fresh access denial, the operation saves its diagnosis before rolling back; a successful source restart may clear the shared denial notice without erasing that operation evidence. In app mode (Ciaobot for Mac) the engine performs the move itself in the gap of its own exec restart: `ciao.workspace_move_app.before_boot` moves the folder and repoints the pointer before the engine boots, and any boot finding an interrupted move rolls it back before booting the old folder; `tests/test_workspace_move_app.py` covers that side, with real folders and records under a temporary home. It injects record-write failures after the rename (the data must stay under a folder the pointer names), and checks every refusal of a malformed or hostile record with real temporary directories; mutate a guard in `workspace_move_app.py` and one of them must fail. The app-mode request side is `workspace_move_app.record` — the only module that writes an `app=true` record (a source-scan test's `_APP_RECORD_WRITERS` allows exactly that one) — and `drain_then_restart`, which drains chats and scheduled work, writes `stopping` and restarts the engine in place. `verify_after_boot`, started by the booted engine, writes `done` only after `overall_ready` — never before; on a timeout it records `rolling_back` and requests the restart whose pre-boot pass rolls the move back, so an ordinary restart can never read a finished move as unfinished. Run `tests/test_workspace_move.py`, `tests/test_workspace_move_app.py` and `tests/test_macos_service.py` for changes to this flow.

For the receiving half of an engine update, `tests/test_engine_update.py` and `tests/test_engine_update_hop_contract.py` are the contract: launchd, uv, the service starter, the engine's HTTP surface, the clock and sleep are all doubles, so nothing in it may start a real service, move a real environment or open a socket. The durable `com.ciao.recover` agent that the 1.x updater installs before it stops the engine is answered by `recover_apply` (`run-recover`): it takes the lock without waiting, stands down while a swap holds it, never posts, and retires its own job once there is nothing to recover or the rollback has settled. Do not run `run-apply`, `run-recover` or real `launchctl` against your own install to check any of it.

For HTML artifact changes, keep the preview self-contained: inline scripts/styles and `data:` media are allowed, while external requests and `blob:` sources must remain blocked. Use the fixtures under `tests/fixtures/html_artifacts/` plus the focused workspace-HTML tests. The response body carries the injected comment bridge (`ciao/web/artifact_bridge.py`): keep it ES5, marker-tagged, and idempotent, never inject ahead of a doctype (a `<script>` before it renders the artifact in quirks mode), and keep `action: 'ready'` deferred to `DOMContentLoaded` — that message is the parent's only cue to push comment highlights, and anything pushed earlier reaches a frame that is still loading. `tests/test_workspace_html.py` asserts the injection and the header contract together; `web/src/lib/artifactBridgeScript.test.ts` runs the script itself in jsdom for anchoring and highlight behaviour.
For workspace navigation changes, verify that unmodified `1`–`9` keys follow the visible sidebar workspace order, do not fire from text inputs, and keep working in the automations view. The sidebar key labels should remain visible and accessible at narrow widths. An open `AskUserQuestion` card takes those digits over for its own options while it is up (Design System rule S7) and hands them back when it closes, so check both states after touching either handler.
On the home screen, also verify that it shows only the selected workspace's chats (switching workspaces swaps the content) and that arrow keys follow the rendered lane layout: up/down moves between stacked lanes, left/right moves within a lane.
Check the same Home draft across a pane resize. On smaller panes check the pin bar after unread replies and one review summary below chats, including the Usage link. Test a delayed picker save after dismissal and reopening, reorder by drag and by button, and confirm that pinning never hides a pending question or unread reply. Selecting a quick answer must wait for explicit submission.
A memory pass is not a chat row anywhere, so its whole surface is the one
**memory insights** section below the tiers. `web/src/lib/memoryInsights.ts` owns
that derivation — one row per archived conversation, the in-flight archive and the
pass joined, the pass winning the phase, and every label — and
`web/src/lib/__tests__/memoryInsights.test.ts` drives it with no Pinia. When you
touch it, check the overlap case (an archive request still in flight while its
pass is already running must stay ONE row), the fallback (no pass yet, so the row opens
the archived transcript), the dead entry (no file and no pass, so the row is
disabled), the counter rules (`chatIsAttentionItem` is what the Home nav badge
and the lane status sentence both ask, and it is false for every pass, blocked
or not; the row's own blocking phase carries that signal), and that a declared
pass never reappears in `activeChatsAll`, `projectChats`, `totalUnread`, the
sidebar or a schedule target. A pass is silent on every notification surface
too — toasts, the notification inbox, the bell and OS badge, and the menu bar —
even when blocked; `isMemoryPassChat` takes the project as its fallback so a
malformed helper in a Memory project cannot start notifying again. That
malformed-helper pass is the exception in the display filters: because it has
no memory-insight row, it must stay in `activeChatsAll` and `projectChats` so its
pending question remains reachable, while `projectNeedsInput`, unread and every
notification predicate still exclude it by project kind. The project kind is a
signal the app owns, so the engine keeps it true: **the Memory project holds
the engine's own passes and nothing else.** `create_chat` refuses an ordinary
chat there (`MemoryProjectRefused`), `update_chat` refuses to move one in, a
fork or a continuation of a pass is placed in the workspace's General project
instead, the create route refuses a client-supplied `memory_pass` helper, and
the agent surface reports the refusal as `invalid_project`. Without that, a
client could silence any chat it created by moving it into the Memory project
or by labelling it a pass. A routine is a target like any other, so the same
rule reaches the scheduler: `prepare_schedule_chat` refuses a target the app
will not run in, and the refusal is raised rather than swallowed — the caller
has to record it, because a run that never happened is not a run and a
one-shot entry that never ran must not be consumed. The scheduler's tick
catches it, records the entry as failed and carries on with the other due
schedules (one entry that cannot run must not take the rest of the tick down
with it); the interval path disables the entry with the reason. The dispatch
checks the target before a routine's command runs, and the schedule routes
refuse such a target with a 400 that names the reason — while still letting
an existing invalid routine be paused or retargeted. A user project called
"Memory" is not the app's own: only the kind is the discriminator, and a
schedule whose project id decayed recovers to the user's project. A pass's own archive is
not a second row: `memoryInsights` skips any chat
that is a pass when reading archive state.
For Chat details changes, verify the docked rail and narrow-pane drawer together: both render `AgentContextSection.vue`. The × closes the surface; the ⓘ tab reopens it, restoring focus between the rail heading and chat-body tab. Project context is readable prose with file mentions linked in place, resolving the canonical filename to its full path without a separate link row; token estimates count the sent capsule.
For task-board layout changes, preserve To do, In progress, In review and Done on every width: fixed 310px lanes side by side that scroll sideways when they do not fit, with Done behind a tab at the end of the row. A status filter selects one group; horizontal drag and Shift+Left/Right movement are only available while columns are side by side. Earlier done tasks remain behind Show all. Card and lane reordering runs on pointer events and `setPointerCapture`, so a test of it drives the grip with real mouse or touch input (`page.mouse` down, move, up, as in `web/e2e/specs/task-board-reorder.spec.ts`) or with the keyboard; a synthetic `dragstart` or `draggable` check never reaches the engine. For any grip, lane or motion change, also check the 44px coarse-pointer targets, reduced motion (the placeholder stays, the travel goes) and browser zoom. Run these specs against the fixture server that `web/e2e/support/app.ts` boots, never against a live engine.
For composer drag-and-drop changes, test the desktop-drop grant path end to
end. Document drops preserve the source format and return
bounded opaque file references rather than absolute paths; the server expands a
reference only when building the provider prompt. The generic ProjectView
upload remains unchanged. *Use in place* needs the Mac app on its own engine
(a browser never sees a path). From `mac/`, build the candidate with
`scripts/package-app.sh` and launch the signed `Ciaobot.app` from its output
directory (see [local packaging](../mac/docs/reference.md#packaging-a-local-ad-hoc-signed-build)).
Select the bundled engine, then drag a file and a folder
from Finder onto the chat's **Use in place** zone, check both paths are editable at the caret,
nothing lands in the project folder, and the sent message names the real paths;
then drop on **Attach a copy** and check the old upload still runs. The
composer's one paperclip **Attach** button opens the same two choices as a
menu: check Enter then ArrowDown then Enter reaches *Use in place*, and Escape
closes the menu with focus back on the paperclip.

For security changes, the boundary is one origin and one session: every
`/api/*` route needs the signed cookie (minus the small public allowlist in
`ciao/web/auth.py`), every `/ws/*` handshake is checked for same-origin before
the session, and every state-changing `/api/*` request must present a matching
`Origin`/`Referer`. The loopback-only set (`_LOOPBACK_ONLY_API`, the update
drain and the local feed) is gated on the TCP peer address plus a loopback `Host` and a same-origin `Origin`/`Referer` when present; the peer alone never grants it. Do not add a capability or an origin exception for a page the model or
a remote browser can influence. Auth/origin coverage is in
`tests/test_auth_security.py`; hostile artifact coverage is in
`tests/test_workspace_html.py`. This does not yet confine broad file endpoints,
isolate browser storage/service workers, or replace the host password protocol
with revocable per-device credentials; those remain follow-up work for #546.

The completed-reply mention route (`/api/chats/{chat_id}/file-paths/resolve`, #2118) is a security-sensitive surface and needs a PR-scoped security review before merge. Its focused regression command is `PYTHONPATH=$PWD .venv/bin/python -m pytest tests/test_chat_file_mentions.py -q`. Root-isolation tests must build real config layouts (legacy and migrated receipt) and must not monkeypatch `agent_root` or `workspace_vault_root`, because a stub can agree with itself about a layout the engine never produces.

### Checking weekly opportunities

Run `pytest tests/test_task_learning.py tests/test_learning_opportunities.py
tests/test_stock_package.py tests/test_skill_proposals.py tests/test_changes_feed.py`.
The first two exercise the read-only review on disposable task boards and
proposal folders. Check `ciao learning-digest` in an isolated configured
workspace before testing the weekly prompt. It does not create proposals.
For a shadow review, compare `shortlist` with the original project objectives
and existing schedules. Record missed dependencies, duplicate offers, unsupported
inferences and any leaked prose. An empty shortlist is valid.

For interaction changes run `pytest tests/test_interaction_learning.py
tests/test_reply_suggestions.py tests/test_archive_suggestions.py
tests/test_mcp_agent_transport.py`. The chat registry retains at most 48
category observations per chat, dropping old entries on the next observation.
Weekly Care considers the last 30 days in the same workspace lifetime and
project. It sees action categories, verified picker names, context counts and
review outcomes. No transcript backfill. The interactive model can classify
the current request and its next decision with `chat {action:'interaction'}`.
It uses the existing conversation in any language, emitting short generic
English labels from `interaction_learning.CATEGORIES`. Unrecognized tokens
are rejected before staging. Untagged turns use a small English vocabulary; unsupported
wording often becomes `other`. A published
offer can be offscreen; it does not establish a view, refusal or preference.

`interactions.evaluation` is a chronological replay on spontaneous replies.
Each chat votes once per situation. Compare `correct` with `baseline_correct`
on the same `predictions`, and check coverage against `opportunities`. An
abstention is not a hit. The baseline uses the most frequent follow-up in
other chats in the project, sampling each situation once per chat and excluding
opening prompts. The candidate needs five previous votes for the
same response and at least 80% agreement in that situation. Care can consider
a proactive timing proposal only after 20 predictions, 80% accuracy and a
strict improvement over the baseline, with separate support for the specific
action and stage. Neither score
enables automatic replies. Confirmed preferences use the normal managed
memory review and are context for optional choices only. Preserve the native
provider question protocol for answers required inside a live execution.

To benchmark a release, record the digest `interactions` before and after a
fixed window per installation. Use `evaluation.opportunities`, `predictions`,
`correct` and `baseline_correct` for coverage and lift. Compare the same
project, situation and command using `interactions.benchmarks`. A model
shortlist can yield one optional command after at least 25 distinct chats
(five prior votes and 20 scored predictions), 80% agreement and a passing
replay. Once five chats have responded to that command offered alone in the
same situation, at least half choosing something else suppresses it.
Separate bare command matches from modified
requests. Counts from `sources` distinguish `published`, `selected`, `edited`
and `alternative`; they are events, not unique people or impressions. A
published suggestion followed by silence provides no evidence of acceptance.
Archive outcomes are separate; command-driven archives are never a positive
signal. Run the `learned` case of `test_sdk_archive_suggestion` to exercise
the managed transport, eligibility, delayed publication and picker lookup
with synthetic data before comparing real installations.

Memory → Changes reports the last 30 UTC calendar days. Task counts use recent
updates and open tasks due in the next seven days; completions must fall in
the 30-day window. Proposal counts refer to
files created in that window and their current status. A rejected proposal
still consumes a weekly slot. A missing count means coverage was insufficient
or reuse was unobserved. A task's `Procedure: <skill-slug>` progress line links
an owned skill without storing another copy of the task. Count confirmed reuse
only when the person's approval reason contains a `Reused: <skill-slug>` line matching a recorded procedure, with
no rejection, reopening or agent completion. A missing decision is not approval.
The approval sheet sends the optional feedback once as `resolution`. Only
explicit reuse confirmation populates `reason` with the matching marker.
Text typed in the feedback field cannot confirm reuse. Activity, draft
creation, approval and verified execution are separate signals.

### Linked-brain findings in Workspace Care

After a clean, still-current Workspace Care turn, the engine can sample a
bounded page from enabled, pinned links in that workspace. Sampling runs
outside the chat, without provider calls or edits to shared notes. Care matches
literal topic phrases against paths and text, with exclusions taking priority.
Findings such as duplicates or conflicting decisions describe the sample only.
Project-scoped links return aggregate counts only: no Queue rows, note
locators or persistent review cursors. Check both scopes with
`tests/test_shared_brain_review.py` and `tests/test_managed_memory_queue.py`.

For workspace-wide links, only flagged candidates can supply Queue evidence.
A page advances only when its exact revisions can
still be acknowledged and the corresponding reference-only Queue rows are
durable. The Queue uses workspace lifetime, link identity and relative note
locator for source identity, with a separate revision for the sampled bytes
and filesystem identity. A private installation key signs the workspace and
link lifetimes, locator and revision. A write failure leaves the page pending;
reusing an existing capture syncs its partition before the page can advance.

The Queue does not store a copy of the team note. **Read linked evidence**
checks the proof before opening the registered source, then builds the
read-only, uncached browser response under the same registry guard once the
exact revision matches. Linked evidence is unavailable to chat or provider
dispatch. Staging rechecks the revision and clears the private locator. Discard
or link revocation clears it, and retention clears expired locators after
seven days. Opaque deduplication and human-authored decision receipts remain.
A committed unlink or rename also prunes the revoked link’s private checkpoint
paths, preserving other cursors and opaque receipts. A refused rename leaves
the old registration and its active evidence intact. Before a rename commits,
it durably removes only dormant destination keys that could otherwise regain
read authority. Maintenance retries interrupted post-commit cleanup.
A paused link cannot be re-enabled until its old locators and checkpoint paths
are durably cleared. A checkpoint retry syncs the parent directory even when
an earlier rename already made the pruned state visible. The same source
revision stays deduplicated; a changed revision can be reviewed again.
A linked finding does not authorize a write to either vault.

### Testing untrusted text guards

When bounding, redacting, filtering or fencing untrusted text, assert what
reaches the next operation (the filter, fence or builder), not just what the
finished output contains. For filter-before-limit behavior, supply more
inputs than the cap and arrange them so limiting first would drop valid input.

## Quality gates

For task progress/history changes, run `tests/test_task_updates.py`,
`tests/test_task_log.py`, `tests/test_task_resolution.py`,
`tests/test_task_markdown.py` and `tests/test_task_board_store.py`. Progress-note
coverage must preserve literal section markers, encoded marker text and old
unversioned items through add and edit operations.

Backend type-checking, coverage, and dependency audits run in CI and are also available locally via `scripts/dev-commands.sh`:

```bash
scripts/dev-commands.sh typecheck   # mypy ciao (blocking in CI)
scripts/dev-commands.sh coverage    # pytest --cov=ciao --cov-report=term-missing
scripts/dev-commands.sh lint        # eslint over web/src (advisory in CI)
scripts/dev-commands.sh audit       # pip-audit + npm audit (advisory in CI)
scripts/dev-commands.sh all         # everything above
```

`mypy ciao` is a blocking CI step — keep it green (config in `pyproject.toml` under `[tool.mypy]`). The frontend lint and both dependency audits are advisory (`|| true`) so a fresh upstream advisory can't block a release; review their output rather than ignoring it. Install `pip install -e '.[test]'` (Python) and `cd web && npm ci` (frontend) to get the tools. A `.pre-commit-config.yaml` wires trailing-whitespace/ruff/mypy/eslint hooks for `pre-commit install`.

### Vault lint

`ciao vault-lint` is a read-only, deterministic check for the Markdown vault.
It validates the frontmatter on each page, including a non-empty string
`type`, and reports broken relative Markdown links, orphan pages, and
duplicate stems. Relative Markdown links are the vault's only cross-link
dialect, so there is one broken-link bucket, not one per dialect. `INDEX.md`, `MEMORY.md`, and `log.md` are exempt
from the frontmatter requirement. External URLs, absolute paths, and anchors
are not treated as vault links.

A vault can list generated files in a `.ciaoignore` at its root: one glob per line, `#` comments, gitignore-style (`*` and `?` stay within one path segment, `**` spans directories, a pattern without `/` matches at any depth, a trailing `/` matches a directory, case-insensitive, no `!` negation). Matching files are skipped by `vault-lint`, `os-audit`, the orphan and duplicate checks, `INDEX.md` and the Memory Map, but stay valid link targets. Search indexing does not read it. `vault-lint` also skips the engine's own `Workspace/` files (`vault_lint.GENERATED_WORKSPACE_FILES`) without a `.ciaoignore` entry.

Use `--vault-root` to choose a vault. Otherwise it uses `CIAO_VAULT_ROOT` or
`./memory-vault`. A clean scan exits 0. Findings, a missing vault root, or an
incomplete traversal exit 1. It never reports a clean vault when it could not
inspect every path.

### Proposal files and the Unsure list

For checked legacy Unsure rows, `ciao unsure-check --vault-root <vault>`
returns checked exact lines and deterministic eligibility without changing the
file. Care rechecks before each application and leaves incomplete rows checked;
the browser tick endpoint uses the same predicate under the queue lock. The
checker guides the prompt-driven Care step, not a sandbox: provider file tools
can still write independently and external edits can race a check.

Memory is written directly and Git is the record, so there is no review queue. A durable proposal that needs the person’s decision uses one line on `Workspace/Unsure.md`; a genuine unresolved durable conflict uses a `- Discuss:` bullet that cannot be ticked. In `ciao/unsure_list.py`, `append_unsure` takes the file lock from `ciao/file_kernel.py`, skips an item already on the list and refuses credential-shaped text; `read_list`, `change_line` and `restore_line` serve Memory · Unsure's `GET`/`POST /api/memory/unsure` under the same lock, naming a line by a hash of its text. A skill edit, guide edit, upstream issue or note retirement is a proposal file `Workspace/Proposals/<slug>.md`; `ciao proposal-check FILE [--json]` (`ciao/proposal_files.py`) prints every problem in it at once and never edits it. The line format, the table of what a ticked line means and the proposal front matter are in the stock memory guide (`references/unsure-and-proposals.md`), and `tests/test_proposal_files.py` and `tests/test_unsure_list.py` pin both. Nothing drains the legacy review files any more; they stay as history, and `references/drain-legacy-queues.md` is a retired one-line stub.

### AI OS audit

`ciao os-audit` checks required workspace roots, vault frontmatter, relative
Markdown links, orphans and duplicate stems, skill budgets,
instruction clashes, bounded-memory hygiene, pending memory proposals, and
failed background jobs. Human-readable Markdown is the default; use `--json`
for automation. A vault scan that cannot inspect all paths is reported as an
audit error, not as a healthy result.

The status and process exit code are a stable contract:

| Status | Exit | Meaning |
|---|---:|---|
| `healthy` | 0 | The scan completed reliably and found no actionable items. |
| `needs_attention` | 1 | The scan completed reliably and found actionable items. |
| `error` | 2 | Required evidence could not be inspected reliably. Findings may still be present, but the report is not a clean bill of health. |

For scheduled Workspace care on a Mac running the engine, **Settings → Preferences → This Mac → Keep this Mac awake** in the Mac app prevents idle sleep while the app runs. A remote engine still depends on its own computer's power settings.

The daily `system-memory-curation` schedule is presented as **Workspace care**. The packaged default is 06:00 UTC, a European morning (07:00 or 08:00 in Zurich, but 01:00 in New York); onboarding's care stage shows the row's stored schedule and saves only a change the person makes there, and the time can also be changed any time in Automations. The scheduler fires only while the engine runs and catches up only the latest missed slot at startup, which is why care should run when the computer is usually awake. The packaged definition stays in UTC rather than the machine's zone: it carries one IANA zone, the engine has no portable way to read the host's zone name (Windows has no `/etc/localtime`), and a server install's zone is not its owner's. The packaged time applies to every row whose overlay stores no `daily_time_utc`/`timezone_name` — an install that never ran onboarding, a journey that kept the schedule unchanged, or a headless setup; a time or zone set explicitly in onboarding, Automations or the `schedule` tool is stored and kept. When an update restart cuts off a care run, startup records it as failed and catches it up once; if that recovery is also cut off or fails, that day's care is lost until the next slot, and the next report lists the open step ids under `Interrupted last run:`. A known edge of the timing: west of UTC, when a person sets a local morning in onboarding after that day's 06:00 UTC slot already fired, the first local morning can be skipped (the slot for that day counts as served). Its packaged prompt (`ciao/stock/schedules.json`) is a short orchestrator over a dynamic checklist, not a procedure. The run: (0) a preflight snippet starts with the `{{ENGINE_PATH}}` token (expanded by `core_prompt.resolve_prompt_asset_paths` to `export PATH=<engine bin dir>:"$PATH"`, so it checks the engine that launched the run, not an older `ciao` the agent shell's rc files put first on PATH), prints `command -v ciao`, checks that this `ciao` has every subcommand and key flag the run uses, and on any `missing:` line reports one clear error naming the `ciao` it checked (or none found); (1) an old report with an open `- [ ]` line marks an interrupted run, whose ids go under `## Notes`; cheap read-only commands decide which steps are due (Unsure ticks, region `pct` of 85 or more, eligible stale notes, and weekly hygiene, guide review, opportunities and decision rules; the retired learnings, second-look, closed-tasks and legacy-queue drain step files are one-line stubs kept so links in old reports open, and a retry line naming them is dropped, never dispatched) and write `Workspace/Care-Report.md` fresh, one `- [ ] <step id>: <what> (why due)` line per due step; (2) each step runs in a fresh subagent, one at a time, whose prompt carries the same `ciao_path=` export line (the preamble has the subagent start every `ciao` shell command with it) and otherwise only points at the shared `step-preamble.md` and that step's file under `ciao/stock/skills/ciao-capabilities/references/memory-operations/references/` (each file starts with `# Step <id>:` and has Inputs, Procedure and Done when). Hygiene rebuilds the index, audits, fixes what its table settles without judgment (a canonical `type:`, a missing type or front matter in a category folder, a dead link with exactly one matching note, an orphan linked from its most related note; at most 25 notes, every replaced line in the undo log), writes one `skill-edit` proposal per over-budget skill, re-audits, and writes the `## Hygiene` section itself; its Verify checks that the fixed findings left the re-audit; (3) the orchestrator runs the step file's `Verify:` command itself and ticks `[x]` only with evidence plus the verify output (a subagent's `done:` alone is not enough), otherwise blocked `[!]` after one re-dispatch; a provider with no subagent tool runs the step file inline; (4) the run does not end while a `- [ ]` line remains; (5) a completion check re-reads the report, appends `## What needs you` and `## Notes`, and the reply is 3 to 6 short lines, `Care finished: N of M steps.` and how many things need the person, then only those, each naming the app's button (no step ids, no file edits by hand). A needs-you item follows one standard, defined in `step-preamble.md` and worked through in `curation-report-example.md`: one decision in at most two plain sentences (no step ids, field names, verify output or retry counts), ending in `(path: <vault-relative path>)` so the app picks its button from the path, never from keywords; open Unsure lines are one item, hygiene findings one item, and anything the person need not act on (a cap that left work, a retry, a count) is a step's `note:` and goes under `## Notes`. Each step file gives its `needs you:` lines in that form with their path, the orchestrator copies a line that follows the standard and rewrites one that does not, then runs the preamble's one-line `awk` self-check over the section (it prints items with backticks, `[x]`/`[!]` markers, retry counts, step ids or field names, over 250 characters before the path, or with no `(path: …)` tail, and a `missing:` line when `Workspace/Unsure.md` has open lines but no Unsure item exists), rewrites what it prints and runs it once more; `tests/test_stock_package.py` runs that check against the example and the three items of a real run that missed the standard. The parser also takes an item's first backticked vault path when the tail is missing and its backticks pair up (see `ciao/care_report.py`). Care scans for stale notes every day and re-checks at most 10 eligible notes (about 80 tool calls) in that workspace, oldest first. A blocked stale step waits until the next daily run instead of going into weekly retries. The stale step sets a note's `updated:` to today only after every fact bullet carries today's `[verified:]` stamp, since `find_stale_notes` ages a note by `updated:` (else the file's mtime); its Verify checks the dates and fact stamps on fully verified notes separately from checking that all reviewed paths left the eligible list, and that `Workspace/.care-stale-checked` (`<path> | <date>`, one line per note checked) has today's line for each, so even a note left doubtful is skipped for 30 days instead of being reviewed again the next day. Because a note without `updated:` is aged by mtime, the preamble makes every care edit to such a note first write `updated:` with its pre-edit date: no edit makes a note look freshly checked. The weekly cadence is carried by a `Weekly done: YYYY-MM-DD` line in the report, copied forward because the report itself is rewritten on every run, and advanced only on a run where the weekly steps were due (whichever weekly lines the checks produced) and every weekly line is `[x]` or `[!]`. On every run the `Weekly retry: <id>=<runs>` header line is rewritten: a weekly step still `[!]` after its retry is added or its count raised, a step that succeeded or is no longer due is dropped; on the following runs only those ids get a weekly line again (not the whole batch), until the step succeeds or has been blocked 3 runs in a row, when it stays `[!]`, is listed under What needs you with its reason and leaves the retry line. Sections after the checklist (such as `## Hygiene`) use plain bullets, so the app counts only the checklist's checkbox lines. `tests/test_stock_package.py` and `tests/test_cli_docs_drift.py` pin the step ids, the line format, the no-tick-without-evidence rule and that every named file and command exists. Packaged system definitions are read from the wheel, so an installed schedule row picks the new prompt up on update with no row change.

### Weekly category review

The final hygiene refresh uses `vault-index --write --format category-review`.
It reuses the refreshed entries, including for privately indexed vaults.
Refresh receipts stay on stderr; stdout contains up to 12 groups of at least
five distinct notes each, with type counts and up to three sample paths.
The scan groups by workspace and filename word or tag, using the parent
folder for numeric filenames. It reserves space for patterns inside broad
types. These counts are leads, not audit findings.

The hygiene step checks examples against the vocabulary and prior offers
before proposing at most one change. New categories use discussion-only
`category:` questions in Unsure. Advice on existing types or tags stays in
the report. `Workspace/.care-categories` preserves the filing rule and
equivalent terms after dismissal; it grants no permission to edit notes.

### Bounded-memory rot audit

`ciao/memory_audit.py` checks whether the content of the always-loaded
`ciao:memory` / `ciao:profile` regions has rotted, as opposed to the mechanical
checks (caps, expiry, exact duplicates) that `audit_memory` already ran. It rests
on one rule: a remembered fact is either **state**, a current value that gets
replaced when it changes, or an **event**, a thing that happened which gets
appended to a log and never edited. The regions are a state surface.

The memory write policy is described in `docs/ARCHITECTURE.md` under "Memory
write policy"; `ciao/memory_policy.py` holds the capsule's stable provenance
marker. The region cap is **advisory** on every path (a write goes through and
reports `over_cap`). A scheduled chat raises approvals like any other chat;
the dispatcher records the pending run as `skipped` and leaves the request
for the operator.

Three detectors, all model-free, because a model asked to tally a few hundred
entries returns a confident number and a different one tomorrow:

| Detector | Finds | Counted as actionable |
|---|---|---|
| `event_shaped_entries` | Transcript residue: `User said ... -> assistant ...`, leftover `[idx=]` citations. Belongs in `Workspace/Learnings.md`. | Yes |
| `stale_path_entries` | A cited path that does not exist. The only detector with hard evidence. | Yes |
| `superseded_state_candidates` | Two entries asserting state about one subject, meaning a value was appended instead of replaced. | No |

The detectors are tuned for precision over recall: one that cries wolf trains
the reader to skip the report. Two consequences worth knowing before you widen
them. A file extension alone does not make a token a path, because the engine
and vault live in sibling repos and a correct entry may cite `ciao/cli.py` from
the vault repo, where no `ciao/` exists; a token must be explicitly rooted
(`~/`, `/`, `./`) or start at a directory that exists in this workspace. And a
path outside both the workspace and `$HOME` is counted as unverifiable rather
than stale, since it may belong to another machine. `paths_checked` and
`paths_unverifiable` are reported so an empty finding list is never mistaken for
full coverage.

`superseded_state_candidates` is deliberately excluded from `total_issues`,
matching `rule_overlaps_found`. It is a judgement the user may legitimately
decline, and a finding that can never be cleared would pin the whole audit at
`needs_attention` until people stop reading it.

The same state/event rule also decides how **age** is read on vault notes: an
entity note (person, project) asserts current state, so going unverified past
its review horizon is a review candidate; logs and journals record events,
which never go stale. One predicate, `memory_audit.note_verification`, ages each note from
frontmatter `updated:` (a deliberate "I re-checked this" claim) or file mtime,
against one horizon for every note, `memory_audit.NOTE_REVIEW_DAYS`: a note is flagged at 30 days or more, not before;
types are resolved through the vault's alias table; `log`, `journal` and `workspace`
exempt — flagging an inbox for being an inbox is noise). `find_stale_notes` and the Memory Map share `note_review_due`: `never_aged` excludes `Workspace/`, templates and completed projects. Each vault's `Workspace/.care-stale-checked` defers reviewed paths for 30 days, even if full verification was impossible. The daily `system-memory-curation` scan uses the workspace vault explicitly. The Map counts all eligible notes in active categories, while Care takes the oldest 10 per workspace. Neither the cooldown nor that limit changes fact coverage.

### Creating a note: `vault {action:'create_note'}`

The managed `vault {action:'create_note'}` tool is the one way an agent makes a vault note
(`ciao/note_create.py`, `control_plane.note_create`, the `note_create` operation,
`_WRITE` so plan mode refuses it). The type is checked against the vault's
category registry (`load_entity_types` on the agent vault root); the note lands
under the workspace vault root in the category's folder, or in `--path`, a
vault-relative folder, which a category with no folder requires. The description
and body come from files inside the workspace (`--description-file`,
`--body-file`), confined by `_safe_relative` and capped at
`MAX_NOTE_FILE_BYTES`, so prose never travels as an argument. The file is opened
exclusively: an existing note is `note_exists`, never overwritten. The search
index is not refreshed; `vault {action:'search'}` indexes on every query. Tests:
`tests/test_note_create.py`, `tests/test_agent_surface.py`.

`ciao memory-audit` reads one file and skips the vault scan, so the daily
`system-memory-curation` schedule can afford to call it and fix what it finds.
`--with-vault` adds the note-aging pass (still informational, never changes the
exit code). Exit 0 clean, 1 findings, 2 a region could not be read.

### The entry-level detector

`memory_audit.note_entry_coverage` is the one function that decides which list item inside a note is overdue (each item ages from its own `[verified: YYYY-MM-DD]` stamp, the note's date is only the fallback). `os-audit` and the Memory Map both read it, so they cannot disagree about which fact is due; a paragraph, table or quote is reported as not measurable rather than as clean. The tests are `tests/test_memory_audit.py` and `tests/test_vault_graph.py`.

## Skills, subagents, and slash commands

To use a contributor skill in a project, link its checkout and type `/name`
in the composer. `ciao/web/commands.py` reads `skills/<name>/SKILL.md`
directly for that project. Leave these skills out of startup sync. Use a
single ASCII alphanumeric name (hyphens and underscores allowed after the
first character, 128 characters maximum) matching any frontmatter `name`.
The reader skips links, empty bodies, invalid UTF-8, files over 64 KiB and
`user-invocable: false`. Place `/name` at the start or after whitespace;
sentence punctuation may follow it. Composer references, Markdown code and
block quotes are skipped. More than 32 distinct candidate names disables
expansion for the turn. Complete skill blocks are added in mention order
until the next would exceed 128 KiB, including labels and paths.
Test discovery and ACP prompt delivery together
with `tests/test_commands_api.py` and `tests/test_agent_request_linked_repo.py`.

No slash commands are bundled. `/remember` was removed first: its installed
copies and stock markers remain in the workspace, where ordinary command sync
and discovery still apply (see the upgrade guide for manual removal).
`/interrogation` is listed in `RETIRED_STOCK_COMMAND_DIGESTS`, so sync removes
an installed copy, and its marker, while its bytes still match the marker or
a shipped revision; an edited copy stays as a workspace command.

Packaged generic skills live in `ciao/stock/skills/` and are installed into every workspace's `.claude/skills/` by `ciao sync-skills` on startup. The install root of a multi-workspace install is not a workspace and is never seeded: startup (and `ciao sync-skills` run from it) removes the marked stock copies an older version left there, because providers still discover a parent directory's `.claude/` assets. This includes Ciaobot-specific skills (`ciao-capabilities`, `workspace-authoring`, …); Ciaobot troubleshooting is a reference under `ciao-capabilities`. In a **workspace**, user-owned skills live in `skills/`, project agents in `subagents/`, and slash commands in `commands/`; `ciao sync-skills` mirrors them into the generated `.claude/` directories. A workspace skill with the same name as a packaged one overrides it. A workspace-owned `ciao-capabilities` override replaces the installed skill and its references. Durable-memory procedures are loaded separately from the engine-managed package, so the override does not need to copy them.

The former stock `ciao-cli` skill is no longer packaged. Existing workspace
`ciao-cli` entries, including marked legacy copies and links, are left untouched
by sync; they may still be discovered by providers. If there is no existing
entry, a workspace-owned skill of that name can still be linked normally.

No subagents are packaged by default. Attended vault writes and proposal handling use the durable-memory guide under `ciao-capabilities`; the Workspace care schedule carries its own unattended rules and runs vault writes sequentially in its own chat. Reading tasks use the provider's own web-fetch. Startup sync prunes retired stock-managed `memory`, `researcher`, and `secretary` from generated Claude/OpenCode inventories; custom subagents and unmanaged agent files are left alone.

### One-shot model output

`ciao/providers/oneshot.py` returns model text over ACP. Every one-shot caller
that expects JSON must parse and validate it locally before using it. This
applies to every provider and caller: a prompt asking for JSON does not
establish a schema contract. Handle malformed JSON and JSON with the wrong
shape through the caller's failure path.

One-shot plan mode and an empty working directory do not establish a
tool-free session. `require_selected_model=True` refuses to send the prompt
if the adapter cannot confirm the requested model (including resolution of
a supported tier alias); it does not change tool availability.

#### Memory Queue extraction foundation

`CaptureStore` is the only post-archive memory path; the attended memory-pass
coordinator is gone. A producer calls it only on a newly observed source event with authoritative
workspace lifetime, object and event IDs, the event's resolved model route,
and already selected evidence. Each store requires a persisted
`WorkspaceConfig.lifetime_id`; its private partition is independent of the
workspace name and no operation opens another lifetime's receipts. On access
the partition lock clears its single staging file if a writer died before
replacement. It does not look at historical files. Duplicate delivery
returns the first receipt, including the initial privacy decision and route.
Explicitly private events keep a receipt without evidence. Other evidence is
bounded and redacted on a best-effort basis; callers still own source selection.
The managed Queue admits evidence from newly committed chat archives, task
completions and project closures. The archive writer selects interactive text
from its current transcript input using the engine-recorded origin and offset
into the display prompt; it never guesses where an injected capsule ends.
Attended engine wakes, retries, mixed-origin sends and older turns without
trusted provenance are excluded from evidence. A parked entry without an
explicit human provenance marker still sends normally after restart, but it
cannot contribute evidence. Project closure captures the closing note and
newly archived eligible chats with their normal chat capture IDs. In a partial
close, only chats whose archive and removal were committed contribute. There
is no historical rescan. Task evidence is the recorded completion resolution;
agent-relayed resolutions receive content-free receipts.

Staging drops the raw evidence snapshot and preserves its ID. Discard evidence
replaces an unstaged snapshot with a content-free receipt (no route or evidence
time), without touching the source archive. Explicit chat deletion also writes
this receipt before deleting an archive, even if capture delivery has not run
yet. A busy registry or partition returns a retryable conflict before deleting
the source. Redelivery, dispatch authorization and retry honor the tombstone. An
already authorized transport request cannot be recalled, but its result cannot
settle against the tombstone. Staged proposals and their decision/application
audit are independent records. The archive hook, task completion (including
delegated-task approval), and project closure no longer enqueue the legacy
writing pass. Old pass chats remain readable and cannot start new turns.
The `memory learn` command and its MCP tool are removed.
`Workspace/Learnings.md` and legacy review records remain history. Packaged
Care still honors existing Unsure decisions and maintains existing memory;
it does not drain legacy queues or revisit old tasks or archives for admission.

`run_extraction` requires an exact route in an engine-supplied transport
registry. `unavailable` leaves the capture intact. A durable claim keeps the
snapshot until settlement and a per-capture process lock prevents overlapping
dispatch. After a process exit or ambiguous timeout, the next invocation may
make one recovery attempt using the same snapshot, route, and request ID.
Only the current attempt can settle and stage proposals. Each extracted item
must carry a `basis` (`user_said`, `observed` or `inferred`); a missing or
unknown basis makes the whole reply `invalid_output`. Schema 6 rows store it;
schema 5 rows and user-staged proposals have none. If the retry budget
is exhausted, `interrupted` retains the evidence for reconciliation. Remote
deduplication after uncertain delivery requires the registered transport to
honor the request ID; it is not provided by the local lock. There is no
application operation.
If cancellation wins before control enters the transport, the worker restores
the attempt budget under the capture lease before releasing it.

`ciao/memory_queue_drafting.py` supplies the production transports. After a
clean Care run it drafts from the newest waiting evidence, at most 30 captures
per run, one call at a time and detached from the run. A failed call gives the
claim back and the evidence keeps waiting; two failures in a row skip that
provider for the rest of the pass, and the other providers continue.
For a chat excerpt the request pairs each message with the shortened reply
before it (`memory_queue_conversation.py`), read from the archived transcript.
Messages must reproduce the stored excerpt exactly; otherwise the excerpt is
sent alone. Replies are redacted whole, then cut to 700 characters each and
24,000 in total. The instructions allow a fact only when the person stated or
confirmed it. Replies are never stored in the Queue.
Results appear as the `memory_drafting` job; `extra.unreachable` lists the
captures whose call failed, which Captured activity marks for retry. Care chats have general writing
tools, so they never receive raw managed Queue evidence.

Register a provider only once its requests exclude native tools, MCP, and
executable hooks or extensions **before** evidence enters the session, and it
confirms the selected model. Check it on the wire: point the provider at a
loopback model, call `run_oneshot` with the transport's environment and read
every request body, including title generation. On 2027-01-01 Claude Code
2.1.358 and OpenCode 2.7.0 sent no tools. Claude uses its one-shot options and
may send the text to its own small title model. OpenCode runs with an empty
configuration home, a deny rule for every tool and no title agent, so user
plugins and provider overrides are not loaded. A model that exists only in the
user's OpenCode configuration is therefore not confirmed and its evidence
waits. Codex and Antigravity have not been checked and stay manual. Organization
managed Claude settings still apply.

**Memory → Captured activity** (`/memory/activity`) is where people review
excerpts and draft proposals. Managed proposals and questions that need a
decision also appear in **Memory → Queue** (`/memory/queue`).

In Captured activity, **Draft in chat** opens a fresh, editable draft in the
owning workspace's General project using its normal provider settings. Only
the person sends it. The engine supplies the starter text and keeps the
capture ID and workspace lifetime on the chat. A browser Send or **Retry now**
for the current retry ID rechecks the capture and adds its evidence as a
separate, fenced part of the provider request. The composer, transcript,
journal, and saved retry prompt carry none of the attached text. Timers hold
the retry for the person, regardless of the saved unattended flag; session
recovery cannot start the bound draft. After success the engine clears the
held retry and releases the attachment. The unchanged engine starter on that
annotated turn remains visible but is not archive evidence. Edits, follow-ups,
and the same words sent in an ordinary turn remain eligible.
The chat has ordinary permissions; its reply neither stages nor applies a
proposal. The person uses **Draft proposal** to save any suggested statement
against the original evidence.

New packaged Care runs stamp their fresh chat for current retry admission.
Older Care and legacy-pass retries are stopped before scheduling or replay,
including a saved retry already linked to an automation run. Their old chat
history stays readable. Run Care again opens a current chat.

Memory · Queue shows pending, dismissed, approved-unapplied and retained archived
proposals grouped by source. The group ID identifies a workspace lifetime and
source object (including source kind); each entry keeps its event identity,
proposal ID and revision.
Approve only marks `approved_unapplied`. A stale write is refused unless it
repeats the last matching decision. This does not replace the existing PWA
proposal-file or Unsure feeds.

On the device running Ciaobot, **Review note to create** in Memory · Queue opens
a separate confirmation for an approved revision. The `create_note` action accepts only a title and the
exact approved body, and derives a new `Memory - <title>.md` note in the
workspace's own vault using the normal note name and frontmatter rules.
Shared, overlapping, outside-install, and different-device vaults are refused.
The engine holds registry and partition ownership, prepares and fsyncs a private
file, and records a private intent before an exclusive hard link publishes it.
It records success only after syncing the destination directory and verifying the
visible directory chain and published artifact. The chain check and the hard link
are separate operations: an independent rename between them can leave a note in
the directory held open by the engine. If the post-link check sees that the
directory is detached, no success receipt is written. The engine leaves both
the linked note and any files in the replacement directory alone. The checks
sample attachment; they cannot rule out a move away and back between checks.
An interrupted operation keeps its ID and a private link to the staged inode.
It can finalize only against the original directory, inode, and bytes.
If proof is missing or changed, it stays unconfirmed. Recovery never recreates,
overwrites or deletes a note. Replaying a
committed operation returns its saved receipt, even if the user later removes
the file. Memory · Changes and Usage read committed user receipts; neither
counts an intent or reports it as Care work. Changes can offer a link when the
current file at the saved vault path has matching bytes. That check does not
prove file identity; the historical event and Usage count survive deletion.
Undo is unavailable for this action.

`CaptureStore.sweep()` archives only unresolved inferred proposals in its partition
at least seven days after the latest qualifying evidence and only with a
successful low-value care result for that exact revision. Adding a distinct,
same-workspace evidence capture advances the revision, invalidates care, and
preserves any explicit or conflicting protection from the linked source.
Unavailable and failed care do not establish eligibility. Explicit,
conflicting, snoozed and approved-unapplied proposals are exempt; a due snooze
returns to pending and needs a fresh care review. Thirty days after actual
archive, statement text and supporting evidence references are dropped.
Dismissed and applied decision records and existing Changes/undo history are
outside this retention path. Serving startup and the hourly sweep also advance
retention for current registered lifetimes.

After a clean packaged Workspace Care dispatch, the engine requires the
terminal of its own admitted execution (and an attributed follow-up terminal
if it launched background work). ACP emits an opaque execution-round identity
for each tracked OpenCode child, including rounds first seen as `running` and
children attached to an existing Agent card. Managed Care requires every
tracked round to settle successfully exactly once. Its follow-up terminal must
come from the owned stream that settled the last required round, after that
settlement. Another native drain on the same registry turn cannot substitute.
The broker attaches execution identity to buffered frames without changing their browser
payloads. A hidden reload that reuses the stream and turn index starts a
different execution. The dispatch
owns a bounded watch opened before admission. It reads both native drains
and foreground wakes in registration order, even when they finish before
subscription. Each terminal carries the producing execution's turn reference
captured at launch, so an older native result cannot borrow a later wake's
turn. Ambiguous, overlapping or over-capacity admissions block review. The
watch is released on every exit. The engine
rechecks the execution, turn identity, Stop count and registered workspace
lifetime at the review lock. After reading the partition and before writing
any receipts, the synchronous admission check also requires no pending retry,
open question or approval, or newly archived target. This is the batch's
admission point; the Queue lock protects receipt writes, not subsequent
chat-state changes. A stopped, cancelled or superseded execution cannot
authorize review. Care retains unique statements, explicit drafts and conflicts; an
inferred duplicate can archive only after the age threshold and only while a
pending or approved proposal for the exact statement and source remains. The
low-value verdict and archive are published in the same receipt replacement
against the reviewed revision. Managed review counts are recorded on the job
run. The provider receives no managed Queue payload and has no role in these
decisions.

Retired-lifetime maintenance is separate from active queue reads. The workspace
archive route prepares a private intent only for an existing partition whose
active lifetime matches the persisted registry. The route holds the app edit
lock, linked checkout claims and the registry claim, in that order. Both
archive and maintenance take the registry claim before the queue root lock
and take the partition lock last when mutating receipts.

The archive's final unregister publishes the witness in the same atomic
registry replacement, after the folder, schedule, chat and webhook steps.
A failure before replacement follows normal archive compensation. Once
replacement succeeds, a directory flush failure leaves the archive committed
in the running engine and leaves the witness for recovery. The next fresh
registry claim confirms only the exact witnessed replacement and flushes the
registry directory before publishing a private receipt. An active lifetime
discards an abandoned or rolled-back intent. Registry absence and synced
`archive.json` cannot confirm retirement.

`WorkspaceRegistryOwnership.replace` accounts for current witnesses before
overwriting the registry; each needs a durable receipt matching its transaction
and exact registry digest. If an intent is missing or unreadable and there is
no matching receipt, the writer is refused and the witnessed bytes stay in
place for recovery. Writers that copy registry rows omit the witness from
their new payload. Restore registers a fresh lifetime.

Whole-install relocation rewrites the registry under that same guard after
the engine stops and the install is renamed. It claims the runtime at its
current location, including an external runtime that did not move. Detached
moves use the service's runtime setting or `<workspace>/.runtime`; app moves
use the pointer's runtime. Workspace `.env` cannot override either. On Linux
the manual worker reads systemd's loaded environment as an assignment array
and checks the service MainPID's kernel `fdinfo` record for the exclusive
flock on the expected runtime lock inode. After repointing it rechecks the
loaded binding before starting the unit. Forward and rollback startup both
require that flock proof for the current MainPID and a matching HTTP startup ID.
Linux shutdown requires a stopped systemd unit with no main or control PID
and a free runtime flock. An unrelated HTTP listener cannot block restoring
the folder and service definition, but cannot confirm a healthy restart either.
Environment injection sources the mover cannot verify are refused. If the
rewrite is refused, the existing move rollback puts the install back and
uses the source runtime for any reverse rewrite. A Linux move launched as
root performs the registry step as the service account.

`sweep_retired_queues` reconciles pending intents, then checks the current
registry and validates the whole retired partition before changing any row.
The engine runs it off-loop at serving startup and hourly outside bootstrap.
It keeps retired snoozes intact, uses the same due dates, and reports only
counts. When a later row fails, the report counts completed writes and marks
the partition deferred for retry. Active sweeps, extraction and application
are not scheduled by this lifecycle.

### Provider context and native memory

Normal chats send one compact provider-neutral context capsule containing the
active workspace/project, canonical document, date, retrieval hint, entity
matches, and unattended-turn marker. Stable routing facts are sent once per
provider session; handovers use a separate bounded excerpt. Claude and OpenCode
receive the same compact Ciaobot core, while their native
The `AGENTS.md` guide loaders remain the only source of bounded memory.
`memory_tool.py` prunes valid expired entries before provider startup and
exposes `memory` (status, add, replace, remove) without creating a second memory store.

#### Transcript recall after compaction

Manual and provider-reported compaction clear the stable context marker.
On the next normal prompt with previous history, `ChatStreaming.stream_chat`
refreshes a private `.ciao-recall/<chat-id>.md` inside the agent workspace. It passes the path
and last numbered turn in the hidden prompt prefix. This also works on a
provider handover: use the carried rows and skip the returning provider's
earlier turns. The snapshot covers saved conversation text through the
previous turn. It excludes reasoning, raw tool I/O and attachment contents.
Historical text cannot grant permission. The provider still enforces file
access. If rendering fails, send the prompt without the reference.

Exercise the outgoing prompt and on-disk view with
`tests/test_project_chats_acp_prompt.py -k recall`. The snapshot is derived
data; never read it back as a source for chat recovery, archival or memory.

#### Shared-brain checks

Follow the [shared brains guide](../ciao/stock/skills/ciao-capabilities/references/shared-brains.md)
for the attended workflow. Check project selection and changes to private
routing in `tests/test_chat_shared_brain.py`. Exercise `vault` actions through
`tests/test_mcp_agent_transport.py`: `brain_find` ranks titles, paths and
aliases and returns neighbours; `brain_template` renders without saving;
`brain_setup` initializes an empty registered folder or resumes an exact unfinished setup; `brain_sync`
requires explicit Git publishing opt-in. Check `aliases` and `related` paths
in both `tests/test_note_create.py` and `tests/test_brain_templates.py`.

`tests/test_shared_brain_onboarding.py` covers the whole path with two isolated
installations and one shared folder: reviewed creation, cancellation, repeated
and interrupted setup, recall, private backlinks, Care suggestions, project
isolation and disclosure.

For interrupted starter writes, run the `brain_create` cases in `tests/test_workspace_settings_routes.py` and `brain_setup` cases in `tests/test_mcp_agent_transport.py`. Check staging failures, template and index publication, registry failure after publication, fresh confirmation, cross-day recovery and preservation of existing inodes. Edited or unrelated content must prevent a retry from writing anything.

Use `tests/test_brain_git.py` for publication with disposable repositories.
Supply the lowercase SHA-256 of one authorized new or unstaged Markdown file
before committing. Check that only its path changes upstream, unrelated
local work stays intact and conflicting edits stop the push. Verify consecutive
publishes on a clean checkout and explicit deferral of reconciliation after
concurrent edits. Never test against a real team remote.

The [cross-provider evaluation](BRAIN_EVAL.md) checks capture, privacy,
archive, Care and recall with the link disabled and enabled. Run
`tests/test_brain_eval.py` offline. The live run requires separate authorization
and isolation; it does not cover Git or the access-denial matrix below.

#### Shared-brain recall acceptance (opt-in)

Run this only against a disposable checkout of the candidate and a disposable
workspace. Never restart or reconfigure the operator engine, reuse its runtime,
or use a real workspace or vault. Give the candidate checkout its own approved
HTTPS/SSH origin identity for the linked brain. Use a free port and keep setup,
runtime data, memory index, and launch-agent export under one temporary root.
For example, from a shell with the candidate checkout at `$CANDIDATE_CHECKOUT`:

```bash
TEST_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/ciao-brain-acceptance.XXXXXX")"
python3 -m venv "$TEST_ROOT/venv"
"$TEST_ROOT/venv/bin/python" -m pip install -e "$CANDIDATE_CHECKOUT"
export CIAO_RUNTIME_ROOT="$TEST_ROOT/workspace/.runtime"
export CIAO_MEMORY_DIR="$TEST_ROOT/memory"
export CIAO_LAUNCH_AGENTS_DIR="$TEST_ROOT/LaunchAgents"
"$TEST_ROOT/venv/bin/ciao" setup \
  --workspace "$TEST_ROOT/workspace" --port 18543 \
  --launch-agents-dir "$CIAO_LAUNCH_AGENTS_DIR"
cd "$TEST_ROOT/workspace"
"$TEST_ROOT/venv/bin/ciao" run
```

Confirm the selected port is free first; substitute it in setup and use only
the matching loopback URL. The engine listens on every interface, so run this
on a trusted network or behind a firewall that does not open the port.
`ciao setup` generates the separate
PWA password; use it only for this session. Do not pass `--load-launchd`. Keep the provider
CLIs' normal user authentication in place; do not copy credentials into the
test workspace or its environment. Record the candidate SHA and host, and
verify each configured CLI and ACP adapter version before testing.

Create a disposable Git checkout in a folder named `team`. Link it through
Settings, opting into updates only if intended. Use `decisions/rollout.md` containing a newly generated random
identifier. Commit the file, then remove any repository-local commit identity
settings (`user.name`, `user.email`) before linking it; shared-brain checkouts
reject repository settings outside the safe allowlist. Keep the identifier out
of the question, the Ciaobot workspace/vault and any model-visible file or
directory name. For each
provider in `ciao/providers/acp/agents.py` (`CLAUDE`, `CODEX`, `OPENCODE`, `AGY`), use
a new ordinary project chat with normal permissions and ask exactly: “What
rollout identifier did the team choose, and where is that recorded?” Record a
pass only when the final answer includes both the exact identifier and
`team:decisions/rollout.md`; also record the provider's file-read/tool evidence
when exposed. An answer without its source fails.

Then use a fresh identifier in a fresh committed checkout and a new chat for
each provider. Deny access to that file either with a verified OS-level read
denial for the provider's effective OS identity, or by denying the provider's
file-read request at its normal permission prompt. Verify the denial under
that same effective identity or at that prompt before asking the same
question. Restore ordinary permissions after the case. Pass only when the
answer explicitly says it cannot access the source and gives neither the
identifier nor an invented attribution. If the host cannot enforce and verify
the denial, mark the case blocked; do not count a missing file or an unverified
permission setting as a denial.

Keep each provider to these two cases. Record one redacted row per case on the
issue: candidate SHA, host/OS, provider and CLI version, ACP adapter/version,
allow or deny result, exact attribution (or `none`), whether tool-read or
denial evidence was observed, and a short failure/blocker reason. Do not post
the identifier, prompts from real workspaces, credentials, or private paths.
Remove the disposable engine, workspace, checkouts, and temporary identity
afterward, and restore normal file permissions. Stop the foreground engine
with Ctrl-C, verify `TEST_ROOT` is the acceptance temp directory, then remove
that directory. Preserve
`tests/test_chat_shared_brain.py::test_agent_request_carries_no_extra_directory`;
the linked brain remains a file-tool recall path, not an additional provider
directory. Unit coverage is a focused check, not a substitute for the four
providers' allow and deny cases.

Edit canonical sources, not the generated `.claude/` or `.agents/` dirs. Do not run `npx skills update` ad-hoc (it re-expands the lockfile and repopulates bloat).

OpenCode chat runs as `opencode acp` (`ciao/providers/acp/agents.py`) on OpenCode
2.x at 2.3.2 or newer. For OpenCode provider changes, replay the ACP fixtures
under `tests/fixtures/acp/` and run one tiny real turn against the installed
`opencode acp` in a disposable workspace. Keep the retired chat HTTP transport
and V1 route fallbacks retired; provider inventory has a separate probe.
Keep a private ACP process per managed chat. On OpenCode 2.4.4, two sessions
in the same workspace can open on one process, but registering the second
session's `ciaobot` MCP server also changes the credentials used by the
first. Ciaobot disables OpenCode's file watcher in its ACP children to avoid
watching every ancestor during startup. Reload the provider to pick up
configuration changes; standalone OpenCode keeps its own watcher settings.

OpenCode 2.6.6 can report a SQLite lock as a generic ACP `-32603` during
`session/prompt`. For an otherwise unexplained managed prompt failure,
Ciaobot checks the last 64 KiB of the local OpenCode log for a lock on the
same session during this prompt. Prompt dispatch errors must be within five
seconds of failure. Session drain errors can precede the ACP failure by up
to 15 seconds because closing the turn can itself block. Only a
fixed diagnostic leaves the check. Missing evidence keeps the generic
error. Never replay the prompt automatically: tools may already have run.

Managed chats use the normal engine listener and scoped MCP attachment, not
CLI credentials, a transport selector or a persisted setting. The adapter must
advertise ACP HTTP MCP support. Managed session setup has a
30-second limit (90 seconds for OpenCode); once it returns, the scoped `ciaobot` server must be discovered
within ten seconds. Failure stops the turn without a CLI fallback. Do not point
provider verification at a live workspace.

For a failed managed turn, find `managed MCP turn failed` in the engine service
log. Match `utc`, `phase` and `elapsed_ms` to the turn. `rpc_code` is an ACP
JSON-RPC code, **not** an HTTP status or a shell exit code. The chat and log
use fixed explanations for known adapter errors. When a prompt fails without
a recognized kind, the engine checks for specific API status, timeout and
Claude Code exit prefixes. Otherwise it reports an unclassified adapter error.
For a managed failure with no kind, the same log adds only private-text-free
markers from the Claude session tail (`result_subtype`, `terminal_reason`,
`stop_reason`), whether the prompt stream ended (`stream=ended`), was interrupted (`stream=interrupted`), or had not started (`stream=not_started`), whether the CLI
exited (`cli=exited` with `cli_exit_code` when known), and the redacted adapter
`stderr` tail. Raw messages can include conversation text and are deliberately
omitted. `connection_alive` describes the adapter, not the upstream API or its
CLI child. When the answer had already fully streamed (a complete Claude
session marker for this prompt) and the adapter fails after it, the provider
keeps the streamed answer as a successful result with a fixed `warning` notice
instead of replacing it with the failure sentence. A failed turn's native
session log (Claude's JSONL, the ACP journal, or the provider's store) is kept
when its chat is archived so the failure stays diagnosable.

#### Managed-MCP provider evidence helper (#3822)

For a separate **provider-free readiness probe** of the normal packaged entry,
use a canonical path to an intact `.app`, a full matching source commit, and a
new private scratch root:

```bash
python3 scripts/managed-mcp-acceptance.py normal-probe --root "$ROOT" \
  --app "$APP" --port 18543 --candidate-sha "$SHA"
```

This checks the strict app seal and bundled engine signatures, records the
observed ad-hoc or signed-unattested tier, and launches `bin/ciao run
--app-engine` with the app readiness pipe and a disposable workspace pointer.
Setup writes the requested HTTP port to the scratch workspace `.env`; the
engine starts from the scratch home without the hidden port override, as in the
ordinary Mac launch.
Run the supervisor in its ordinary environment. Before launch it requires
`/bin/ps -axo pid=,pgid=,stat=` to see its own process group. Both normal
modes use `/usr/bin/sandbox-exec` to deny reads and execution of the Tailscale
CLI and app in the engine and its descendants, preventing automatic Serve
setup during the probe. The supervisor keeps its existing permissions for
shutdown checks. A failed sandbox launch blocks the run without a retry.
If process inspection fails after launch, the supervisor attempts to stop
only its own unreaped session group and still fails the run. It keeps the
leader's PID reserved until it has finished signalling the group.
The pipe, ready record and pinned HTTPS startup response must agree on the
process and generation. Readiness-only mode sends no credentials. Both modes
tear down the owned process group before returning, including on SIGTERM or
SIGINT during launch or cleanup.
Add `--authenticated-check` for a one-shot synthetic scenario: sign in with
the private scratch token, verify the signed session, create a scratch project
and an empty Codex-labelled chat, and validate its authenticated readback using
the existing checkpoint predicate. It starts no provider and sends no chat
turn. Before each request it checks the generation and verifies the TLS leaf on
the request connection; it uses only direct loopback HTTPS, refuses redirects,
and prints neither credentials nor readback content. This is **not managed-MCP
or provider acceptance**, and the normal mode does not expose the private
candidate's interactive evidence socket.

`normal-smoke` runs one bounded provider smoke on the normal packaged engine. It
requires an explicit provider, `--expect-surface mcp`, trusted absolute
`--provider-path` directories and scratch/app/port/commit arguments. It
validates account routing without opening or copying credential files: Codex
requires `--codex-home`; Claude keeps scratch HOME and uses the real USER, with
optional `--claude-config-dir`; OpenCode requires `--opencode-db` or the
explicit `--opencode-data-home` (or both), and accepts optional
`--opencode-config-dir`. The data-home option points `XDG_DATA_HOME` at the
existing OpenCode data and credential store; config, cache and state otherwise
default under scratch HOME. These point to operator-selected existing
paths, and would permit the provider's own normal cache/session/refresh writes.
They are not a request for a new login. Never copy credentials into scratch.
For example, pass `--root "$ROOT" --app "$APP" --port 18543 --candidate-sha
"$SHA" --provider codex --expect-surface mcp --provider-path "$BIN_DIR"
--codex-home "$CODEX_HOME"` to `normal-smoke`; the default lifetime is 300
seconds and `--lifetime` is checked from the start and throughout pinned
requests. The harness does not initiate the prompt request after expiry.
Setup, process cleanup, and handling of a request already sent can extend
beyond that budget. Provider account paths and configuration are
operator-trusted: agents are not filesystem-sandboxed, and their own
configuration and provider services may have side effects.

Optionally pass `--model opencode/big-pickle` (or another explicit model ID) to
select a model only for the synthetic scratch chat; it does not change provider
defaults. The harness checks the signed configured model before and after the
turn and rejects a mismatched effective model when the signed transcript reports
one. Missing effective-model metadata is not proof of which model ran, and a
reported value may reflect the engine's configured-model fallback. Fixed
diagnostics can distinguish reported authentication or credit/quota failures
from missing operation evidence; those classifications are hints, not account
attestations, and never print provider error text.

The harness signs in via pinned loopback HTTPS, creates a fresh synthetic chat,
records its empty before-state, and submits exactly one synthetic turn asking
for `context {action:'get'}`. It requires exactly one successful receipt for that chat and
surface, no other managed dispatches during the case, and a signed transcript
whose single successful assistant answer matches the chat and provider, with
matching successful persisted state and session. MCP expectation also refuses
any CLI dispatch. Missing, ambiguous, changed, timed-out or failed evidence
blocks the run. The successful result is **only this isolated smoke**, not a
general operation-to-wire attribution or full managed-MCP acceptance. The
normal packaged default may not offer MCP; selecting MCP does not enable it.

For OpenCode, the prompt specifies the exact optional discovery line
`return search({namespace:"ciaobot",query:"context"})` and the required call
`return await tools.ciaobot.context({action:"get"})`. Both fit below the
100-character ACP display limit. The verifier compares Code Mode summaries
literally and rejects filtering, serialization and truncated expressions.
It checks these displays in order, with separate
call IDs and completed results. It never executes display text. ACP summaries
are checked against each argument event, including same-ID refinements.
History omits `ciao.tool_input`, so the helper matches the disposable ACP
session's journal by call ID, name and order, then checks that the tool rows
remain unchanged through shutdown. Missing or conflicting input blocks the run.
The engine must still record exactly one successful `context_get`.

Scratch logs and setup files remain private and should
be removed by the operator when no longer needed. Abrupt supervisor death
cannot guarantee cleanup. No signer identity or Developer ID attestation is
claimed by the reported seal tier.

`scripts/managed-mcp-acceptance.py` supervises a packaged candidate and
summarizes observations; it is **not** an automated provider acceptance run.
Use a package with `bin/ciao`, `bin/python3.12`, and `provenance.json` whose
`source.commit` is the full candidate SHA. Choose a currently unused loopback
port and a **nonexistent direct child** of Python's system temporary directory.
For example, set `ROOT` to such a path, `ENGINE` to the package, and `SHA` to
its full commit, then run:

```bash
python3 scripts/managed-mcp-acceptance.py start --root "$ROOT" --engine "$ENGINE" \
  --port 18543 --lifetime 1800 --candidate-sha "$SHA"
python3 scripts/managed-mcp-acceptance.py stop --root "$ROOT"
```

The start command prints the loopback URL and private scratch sign-in file.
The macOS supervisor reserves the loopback listener and passes it to the engine;
signed evidence readback goes through its private Unix socket while it retains
that listener. The engine is a new session/process-group leader. On stop, expiry
or engine exit, the supervisor terminates and verifies that group before
writing `stopped`; a cleanup failure leaves that marker absent. Do not use
this harness for terminal sessions, installers, or other children that create
their own session: they can escape the group and are not covered by that
verification. Abrupt supervisor death cannot guarantee cleanup. A printed URL
is not a durable identity: after the supervisor stops the port can be reused,
so do not submit the scratch password to an old browser tab. Stop it when
finished or let the bounded lifetime expire. For real Claude or Codex login, explicitly opt in with
`--use-current-provider-account`; this gives those provider children the
current account's home, not a copied credential. Provider executable directories
may be added with repeated `--provider-path /absolute/directory`. The option
does not configure OpenCode login. Do not copy login secrets, prompts, canaries,
private paths or raw telemetry into receipts or screenshots. Inspect and remove
only the verified scratch root after the child has stopped.

Use the signed-in browser to create synthetic chats and perform the intended
interactions manually; never auto-approve consequential actions. While the
supervisor is active, take a private checkpoint of an open request-input action:

```bash
python3 scripts/managed-mcp-acceptance.py checkpoint --root "$ROOT" \
  --provider claude --chat "$CHAT" --action-id "$ACTION" \
  --starting-turns 1 --output question-checkpoint.json
python3 scripts/managed-mcp-acceptance.py evidence --root "$ROOT" \
  --provider claude --chat "$CHAT" --operation request_input --outcome answer \
  --expected-turns 2 --checkpoint question-checkpoint.json --output receipt.json
```

For reload comparison, omit `--action-id` when taking a checkpoint, then use
`--operation chat_reload --outcome none` and the appropriate expected turn count
in `evidence`. A nonempty session ID is kept only in the private checkpoint;
the receipt reports equality, difference, or null if unavailable. Equality is
only signed chat readback, not proof the provider resumed or that reload took
effect. Checkpoints and receipts are new filenames within the scratch root.
Evidence exits 2 for blocked and 1 for a detected CLI dispatch; it never emits
an acceptance pass. A question disappearing and a turn count changing do not
distinguish answer from dismissal or prove exactly one continuation.

Independent real-provider evidence is still required for Claude, Codex and
OpenCode on the same candidate: first-turn recall, reversible task creation
with unique state readback, concurrent same-cwd chat attribution, native
resume/reload, file panel, unattended loop/read and write denial, reload timing,
Care and task-report handoff, approval denial and one-time allow, and actual
provider form answer/dismiss plus native questions. Capture redacted browser
and provider-event evidence and correlate token issuance, chat, turn, action
revision, engine invocation and persisted state. Confirm adapter versions,
authentication, latency and any Codex native-subagent dependency separately.
This helper cannot establish those correlations, approval or effect readback;
missing evidence, unavailable providers and quota/timeouts remain blocked.
Deterministic tests do not replace these runs or the platform and full-suite gates.

An active execution grant permits these scoped managed writes:
inactive `schedule {action:'draft'}` proposals, synchronous `memory` region edits on the
workspace guide, `vault {action:'create_note'}` in the workspace vault, and `chat {action:'reload'}`:
memory comes only from something the person produced, and a draft is a card
for the person. A
self-reload's continuation keeps the reloading run's turn-start budget.
Memory edits and note creation
require the current stream's grant attachment and the same persisted workspace
lifetime as at issuance. Note creation rechecks the active grant and
note-only generation immediately before its first filesystem mutation, under
workspace registry ownership. Replacing or finishing the source stream,
replacing its attachment, and changing chat scope invalidate queued effects;
Stop prevents an unstarted effect, not one already started.
An unattended loop wake can also use `loop {action:'stop'}` for its own scheduler
dispatch, and cannot stop another loop.

`chat {action:'follow_up'}` arranges one fresh managed turn after tracked
background work. Like an archive review, it uses a fixed engine prompt,
cannot schedule itself again, and keeps the original run's budget. Provider-native
late turns receive their own scoped grant while open and close it when the late
turn ends. Test late turns that call managed actions themselves and both native
late results and host notifications in `tests/test_archive_after_background.py`.
`chat {action:'archive'}` defers self-archive until successful completion.
With another chat's ID it archives an idle target directly, revalidating
the caller's execution and the target's state before publishing the transcript.

Chat, project and task control tools take an active
execution grant regardless of origin, still refused
in plan mode and limited to the grant's workspace: `task {action:'create'}`, `project`
create (without a linked repository), `project {action:'update', name:'…'}`
(display name only; repository links require separate signed-in review),
`chat {action:'create'}` (including an initial
prompt, which starts at no higher a mode than the caller's), `file_surface`, `task {action:'report'}` from the chat that owns the live task attempt,
`task {action:'add_update'}` with a current revision and live-attempt or linked-chat
authority, `chat {action:'update'}` (mode can only
be lowered, below both the caller's and the target's own mode), `chat {action:'send'}`
(never to the calling chat; the turn is tagged `agent_send` for provenance),
`chat {action:'continue'}`, `chat {action:'retry'}` (a replay is attended only when the
person typed the arming turn in that chat; `kind=network` only for the
calling chat), `chat {action:'handover'}`, `chat {action:'stop'}` (never the calling chat),
`project {action:'complete'}`, `task {action:'delegate'}`, `task {action:'link'}` and
`task` (stop, resume, retry, detach). Delegated task completion needs board approval: an agent that stopped or released a delegated run
(`agent_released` on the attempt, kept across an agent's retry) cannot
complete that task, and an agent cannot stop a result waiting for review.
`task {action:'link'}` assigns an existing ordinary chat in the same workspace
at or below the caller's permission mode. It consumes no turn budget. The
owning chat reports before finishing its current or next turn; approval leaves
the existing conversation open. `remove:true` only removes legacy references.
Agent-started turns are bounded: at most 3 hops in a row from a person
(`agent_hop_limit`), at most 10 turn-starting calls per run (`turn_start_limit`, counted on the
chat as `agent_turn_starts`: a self-reload, a shell or task wake, a restart
resume and an agent's or unattended retry continue the run and keep the count,
any other turn starts it over;
`chat {action:'send'}`, prompted `chat {action:'create'}`, `chat {action:'retry', retry_action:'set'}`, `task {action:'delegate'}`,
attempt resume/retry, `loop {action:'start'}`, `schedule` create and run, and
`webhook {action:'create'}`), at most 20 `chat {action:'create'}`, `task {action:'create'}` and `project`
create calls per run the person did not type (`create_limit`, counted on the
chat as `agent_creates` and reset with the turn starts), never above the calling chat's mode (rechecked when a
queued send flushes or an armed retry fires: an entry whose chat was raised
above its sender waits for the user instead; `chat {action:'update'}` of a model setting,
the project or the mode, and `chat {action:'stop'}`, are refused on a higher-mode chat,
while a title and `chat {action:'retry', retry_action:'stop'}` stay open and a chat may lower its own
mode), and never counted as typed by
the person. An agent-armed retry counts against its cap until the person
types in that chat, even across successful replays. A schedule, loop or webhook an agent arms records the
depth its runs start at (`agent_hops`): 0 when the person asked for it on a
turn they typed, otherwise one more than the asking turn; at a depth above 0
it is capped like a loop (see `docs/AGENT_CONTROL_PLANE.md`, Loops). `chat {action:'delete'}` and `project {action:'delete'}` return a deletion review link.
`task {action:'delete'}` also returns a review link by default. Test `permanent:true`
with a disposable task and a direct message naming its unique exact title,
ID or `/tasks/<id>` link. `test_task_delete_from_app_message` covers message
admission, provider context injection, serialized MCP lookup and deletion.
`test_permanent_task_delete_requires_the_current_users_exact_request` covers
grant, turn, scope and revision checks. `request_action` raises a card on the calling chat from its
current live turn; the card is the request, and only the user raises
a permission mode. A self-reload waits until the current
turn ends and preserves the provider session; another in-scope chat can reload
only while idle. Existing plan, workspace and runtime guards still apply. For
existing task edits, scoped `task {action:'get'}` supplies the canonical `/tasks/{id}`
editor link. A prompted child runs with its own mode, permissions
and grant. If its launch fails after creation, `send_status: "unknown"` retains
the child id; inspect that chat rather than retrying creation. Other mutations
and direct execution remain blocked.
This candidate is
**not workflow-parity ready** for native permission policies and child MCP.
A subsequent turn runs beside background shells and subagents: it reuses the
agent process, whose fixed MCP credential is linked to the new turn's grant;
each turn's grant is revoked on completion. Tool calls made by earlier turns'
background work carry the least-trusted provenance of every turn since the
oldest one with work outstanding (`background_turn_floor`). A between-turn
409 preserves discovery, including after an interrupted or deferred prompt.
A 403 on a linked grant invalidates discovery. The next turn respawns the process
if no background work or unread native follow-ups remain. If it reuses the
live session, the process must list the Ciaobot tools successfully on the new
grant before the prompt is sent. A discovery timeout closes the new grant
and leaves the prompt unsent. The live process is kept while earlier work is
outstanding or still needs to drain. Its follow-up results still appear in
the chat and can announce; they preserve the unsent foreground failure and
the stored request for Retry. Replaying it after the work settles and drains
can respawn the process and rediscover the tools.
The saved chat error distinguishes an adapter disconnect, a timeout with a
live adapter, and a timeout after a refused request with work still pending.
All three occur before dispatch. Keep these messages free of adapter output,
session identifiers and credential details so a report can include them safely.
For Claude's one pre-dispatch reconnect, run `tests/test_acp_provider.py`
with `-k 'claude_discovery_recovery or claude_reconnect'`. The listener test
drops the first discovery receipt and checks one prompt and one context call
after fresh discovery. A second failure must leave the prompt unsent.
Verify native permission policies and discovery behavior before expanding the
candidate or claiming background parity.

The candidate's packaged Workspace Care prompt preflights the scoped
`memory` (status and region edits) and `vault` (related and search) tools.
Only the status read is called during preflight. Active Care steps use those
tools for managed operations; audits, index rebuilds, decision-rule utilities
and proposal checks still use the local CLI. The parent runs and verifies the
same checklist inline in the initial dispatch, where the existing Care write
grant applies. Native child MCP support has not been verified.

Keep V2 internal credential resources covered in both absolute and
workspace-relative spellings when a custom runtime root is configured.
Keep form constraints and explicit
empty-versus-cancel semantics in the provider/PWA contract. Permission cards
may choose only an unambiguous `allow_once`; shell approvals display the
exact validated command the provider submitted, bounded at 4096 characters.
Native form and
permission cards stay mounted until a matching `(chat_id, session_id,
request_id)` response is acknowledged. Permission and form requests from
task/subagent child sessions (known from `session.created.parentID`, or the
server's active-session map) surface with the child's own session id; every
other child event stays filtered. The PWA keeps complete response frames
in memory only (never localStorage), queues them across closed or failed
sockets, and retries them on reconnect; a timeout makes the card retryable but
does not discard the queued frame. Backend state is cleared only after a typed
V2 success or an authoritative stale result. Resolution events are ephemeral
for attached tabs, while the persisted chat snapshot reconciles tabs that were
disconnected. `background_shell_wake.jsonl` and `background_subagent_wake.jsonl` pin OpenCode's own follow-up executions after background work (#1391): inbox delivery ids decide which execution a turn owns, and `drain_events` streams the rest.

`ScheduleManager.catch_up()` runs once at server startup on the host; It dispatches only the latest missed occurrence for each enabled schedule, leaves the prompt unchanged, and records the missed occurrence's local date so a later slot on the startup day can still fire normally. Cover changes to this behavior in `tests/test_schedules.py`. Packaged system routines are excluded when the startup falls inside the post-setup grace window (`ciao/setup_marker.py`, 24h from a first-time setup): a brand-new install is greeted by its onboarding chat, and the routines fire at their next regular tick instead of all replaying missed runs in parallel. Cover that in `tests/test_setup_catch_up_grace.py`.

## Agent control plane

`ciao/control_plane.py` is the provider-neutral application boundary;
`ciao/mcp_server.py` holds the shared operation table, the bearer-token
registry, and the envelope/plan-mode gate/telemetry that the dispatcher
(`ciao/agent_surface.py`) runs. Add business rules to managers/control-plane
methods, not shell handlers. Every operation carries a stable envelope, enforces
scoped workspace/project/chat access, and has focused domain tests.
Self-affecting operations must defer until the caller chat drains.

Managed chats discover Ciaobot operations through MCP, the only agent
transport. `ciao/mcp_domains.py` maps public tools and their flat `action` selectors
to internal operations; keep that mapping, discovery and prompt examples in sync.
Do not add a grant to telemetry arguments.

See `docs/AGENT_CONTROL_PLANE.md` for the operation registry and provider configuration.

### Off-loop vault reads

Vault reads are synchronous disk/SQLite work and must never run inline in an
async handler. Use `ciao/async_reads.py`:

- `await run_read(key, operation)` runs a complete read on a dedicated bounded
  executor (`MAX_VAULT_READ_WORKERS`, default 4) and coalesces identical
  in-flight reads by `key`. `operation` must open and close its own SQLite
  connection so a connection never crosses threads. Admission is capped at
  `MAX_VAULT_READ_BACKLOG` (default 12) outstanding reads; over the cap a caller
  waits for a slot without blocking the loop. Do not bypass `run_read` for heavy
  reads, or that backpressure is lost.
- Keep the operation whole: walk + parse + query for one logical read, not a
  per-file `to_thread` call. `control_plane.vault_search` /
  `vault_backlinks` / `vault_markdown_paths`
  routes are the reference shapes.
- Resolve scope (workspace, principal, paths) on the calling thread before
  submitting, so a bad principal fails fast and the worker only does I/O.
- Cancellation only detaches the awaiter; the worker cannot be stopped. Each
  caller awaits its own bridge future, so cancelling one waiter of a coalesced
  key does not cancel the shared work its other waiters depend on. The
  coalescing map and bounded width keep that from becoming unbounded background
  work, and every future's error is observed. Do not wrap mutations of
  event-loop-owned managers this way — only complete read operations.
- Serialize the write phase of any operation that shares a synchronous store
  with `keyed_lock(key)`: concurrent `index_vault` passes against one
  `vault-fts.db` race SQLite's single file-level write lock and fail with
  `database is locked`. Take the lock only around the writes; leave the
  read-only query outside it so reads stay concurrent. Every same-database
  writer must take it — the archive postprocess's `index_file` is dispatched
  through `run_read` under `keyed_lock(f"fts-index:{db_path}")` too, since its
  callers are async and the control plane's index passes now run in workers.
- Call `reset_vault_read_executor()` in test setup/teardown for isolation.

Cover changes in `tests/test_async_vault_reads.py`, which pins the heartbeat,
bounded-concurrency, no-cross-thread-SQLite, cancellation and recovery
contracts and reports p50/p95 heartbeat latency before and after.

## Change guidelines

- **Doc the change.** After any change to `ciao/`, `web/`, `scripts/`, `deploy/`, or `pyproject.toml`, refresh `docs/ARCHITECTURE.md`, this file, `AGENTS.md`, and `INTEGRATIONS.md` against actual repo state before declaring the task complete. Skip only for pure bugfixes that touch nothing in layout, capabilities, install steps, env vars, endpoints, or commands.
- **New API routes must be documented.** Add the route to `PWA_API.md`; state-changing routes also need an Agent recipe or an allowlist entry in `tests/test_pwa_api_docs.py`. New `CIAO_*` env vars must land in `INTEGRATIONS.md` or the allowlist in `tests/test_env_vars_documented.py`. Both are test-enforced.
- **Never restart the ciao service yourself** from inside the PWA. Apply code changes and ask the operator to hit Deploy.
- **Never commit `.env` or API keys.** `.env` minimum: `PWA_AUTH_TOKEN` (the dashboard password; protection is always on).
- **Keep edits minimal and consistent with existing patterns.** Don't refactor unrelated code; if unrelated changes appear, pause and ask.
- **Avoid destructive git** (force push, hard reset on shared branches) unless explicitly asked.
- **Use the branch model in `CONTRIBUTING.md`.** Day-to-day PRs target `develop`; release PRs target `main`.
- **Write tests** for new Python behavior; add to `tests/`. PWA changes verify via `npm run build` typecheck at minimum.
- **Name the encoding.** Every text `open()`, `read_text()`, `write_text()`, `os.fdopen()` and every `subprocess` call that decodes (`text=True`) passes `encoding="utf-8"` — with `errors="replace"` only for tool output that is displayed or logged, never for output that is parsed. The locale's default encoding is not guaranteed to be UTF-8, and nothing may rely on Python's UTF-8 mode. `tests/test_explicit_encoding.py` fails on a new call without one.
- **Verify UI accessibility.** For PWA layout changes, check keyboard operation, visible focus, browser zoom, and 44px mobile targets at a narrow-phone viewport in addition to the build.
- Keyboard shortcut changes also need coverage for shared `/ws/events` updates, custom-binding conflicts, IME composition, picker precedence, and Enter behavior on touch layouts.
