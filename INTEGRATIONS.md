# Integrations and environment variables

What Ciaobot needs from the machine it runs on: the agent CLIs it drives, and
the environment variables the engine reads or sets. Install steps for the app
are in the [README](README.md); Linux hosting is in [docs/LINUX.md](docs/LINUX.md).

## Workspace Care

`ciao learning-digest` runs inside the registered `CIAO_ACTIVE_WORKSPACE`.
It reports task signals, a shortlist for review and recent proposal outcomes as
JSON. It does not start a provider, schedule work or edit the vault. The weekly
review uses the existing project and schedule tools. Automation proposals stay
in `Workspace/Proposals/` until reviewed. No new service or account is needed.

## Agent CLIs

Ciaobot has no model account of its own. It runs the Claude Code, Codex, Antigravity or
OpenCode CLI already installed on the machine, over the Agent Client Protocol
(ACP). Each CLI owns its sign-in, its credentials and its MCP servers; Ciaobot
stores none of them and has no API-key fields. Settings → Providers runs each
CLI's install and login commands in a terminal; `ciao auth <provider>` does the
same from a shell (`--print-only` prints the command).

### Claude

Claude runs through the `claude-agent-acp` adapter, pinned at
`@agentclientprotocol/claude-agent-acp@0.120.1` in `ciao/adapter_install.py`.
It drives the user's own `claude`, passed as an absolute path in
`CLAUDE_CODE_EXECUTABLE`. Node 22 or newer is required.

If `claude-agent-acp` on the PATH is exactly the pinned version (and not inside
a world-writable folder), Ciaobot uses it. Otherwise it installs the adapter once
into a private folder (`~/Library/Application Support/Ciaobot/adapters` on
macOS, the engine's state folder on Linux) with the machine's `npm` and a
lockfile shipped in `ciao/stock/adapters/<name>/` (`npm ci --omit=optional
--ignore-scripts`). npm gets an allowlisted environment: the PATH, home, temp
and locale, the proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and their
lowercase forms), `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` and any `npm_config_*`
variable pass through; provider keys, tokens and `NODE_OPTIONS` are dropped. The
prefix and each adapter folder must be owned by the current user with mode 0700,
or the adapter is not used. `--omit=optional` skips the optional native Claude
package (about 340 MB), because the user's own `claude` does the work. The install starts in the background at engine startup when
`claude` is present; a failure shows on the Settings card, whose Install button
runs the same command:

```bash
<engine python> -m ciao.adapter_install claude-agent-acp
claude auth login
```

The adapter passes MCP servers and settings to `claude` over stdin, so a
server's `env` and `headers` do not show in the process list. This needs Claude
Code 2.1.327 or newer.

### Codex

Codex runs through `codex-acp`, pinned at `@agentclientprotocol/codex-acp@2.18.0`
and found or installed the same way as the Claude adapter. It runs the user's
own `codex`, passed in `CODEX_PATH`. When no `codex` resolves, the Settings
install line also installs the CLI at the version the adapter is built against.

```bash
npm install -g @openai/codex@0.180.0                # only when no codex resolves
<engine python> -m ciao.adapter_install codex-acp
codex login
```

Settings reads only the exit code of `codex login status`.

### Antigravity CLI

Install [Google Antigravity CLI](https://antigravity.google/docs/getting-started/?tab=cli)
1.6.0 or newer on the engine host. Run `agy update` for an existing installation.
For a personal Google Account:

```sh
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy acp --help                     # check for --process-per-session
ciao auth agy                      # runs agy acp --login
```

For other sign-in methods, start `agy` interactively. Select Antigravity in
Settings → Providers. Ciaobot starts `agy acp --process-per-session --disable-telemetry`
directly. The [ACP server](https://antigravity.google/docs/ide/extensions/acp/)
lists the models available to your account, such as `gemini-helium` and
`gemini-4-hydrogen`. Reasoning effort (`thought_level`) can be `low`, `medium`,
`high` or `xhigh`. Plan uses `plan`, Normal uses `default`, and Auto uses `auto`.
Bypass starts Antigravity with `--dangerously-skip-permissions`, which approves
tool requests without asking. When you switch into or out of Bypass, Ciaobot
reopens the session in a fresh process on the next turn.

Use Ciaobot's `request_input` tool for question cards. Antigravity's native
question prompts have no direct PWA integration. Background results arrive in the same turn;
the CLI does not expose a separate live count of running subagents. Use
`/logout` inside `agy` to sign out and `agy usage` to check account limits.

Antigravity reads `AGENTS.md` and `.agents/skills/` in the workspace.
`ciao sync-skills` seeds `.agents/skills.json` so it also finds Ciaobot's
stock and custom skills. If you already maintain a [discovery manifest](https://antigravity.google/docs/customization-discovery/),
add `{"path":".claude/skills"}` to its `entries` to include them. Manage
external servers with `/mcp` in `agy` or `.agents/mcp_config.json` for the
workspace. Ciaobot passes its own MCP connection through ACP for each chat.

### OpenCode

Ciaobot requires OpenCode 2.3.2 or newer in the 2.x line and runs one
`opencode acp` process per active chat. OpenCode reaches every other model
backend (OpenAI-compatible endpoints, OpenRouter, Ollama, LM Studio): configure
it in OpenCode and its connected models appear in Ciaobot's model picker.

```bash
npm install -g @opencode/cli
# or: brew install anomalyco/tap/opencode-v2
# or: curl -fsSL https://opencode.ai/v2/install | bash
ciao auth opencode                  # opens `opencode auth login`
```

The npm package `opencode-ai` and the `sst/tap` Homebrew tap are OpenCode 1,
which Ciaobot does not support, and `opencode upgrade` does not move 1.x to 2.x.
Run `npm uninstall -g opencode-ai` first, since it also provides an `opencode`
command. Set `CIAO_OPENCODE_BIN` if OpenCode is installed outside the PATH.

### Linked project skills

In a linked project, type `/` in chat to see the checkout's
`skills/<name>/SKILL.md` alongside workspace and provider skills. On send,
Ciaobot reads the selected instructions from the current checkout and includes
them in the ACP prompt. This works across providers without installing the
skill or changing global configuration. Only link repositories you trust.

### MCP servers

Each CLI owns its MCP configuration, sign-in and on/off state. Settings → Connections (MCP)
opens the CLI's own MCP command in the in-app terminal; a change applies to new
chats, and a running chat picks it up after `chat {action:'reload'}`. For Claude
chats, the workspace's **claude.ai connectors** trim option (on by default)
can hide the Claude account's remote connectors by setting
`ENABLE_CLAUDEAI_MCP_SERVERS=false`.

## Environment variables

The engine reads `.env` in the workspace folder and its own process
environment. `tests/test_env_vars_documented.py` requires every `CIAO_*` name
the code references to appear here or in that test's internal allowlist.

### Read by the engine

| Variable | Meaning |
|---|---|
| `PWA_AUTH_TOKEN` | Dashboard password and session-signing secret. Setup writes it; Settings → Devices & access → Password changes it. A workspace without one signs sessions with a generated `.runtime/session-secret` and stays protected. |
| `PWA_PORT` | Port the server binds. Default `8443`. The bind address is a Setting, not a variable. |
| `CIAO_WORKSPACE` | Workspace folder (`.env`, `.runtime/`, skills, the registry). Set by the service definition; move it with Settings → Server → Ciaobot folder or `ciao workspace-move`. |
| `CIAO_RUNTIME_ROOT` | Runtime-state folder, default `<workspace>/.runtime`. Read from the process environment only (the LaunchAgent sets it); a value in `.env` is ignored. |
| `CIAO_PORT` | Set by the LaunchAgent. CLI commands and the macOS service manager use it to find the running server when `.env` has no `PWA_PORT`. |
| `CIAO_VAULT_ROOT` | Notes (vault) root, default `<workspace>/memory-vault`. Also set per chat for the agent (see below). |
| `CIAO_MEMORY_DIR` | Overrides the folder of the search index (default: the runtime root) and of the legacy `~/.ciao` memory files (`ciao/memory_tool.py`); a Mac takeover also carries it over from an old service definition. Test harnesses outside pytest must set it. |
| `CIAO_BOOTSTRAP_WORKSPACE` | Temporary workspace for first-run mode, used while no workspace is set up. Default `~/.ciao/bootstrap`. |
| `CIAO_NO_BROWSER` | Any value stops a first-run `ciao run` from opening the setup page in a browser. The systemd unit sets it. |
| `CIAO_LINUX_INSTALLER` | Internal: the official installer sets `1` for service installation to select the unprivileged supervisor. |
| `CIAO_LINUX_SUPERVISED` | Internal: the Linux supervisor sets `1` for its engine child. |
| `CIAO_LINUX_BASE_VERSION` | Internal: the supervisor's original installer release, passed to the engine. |
| `CIAO_LINUX_TRIAL` | Internal: trial operation ID. Hold requests and dispatch until this version is activated. |
| `CIAO_OPENCODE_BIN` | Absolute path to an OpenCode CLI outside the PATH. |
| `CIAO_ENGINE_PATH` | Overrides the engine executable the CLI runs. Nothing sets it. |
| `CIAO_ALLOW_LAUNCH_AGENT_REPOINT` | `1`/`true`/`yes` lets `ciao setup` repoint the LaunchAgent to another workspace without `--yes`. |
| `CIAO_PYTHON` | Python binary for `scripts/dev.sh` (via `scripts/ensure-deps.sh`). |

Retired variables: when one of these is still in `.env`, the `legacy-env-ignored`
tile asks you to remove it.

- `PWA_HOST`: ignored; Ciaobot always listens on every network interface (the password protects it).
- `CIAO_LOG_LEVEL`: ignored; logging is no longer configurable.
- `CIAO_APP_REPO`: imported once into Settings → Server → Developer.
- `CIAO_WORKSPACES`: its workspaces were imported once into `.runtime/workspaces.json`; workspaces are managed in Settings.
- `PWA_AUTH_REQUIRED`: ignored; password protection is always on (the `true` that setup used to write raises no tile).
- `CIAO_DEV_MODE`: ignored; developer mode no longer exists.

`CIAO_VAULT_DIR` is read only from an old service definition during a Mac takeover.

### Set by Ciaobot for agent processes

Agent CLIs inherit the engine's environment minus `CIAO_*` and
`PWA_AUTH_TOKEN`, so credentials such as `ANTHROPIC_API_KEY` set there are
handled by the CLI itself. Ciaobot then adds, per chat:

- `CIAO_WORKSPACE`, `CIAO_VAULT_ROOT` (the chat's vault),
  `CIAO_ACTIVE_WORKSPACE`, `CIAO_ACTIVE_PROJECT`, `CIAO_MODEL`,
  `CIAO_PROVIDER`, `CIAO_CHAT_ID`.
- `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `CLAUDE_CODE_DISABLE_ARTIFACT=1`,
  `GIT_TERMINAL_PROMPT=0`, `GH_PROMPT_DISABLED=1`, and the engine's own
  executable folder first on `PATH`.
