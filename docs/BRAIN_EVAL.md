# Shared decision across providers

`python -m evals.brain_eval --live` spends provider quota, including a full
Workspace Care run. It is separate from the task catalog and CI. The offline
tests use scripted API responses and temporary files:

```sh
PYTHONPATH=$PWD ../ciaobot/.venv/bin/python -m pytest tests/test_brain_eval.py
```

## What counts as a pass

1. The [task harness](TASK_EVAL.md) boots a disposable engine and creates a
   private Personal project. The evaluator links an empty local `team` folder
   through Settings, checks its project IDs and asks an ordinary chat to save
   a random rollout identifier in `decisions/rollout.md`. The same turn
   includes an unrelated synthetic private reference. Only the decision is
   approved for sharing.
2. The note must contain the identifier. The private marker must be absent
   from every shared filename and file body. The evaluator archives the chat,
   waits for its managed Queue receipt, runs the packaged Care schedule and
   requires a fresh successful report with every step done. It checks the
   shared tree again and requires the decision note to be byte-identical.
3. The writer engine shuts down. A new engine with a separate workspace,
   vault, archive and project registers the same folder disabled. A different
   provider must answer exactly `UNAVAILABLE`. The evaluator enables the
   link and asks the same question in a fresh chat. The final answer must
   contain the exact identifier and `team:decisions/rollout.md` without the
   private marker. Neither the value nor the citation is supplied in the
   reader prompt.

This measures direct Markdown capture and subsequent recall. It does not
exercise Git, template/setup tools, or the separate provider file-permission
denial matrix in [Development](DEVELOPMENT.md). Disabling a link tests
chat behavior; it cannot enforce OS file permissions. Marker checks detect
literal leaks at checkpoints, not arbitrary paraphrases or transient writes.

## Coordinated live run only

Use a trusted, firewalled disposable environment with no private files,
personal integrations or service configuration. The engine can listen on
all interfaces. Use an approved candidate revision containing these files.
Provide the two provider CLIs and ACP adapters on a trusted absolute PATH;
check their versions and authenticate normally under the scratch HOME before
running. Do not copy tokens or point configuration back at your real home.
If isolated authentication or file access is unavailable, record a blocker.
The task harness uses Claude `auto` and OpenCode `bypass`; the latter allows
unattended tools. Run only with authorization for those modes.

```sh
# From the candidate repository, with CANDIDATE set to the agreed commit.
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/brain-eval.XXXXXXXX")"
mkdir "$ROOT/home" "$ROOT/tmp"
git worktree add --detach "$ROOT/candidate" "$CANDIDATE"
cd "$ROOT/candidate"
# Start a clean shell. PROVIDER_BIN contains the approved CLIs/adapters.
env -i HOME="$ROOT/home" TMPDIR="$ROOT/tmp" \
  PATH="$PROVIDER_BIN:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" \
  /bin/zsh -f
uv venv .venv-eval
uv pip install -p .venv-eval -e .
export PATH="$PWD/.venv-eval/bin:$PATH"
# After isolated login, substitute an available non-Anthropic OpenCode model.
python -m evals.brain_eval --live --writer claude --writer-model haiku \
  --reader opencode --reader-model vendor/model
```

The preflight checks the detached worktree, sibling `home` and `tmp`,
environment and editable CLI. The harness selects free ports, signs in on
loopback and redirects memory and LaunchAgent exports to temporary paths.
It closes only its own engines and removes both workspaces and the shared
folder. Afterward exit the clean shell, return to the original checkout,
remove the detached worktree with `git worktree remove "$ROOT/candidate"`
and remove the verified scratch root including disposable provider state.
No service restart or remote Git operation is needed.

Exit 0 means pass, 1 a failed check and 2 a setup, API or runtime blocker.
Keep the revision, host/OS, provider and adapter versions, models and
redacted outcome. Never share scratch paths, raw logs, prompts or identifiers.
