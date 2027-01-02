"""First-run setup readiness probes.

The setup wizard needs one stable endpoint that answers "what is already
configured?" without scraping files in the browser. Keep checks bounded and
fail-closed: missing or unreachable optional providers report ``ok=false``
with the command the user can run next.
"""

from __future__ import annotations

import logging
import os
import plistlib
import re
import shlex
import shutil
import subprocess
import json
import sys
import threading
import time
from functools import lru_cache
from pathlib import Path
from xml.parsers.expat import ExpatError
from typing import Mapping, Any

from ciao import provider_registry
from ciao.agent_paths import claude_global_config_path
from ciao.os_support.child_env import child_env
from ciao.os_support.shell_hints import path_hint
from ciao.workspace_guide import guide_path

# Claude skill discovery shells out; cache briefly so Settings refreshes
# stay responsive without freezing status until process restart.
_CLAUDE_DISCOVERY_TTL_SECONDS = 300.0
_CLAUDE_VERSION_TTL_SECONDS = 60
_CLAUDE_AUTH_STATUS_TIMEOUT_SECONDS = 5.0
logger = logging.getLogger(__name__)

_claude_skills_cache: tuple[float, tuple[str, ...]] | None = None


def _resolve_root(raw: Any) -> Path:
    """Resolve a root without assuming the process cwd still exists.

    The desktop deploy relaunch can leave the engine with a cwd inside the
    staging bundle the swap then renames, and there both ``Path.cwd()`` and
    resolving a relative path raise ``FileNotFoundError``. Readiness must still
    answer, so an unresolvable root is kept as written: its checks then report
    not-ready instead of pointing at a directory we made up.
    """
    path = Path(raw).expanduser()
    try:
        return path.resolve()
    except OSError:
        return path


def clear_claude_discovery_cache() -> None:
    """Drop the Claude skill discovery cache (tests and forced refresh)."""
    global _claude_skills_cache
    _claude_skills_cache = None
    _cached_cli_version.cache_clear()


def detect_nested_workspaces(vault_path: Path) -> list[str]:
    """Return workspace names implied by the existing vault layout.

    Legacy and migrated vaults keep each workspace in its own subdirectory
    under the vault root (``memory-vault/personal/``, ``memory-vault/work/``,
    etc.), with a ``MEMORY.md`` file inside. Detecting those subdirectories
    lets setup adopt the existing logical workspaces instead of creating a
    single synthetic workspace that points at the whole vault.
    """
    try:
        entries = [p for p in vault_path.iterdir() if p.is_dir()]
    except OSError:
        return []
    return sorted(
        entry.name
        for entry in entries
        if (entry / "MEMORY.md").is_file()
    )


# macOS privacy protection (TCC) guards these home subfolders. A bare-Python
# launchd job gets no prompt and no grant (EPERM, "Operation not permitted"),
# while the `Ciaobot Server.app` host gets the "access files in your <folder>
# folder" prompt and its grant covers its child processes (docs/SERVER_HOST.md).
_TCC_PROTECTED_DIRS = ("Desktop", "Documents", "Downloads")


def tcc_protected_location(path: Path | str) -> str | None:
    """Return the protected home folder (Desktop/Documents/Downloads) that
    contains ``path`` on macOS, or None. Non-macOS platforms return None."""
    if sys.platform != "darwin":
        return None
    resolved = Path(path).expanduser().resolve()
    home = Path.home()
    for name in _TCC_PROTECTED_DIRS:
        base = (home / name).resolve()
        if resolved == base or base in resolved.parents:
            return name
    return None


def macos_access_note(path: Path | str) -> str:
    """One sentence for surfaces that show a workspace inside a TCC folder, or ""."""
    protected = tcc_protected_location(path)
    if not protected:
        return ""
    return (
        f"This folder is inside ~/{protected}. The first time Ciaobot starts there, "
        f"macOS asks to let \"Ciaobot Server\" access your {protected} folder: choose "
        "Allow, or Ciaobot cannot start. You can change it later in System Settings → "
        "Privacy & Security → Files and Folders."
    )


# Sync clients mirror these folders to the cloud. A workspace inside one gets
# conflicted copies of files the engine is writing and a .git directory
# synced mid-write. Setup warns and never refuses: some people sync on purpose.
_MAC_CLOUD_STORAGE_PREFIXES = (
    ("Dropbox", "Dropbox"),
    ("GoogleDrive", "Google Drive"),
    ("OneDrive", "OneDrive"),
    ("iCloudDrive", "iCloud Drive"),
    ("Box", "Box"),
)


def _parts_under(path: Path, base: Path) -> tuple[str, ...] | None:
    """``path``'s parts below ``base``, trying both as written and resolved."""

    def forms(p: Path) -> list[Path]:
        out = [p.absolute()]
        try:
            out.append(p.resolve())
        except (OSError, RuntimeError):
            pass
        return out

    for candidate in forms(path):
        for root in forms(base):
            try:
                return candidate.relative_to(root).parts
            except ValueError:
                continue
    return None


def _finder_prefs(home: Path) -> Mapping[str, Any]:
    """Finder's preferences, or {} when unreadable."""
    try:
        with (home / "Library/Preferences/com.apple.finder.plist").open("rb") as handle:
            loaded = plistlib.load(handle)
    except (OSError, plistlib.InvalidFileException, ValueError, ExpatError):
        return {}
    return loaded if isinstance(loaded, dict) else {}


_ICLOUD_FINDER_KEYS = {
    "desktop": "FXICloudDriveDesktop",
    "documents": "FXICloudDriveDocuments",
}

# A provider folder mounted outside the home directory, such as
# /Volumes/GoogleDrive or /media/<user>/Dropbox. Home-relative detection below
# cannot see these because the path is not under the home directory at all.
_SYNC_VOLUME_PARENTS = frozenset({"volumes", "mnt", "media", "gvfs"})


def _provider_label(component: str) -> str | None:
    """The sync service named by a path component, ignoring spaces and case."""
    compact = "".join(component.split()).casefold()
    for prefix, label in _MAC_CLOUD_STORAGE_PREFIXES:
        if compact.startswith("".join(prefix.split()).casefold()):
            return label
    return None


def _provider_volume_location(path: Path) -> str | None:
    """Best-effort label for a provider-named mount outside home.

    This improves user-facing sync warnings and is defense-in-depth for
    callers that prefer to avoid synced staging. It is not a security proof:
    an arbitrarily named sync directory can still hold the path, so callers
    that must not lose a race publish from an open descriptor rather than
    trusting a pathname.
    """
    forms = [path.absolute()]
    try:
        forms.append(path.resolve())
    except (OSError, RuntimeError):
        pass
    for candidate in forms:
        parts = candidate.parts
        folded = [part.casefold() for part in parts]
        for index in range(1, len(parts)):
            label = _provider_label(parts[index])
            if label is None:
                continue
            parents = folded[max(0, index - 2):index]
            if any(parent in _SYNC_VOLUME_PARENTS for parent in parents):
                return label
    return None


def cloud_synced_location(
    path: Path | str,
    *,
    platform: str | None = None,
    home: Path | None = None,
    finder_prefs: Mapping[str, Any] | None = None,
) -> str | None:
    """The sync service whose folder holds ``path`` ("iCloud Drive",
    "Dropbox", ...), or None when the path is not in a known synced folder."""
    platform = platform or sys.platform
    home = home if home is not None else Path.home()
    target = Path(path).expanduser()
    volume_service = _provider_volume_location(target)
    if volume_service:
        return volume_service
    parts = _parts_under(target, home)
    if not parts:
        return None
    folded = [part.casefold() for part in parts]
    first = folded[0]
    if platform == "darwin" and first in _ICLOUD_FINDER_KEYS:
        prefs = finder_prefs if finder_prefs is not None else _finder_prefs(home)
        if bool(prefs.get(_ICLOUD_FINDER_KEYS[first])):
            return "iCloud Drive (Desktop & Documents)"
    if platform == "darwin" and first == "library":
        if len(parts) >= 2 and folded[1] == "mobile documents":
            return "iCloud Drive"
        if len(parts) >= 3 and folded[1] == "cloudstorage":
            for prefix, label in _MAC_CLOUD_STORAGE_PREFIXES:
                if parts[2].casefold().startswith(prefix.casefold()):
                    return label
            return "a cloud-synced folder"
        return None
    if first == "dropbox" or first.startswith("dropbox ("):
        return "Dropbox"
    if first == "google drive":
        return "Google Drive"
    if first.startswith("onedrive"):
        return "OneDrive"
    return None


def cloud_sync_warning(path: Path | str, **kwargs: Any) -> str:
    """One sentence for every surface that shows a workspace path, or ""."""
    service = cloud_synced_location(path, **kwargs)
    if not service:
        return ""
    return (
        f"{Path(path).expanduser()} is inside {service}. Sync apps can make "
        "conflicted copies of files Ciaobot is writing and can break its Git "
        "history. A folder that is not synced, such as ~/Ciaobot, is safer."
    )


def _check(
    *,
    check_id: str,
    label: str,
    ok: bool,
    required: bool,
    detail: str = "",
    command: str = "",
) -> dict[str, Any]:
    row: dict[str, Any] = {
        "id": check_id,
        "label": label,
        "ok": bool(ok),
        "required": bool(required),
    }
    if detail:
        row["detail"] = detail
    if command:
        row["command"] = command
    return row


# The provider row's explicit `state`, which the Settings card and the startup
# phase read instead of matching the detail text. `not_installed` is the CLI
# missing (a choice, not a fault); `adapter_missing` is the CLI present but its
# ACP adapter absent, which keeps the card's red state.
PROVIDER_STATE_NOT_INSTALLED = "not_installed"

#: The follow-up the PWA types into a CLI's terminal once it has started: the
#: slash command that opens that CLI's own MCP view. Claude Code and Codex use
#: ``/mcp``; a provider that names it differently passes its own to ``_provider``.
MCP_SLASH_COMMAND = "/mcp"
PROVIDER_STATE_ADAPTER_MISSING = "adapter_missing"
PROVIDER_STATE_READY = "ready"
PROVIDER_STATE_FAILED = "failed"


def _provider(
    *,
    name: str,
    ok: bool,
    auth: str,
    command: str,
    state: str = "",
    detail: str = "",
    version: str = "",
    account: str = "",
    skills: list[str] | None = None,
    bundled_skills: list[str] | None = None,
    install_url: str = "",
    app_path: str = "",
    cli_path: str = "",
    path_command: str = "",
    terminal_action: str = "",
    mcp_command: str = "",
    mcp_slash: str = MCP_SLASH_COMMAND,
    release_check: dict[str, str] | None = None,
    adapter: str = "",
    adapter_state: str = "",
    installing: bool = False,
) -> dict[str, Any]:
    row: dict[str, Any] = {
        "name": name,
        "ok": bool(ok),
        "auth": auth,
        "state": state or (PROVIDER_STATE_READY if ok else PROVIDER_STATE_FAILED),
        "command": command,
    }
    if detail:
        row["detail"] = detail
    if version:
        row["version"] = version
    if account:
        row["account"] = account
    if skills is not None:
        row["skills"] = skills
    if bundled_skills is not None:
        row["bundled_skills"] = bundled_skills
    if install_url:
        row["install_url"] = install_url
    if app_path:
        row["app_path"] = app_path
    if cli_path:
        row["cli_path"] = cli_path
    if path_command:
        row["path_command"] = path_command
    if terminal_action:
        row["terminal_action"] = terminal_action
    if mcp_command:
        row["mcp_command"] = mcp_command
        row["mcp_slash"] = mcp_slash
    if adapter:
        row["adapter"] = adapter
    if adapter_state:
        row["adapter_state"] = adapter_state
    if installing:
        row["installing"] = True
    if release_check is not None:
        row["release_check"] = release_check
    return row


def _cli_version(binary: str) -> str:
    # Follow symlinks: an installer can switch the target atomically, even
    # between two same-size executables that have identical release timestamps.
    try:
        stat = os.stat(binary)
        identity = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    except OSError:
        identity = None
    # A stable launcher can select a new payload without itself changing.
    period = int(time.monotonic()) // _CLAUDE_VERSION_TTL_SECONDS
    return _cached_cli_version(binary, identity, period)


@lru_cache(maxsize=4)
def _cached_cli_version(binary: str, identity: tuple[int, ...] | None, period: int) -> str:
    try:
        run = subprocess.run(
            [binary, "--version"], capture_output=True, text=True, encoding="utf-8", errors="replace", env=child_env(),
            timeout=3, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return "installed"
    lines = (run.stdout or run.stderr).strip().splitlines()
    return lines[-1] if lines else "installed"


def discover_claude_system_skills() -> list[str]:
    """Discover enabled Claude Code plugins plus standalone ~/.claude/skills."""
    global _claude_skills_cache
    now = time.monotonic()
    if (
        _claude_skills_cache is not None
        and now - _claude_skills_cache[0] < _CLAUDE_DISCOVERY_TTL_SECONDS
    ):
        return list(_claude_skills_cache[1])

    skills = _discover_claude_system_skills_uncached()
    _claude_skills_cache = (now, tuple(skills))
    return skills


_CLAUDE_SYNCED_SKILLS_DIRNAME = "synced"


def _claude_standalone_skills_dir() -> Path:
    """Directory of standalone (non-plugin) Claude skills, injectable for tests."""
    return Path.home() / ".claude" / "skills"


def _discover_claude_system_skills_uncached() -> list[str]:
    skills: set[str] = set()
    # A clean `claude plugin list` exit is authoritative even when zero plugins
    # are enabled; only a failure (missing binary, timeout, nonzero exit) needs
    # the installed_plugins.json fallback below.
    cli_ok = False
    binary = claude_cli_path()
    if binary:
        try:
            res = subprocess.run(
                [binary, "plugin", "list"],
                capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=8.0, check=False,
                env=child_env(),
            )
            cli_ok = res.returncode == 0
            output = (res.stdout or "") + "\n" + (res.stderr or "")
            # Claude Code uses a multi-line block format:
            #   ❯ plugin-name@source
            #     Status: ✔ enabled  (or ✘ disabled; plugins synced from
            #     claude.ai report ✔ loaded)
            current_name: str | None = None
            for line in output.splitlines():
                stripped = line.strip()
                if stripped.startswith("❯ "):
                    current_name = stripped[2:].split("@")[0].strip()
                elif stripped.startswith("Status:") and current_name:
                    status = stripped.removeprefix("Status:").split()
                    if "enabled" in status or "loaded" in status:
                        skills.add(current_name)
                    current_name = None
        except Exception:
            cli_ok = False
    # Standalone skills under ~/.claude/skills never appear in `claude plugin
    # list`, so merge them in whether or not the CLI reported plugins.
    skills_dir = _claude_standalone_skills_dir()
    if skills_dir.is_dir():
        for entry in skills_dir.glob("*"):
            if entry.name == _CLAUDE_SYNCED_SKILLS_DIRNAME and entry.is_dir():
                # Skills synced from claude.ai sit one bucket deeper:
                # synced/<bucket>/<skill>/SKILL.md. The folder itself is not one.
                skills.update(
                    skill.parent.name for skill in entry.glob("*/*/SKILL.md")
                )
            elif entry.is_dir() or entry.name.endswith(".md"):
                skills.add(entry.stem)
    if not cli_ok:
        # The CLI could not report (missing, failed, timed out): list every
        # installed plugin so the page still shows something actionable.
        installed_json = Path.home() / ".claude" / "plugins" / "installed_plugins.json"
        if installed_json.is_file():
            try:
                data = json.loads(installed_json.read_text(encoding="utf-8"))
                for key in (data.get("plugins") or {}).keys():
                    skills.add(str(key).split("@")[0])
            except Exception:
                pass
    return sorted(skills)


def _claude_config_path_from_env(source: Mapping[str, str] | None = None) -> Path:
    """The Claude config file the provider payload would read.

    Honors ``CLAUDE_CONFIG_PATH``, then ``CLAUDE_CONFIG_DIR`` (see
    ``agent_paths.claude_global_config_path``).
    """
    return claude_global_config_path(source)


def warm_claude_discovery_cache() -> None:
    """Pre-populate the Claude skill cache off the request path.

    Fire-and-forget: a failure just leaves the cache cold and the first
    request pays the cost as before.
    """

    def run() -> None:
        try:
            discover_claude_system_skills()
        except Exception:  # noqa: BLE001 - warm-up must never break startup
            logger.debug("Claude discovery warm-up failed", exc_info=True)

    threading.Thread(target=run, name="claude-discovery-warmup", daemon=True).start()


# Provider status probes share one keyword-only contract so ``setup_status``
# can enumerate them from ``ciao.provider_registry`` instead of naming each
# provider. Each probe takes whatever context it needs and ignores the rest.
def claude_status_probe(
    env: Mapping[str, str],
    *,
    config_path: Path | None = None,
    workspace_root: Path | None = None,
    **_unused: Any,
) -> dict[str, Any]:
    # Callers that only hold the environment (the engine's startup phases) get
    # the same config path the Settings card would compute.
    path = config_path or _claude_config_path_from_env(env)
    return _claude_status(env, path, workspace_root=workspace_root)


def opencode_status_probe(
    env: Mapping[str, str],
    *,
    startup: bool = False,
    inventory: bool = True,
    **_unused: Any,
) -> dict[str, Any]:
    from ciao.opencode_cli import opencode_login_status

    if not inventory:
        return opencode_login_status(inventory=False)
    return opencode_login_status(startup=startup)


# Only pass what the CLI needs to run and find its own login state.
_PROBE_ENV_KEYS = (
    "PATH",
    "HOME",
    "USERPROFILE",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SYSTEMROOT",
    "APPDATA",
    "LOCALAPPDATA",
    "PATHEXT",
)


def _probe_env(source: Mapping[str, str], *extra_keys: str) -> dict[str, str]:
    env = {key: source[key] for key in (*_PROBE_ENV_KEYS, *extra_keys) if source.get(key)}
    if not env.get("PATH"):
        from ciao.tool_path import terminal_path

        path = terminal_path()
        if path:
            env["PATH"] = path
    return env


AGY_INSTALL_URL = "https://antigravity.google/cli"
AGY_INSTALL_COMMAND = f"curl -fsSL {AGY_INSTALL_URL}/install.sh | bash"


def agy_status_probe(
    env: Mapping[str, str],
    *,
    timeout: float = 10.0,
    **_unused: Any,
) -> dict[str, Any]:
    """Check model access without starting interactive login or exposing CLI output."""
    from ciao.os_support.processes import bounded_output
    from ciao.providers.acp.agents import AGY, AGY_REQUIRED, agy_auth_command, agy_supported
    from ciao.tool_path import terminal_launch_command

    try:
        binary = agy_auth_command()[0]
    except FileNotFoundError:
        return _provider(
            name="agy", ok=False, auth="not_installed", state=PROVIDER_STATE_NOT_INSTALLED,
            command=AGY_INSTALL_COMMAND, install_url=AGY_INSTALL_URL, terminal_action="agy-install",
            detail="Install the Antigravity CLI to use Antigravity.", version="not installed",
        )
    mcp_command = terminal_launch_command("agy", binary)
    probe_env = _probe_env(env)
    deadline = time.monotonic() + timeout

    def probe(*args: str, limit: int = 65536) -> tuple[int, bytes] | None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        output = bounded_output([binary, *args], timeout=remaining, max_stdout=limit, env=probe_env)
        return (output[0], output[1]) if output is not None else None

    version = ""
    found = probe("--version", limit=32)
    if found and found[0] == 0 and re.fullmatch(rb"[0-9]{1,5}(?:\.[0-9]{1,5}){2}\r?\n?", found[1]):
        version = found[1].decode("ascii").strip()

    if not version:
        return _provider(
            name="agy", ok=False, auth="unknown", command="", mcp_command=mcp_command,
            detail="Could not verify the Antigravity CLI version. Check `agy --version`.",
        )
    if not agy_supported(version):
        return _provider(
            name="agy", ok=False, auth="unsupported_version", command="agy update",
            version=version, mcp_command=mcp_command, detail=AGY_REQUIRED,
        )
    # AGY writes help to stderr, but rejects unknown flags before handling --help.
    support = probe(*AGY.args, "--help")
    if support is None or support[0] != 0:
        unsupported = support is not None and support[0] == 1
        return _provider(
            name="agy", ok=False, auth="unsupported_version" if unsupported else "unknown",
            command="agy update" if unsupported else "", version=version, mcp_command=mcp_command,
            detail=("Update Antigravity to use ACP with --process-per-session."
                    if unsupported else "Could not verify Antigravity ACP support."),
        )

    result = probe("models")
    # agy prints one tab-separated model id and display name per line.
    ready = result is not None and result[0] == 0 and any(
        re.fullmatch(rb"\S+\t\S.*", line) for line in result[1].splitlines()
    )
    # A network error can produce the same exit code as missing credentials.
    return _provider(
        name="agy", ok=ready, auth="signed_in" if ready else "unknown",
        detail=("Signed in to Antigravity." if ready else
                "Could not verify Antigravity model access. Check your connection and sign-in."),
        command=provider_registry.require(AGY.id).login_hint, version=version, mcp_command=mcp_command,
        terminal_action="" if ready else "agy-login",
    )


# The Codex CLI's own install guide (the page the repo's CREDITS already cites).
CODEX_INSTALL_DOCS_URL = "https://developers.openai.com/codex/cli/"


def codex_status_probe(
    env: Mapping[str, str],
    *,
    timeout: float = 10.0,
    **_unused: Any,
) -> dict[str, Any]:
    """Codex install and login state for Settings.

    Installed means ``codex`` resolves and the pinned ``codex-acp`` adapter is ready, either the
    machine's own copy at the pin or the one Ciaobot installed. Signed in means ``codex login status``
    exits 0. Only the exit code is read: the command's output is never stored, returned or logged,
    so a token it might print cannot reach the PWA.
    """
    from ciao import adapter_install
    from ciao.host_terminal import codex_install_command
    from ciao.provider_versions import parse_cli_version
    from ciao.providers.acp.agents import codex_binary

    codex = codex_binary()
    probe_env = _probe_env(env, "CODEX_HOME")
    if codex is None:
        return _provider(
            name="codex",
            ok=False,
            auth="not_installed",
            state=PROVIDER_STATE_NOT_INSTALLED,
            command=codex_install_command(),
            detail=adapter_message(adapter_install.CODEX_ADAPTER, "cli_missing", startup=False),
            adapter_state="cli_missing",
            version="not installed",
            install_url=CODEX_INSTALL_DOCS_URL,
            terminal_action="codex-install",
        )
    version = "unknown"
    try:
        found = subprocess.run(
            [codex, "--version"],
            capture_output=True,
            stdin=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
            env=probe_env,
        )
        version = parse_cli_version(found.stdout) or "unknown"
    except (OSError, subprocess.SubprocessError):
        version = "unknown"
    state = adapter_install.detect(adapter_install.CODEX_ADAPTER)
    if state != "ready":
        # The CLI is present but its ACP adapter is not runnable: adapter_missing, or a Node failure.
        installing = adapter_install.install_in_progress(adapter_install.CODEX_ADAPTER)
        return _provider(
            name="codex",
            ok=False,
            auth=adapter_row_auth(state),
            state=adapter_row_state(state),
            command=codex_install_command(),
            detail=adapter_message(adapter_install.CODEX_ADAPTER, state, startup=False, installing=installing),
            adapter_state=state,
            installing=installing,
            version=version,
            install_url=CODEX_INSTALL_DOCS_URL,
            terminal_action="codex-install",
            mcp_command=codex_launch_command(),
        )
    try:
        status = subprocess.run(
            [codex, "login", "status"],
            capture_output=True,
            stdin=subprocess.DEVNULL,
            timeout=timeout,
            check=False,
            env=probe_env,
        )
    except (OSError, subprocess.SubprocessError):
        return _provider(
            name="codex",
            ok=False,
            auth="unknown",
            command="codex login",
            detail="codex login status did not answer.",
            version=version,
            terminal_action="codex-login",
            mcp_command=codex_launch_command(),
        )
    if status.returncode == 0:
        return _provider(
            name="codex",
            ok=True,
            auth="signed_in",
            command="codex login",
            detail="Signed in to Codex.",
            version=version,
            adapter=adapter_install.describe(adapter_install.CODEX_ADAPTER, "ready"),
            mcp_command=codex_launch_command(),
        )
    return _provider(
        name="codex",
        ok=False,
        auth="logged_out",
        command="codex login",
        detail="Codex is installed but not signed in. Run the sign-in command in a terminal.",
        version=version,
        terminal_action="codex-login",
        mcp_command=codex_launch_command(),
    )


# Where the wizard sends someone who has no Claude Code at all. Kept as a
# constant so the PWA and the CLI point at the same page.
CLAUDE_INSTALL_DOCS_URL = (
    "https://code.claude.com/docs/en/quickstart#step-1-install-claude-code"
)


def _claude_cli_unsupported(version: str) -> bool:
    """Whether the pinned adapter refuses this CLI. An unreadable version is not evidence of that."""
    from ciao.adapter_install import CLAUDE_CLI_MIN_VERSION

    found = re.match(r"(\d+)\.(\d+)\.(\d+)", version)
    return found is not None and tuple(map(int, found.groups())) < tuple(map(int, CLAUDE_CLI_MIN_VERSION.split(".")))


def claude_install_command() -> str:
    """The documented one-line installer."""
    return "curl -fsSL https://claude.ai/install.sh | bash"


# Adapter states where the CLI is present but Node cannot run the adapter: a failure, not a missing install.
_NODE_ADAPTER_STATES = ("node_missing", "node_old")


def adapter_row_state(state: str) -> str:
    """The explicit provider-row state for one ``adapter_install`` state.

    A missing CLI is ``not_installed`` (neutral). A missing or outdated adapter with the CLI present
    is ``adapter_missing``. Node that is missing or too old is ``failed``.
    """
    if state == "ready":
        return PROVIDER_STATE_READY
    if state == "cli_missing":
        return PROVIDER_STATE_NOT_INSTALLED
    if state in _NODE_ADAPTER_STATES:
        return PROVIDER_STATE_FAILED
    return PROVIDER_STATE_ADAPTER_MISSING


def adapter_row_auth(state: str) -> str:
    """The row's ``auth``: a Node failure leaves the CLI installed, so it is not "not installed"."""
    return "unknown" if state in _NODE_ADAPTER_STATES else "not_installed"


def adapter_message(adapter: str, state: str, *, startup: bool, installing: bool = False) -> str:
    """The one message for an adapter that is not ready, for the Settings card or a startup phase.

    ``adapter_install.describe`` supplies the facts. This adds only the next step: the card names its
    install button and the install line, and the startup phase, which has no button, points at Settings.
    """
    from ciao import adapter_install

    if installing:
        return f"The ACP adapter {adapter} is installing in the background."
    facts = adapter_install.describe(adapter, state)
    if state not in ("adapter_missing", "adapter_outdated"):
        return facts
    if startup:
        return f"{facts} Open Settings → Providers to install it."
    return f"{facts} Install it with the button below, or run: {adapter_install.install_command(adapter)}"


def startup_phase_detail(status: Mapping[str, Any], *, installing: bool = False) -> str:
    """The startup phase's message for one provider probe result."""
    from ciao.adapter_install import PROVIDER_ADAPTERS

    if status.get("state") == PROVIDER_STATE_ADAPTER_MISSING:
        return adapter_message(
            PROVIDER_ADAPTERS[str(status["name"])],
            str(status.get("adapter_state") or "adapter_missing"),
            startup=True,
            installing=installing,
        )
    return str(status.get("detail") or "")


def claude_path_command(directory: str = "") -> str:
    """Shell line that puts ``directory`` on the login PATH.

    The documented installer drops ``claude`` into ``~/.local/bin``, which is
    not on a default macOS PATH, so the very next command in the user's
    terminal still reports "command not found". The installer prints this line
    itself; repeating it here means the wizard can hand it over as a second
    copyable step instead of leaving the user stuck one command short.
    """
    target = directory or str(Path.home() / ".local" / "bin")
    return path_hint(target, persist=True)


def claude_path_hint(cli_path: str) -> str:
    """PATH line worth offering for ``cli_path``, or "" when none is.

    Nothing to fix when the user's terminal already resolves ``claude``, and
    nothing to suggest when the only binary is the one inside the app: its
    directory does not belong on anybody's PATH, and ``claude_auth_command``
    names that binary in full instead.
    """
    from ciao.tool_path import resolve_on_terminal_path

    try:
        if resolve_on_terminal_path("claude"):
            return ""
    except Exception:
        return ""
    if not cli_path:
        # Not installed yet: point at where the documented installer puts it.
        return claude_path_command()
    directory = os.path.dirname(cli_path)
    return claude_path_command(directory) if directory else ""


def claude_auth_command(cli_path: str = "") -> str:
    """Terminal command that signs the user into Claude Code.

    Deliberately not ``ciao auth claude``: an app install keeps the engine
    inside ``Ciaobot.app`` and puts nothing named ``ciao`` on PATH, so that
    command only ever worked from a dev checkout. In a normal install the
    user's shell either finds nothing or finds an unrelated ``ciao`` and
    answers with a confusing "Unknown command 'auth'". Claude's own login
    command works in every install.

    The bare word is only usable when the user's own terminal resolves it --
    which is why this asks ``resolve_on_terminal_path`` rather than the
    augmented lookup Ciaobot uses to *run* the CLI: that one adds
    ``~/.local/bin`` and Homebrew whether or not the user's shell has them, so
    it would answer "yes" for exactly the newly installed CLI whose directory
    is still missing from PATH. Ciaobot runs the ``claude`` it resolves by
    absolute path, so the command names that binary instead when the bare word
    would not resolve in the user's terminal.
    """
    from ciao.tool_path import resolve_on_terminal_path

    try:
        in_terminal = resolve_on_terminal_path("claude")
    except Exception:
        in_terminal = None
    if in_terminal:
        return "claude auth login"
    binary = cli_path or claude_cli_path()
    return f"{shlex.quote(binary)} auth login" if binary else "claude auth login"


def claude_launch_command(cli_path: str = "") -> str:
    """Terminal line that starts Claude Code; the PWA then types ``mcp_slash``.

    Same PATH rule as ``claude_auth_command``: the bare word only when the
    user's terminal resolves it, else the binary named by absolute path.
    """
    from ciao.tool_path import terminal_launch_command

    return terminal_launch_command("claude", cli_path or claude_cli_path())


def codex_launch_command() -> str:
    """Terminal line that starts the Codex CLI; the PWA then types ``mcp_slash``."""
    from ciao.providers.acp.agents import codex_binary
    from ciao.tool_path import terminal_launch_command

    return terminal_launch_command("codex", codex_binary())


def claude_app_path() -> str:
    """Path to an installed Claude desktop app, or "".

    The desktop app ships Claude Code too. Detecting it lets setup explain that
    its app-private login is separate from the CLI credential store.
    """
    home = Path.home()
    candidates: list[Path] = []
    if sys.platform == "darwin":
        candidates = [
            Path("/Applications/Claude.app"),
            home / "Applications" / "Claude.app",
            Path("/Applications/Claude Code.app"),
            home / "Applications" / "Claude Code.app",
        ]
    else:
        candidates = [Path("/opt/Claude"), Path("/usr/share/claude")]
    for candidate in candidates:
        try:
            if candidate.exists():
                return str(candidate)
        except OSError:
            continue
    return ""


def claude_cli_path() -> str:
    """Absolute path to the user's ``claude`` CLI, or "".

    ``resolve_tool`` (not ``shutil.which``) because the engine often runs under
    launchd with a stripped PATH that omits ``~/.local/bin`` and Homebrew, where
    the documented installers put ``claude``.
    """
    from ciao.tool_path import resolve_tool

    try:
        resolved = resolve_tool("claude")
    except Exception:
        resolved = None
    return resolved or shutil.which("claude") or ""


def _claude_status(
    env: Mapping[str, str],
    config_path: Path,
    *,
    workspace_root: Path | None = None,
) -> dict[str, Any]:
    from ciao.provider_versions import release_check, update_command

    from ciao import adapter_install

    binary = claude_cli_path()
    version = _cli_version(binary) if binary else "not installed"
    check = release_check("claude", version, binary=binary) if binary else None
    claude_skills = discover_claude_system_skills()
    adapter_state = adapter_install.detect(adapter_install.CLAUDE_ADAPTER) if binary else "cli_missing"
    if binary and adapter_state != "ready":
        # Claude chats run through the adapter, so a CLI without it cannot run a turn.
        installing = adapter_install.install_in_progress(adapter_install.CLAUDE_ADAPTER)
        return _provider(
            name="claude",
            ok=False,
            auth=adapter_row_auth(adapter_state),
            state=adapter_row_state(adapter_state),
            command=adapter_install.install_command(adapter_install.CLAUDE_ADAPTER),
            detail=adapter_message(adapter_install.CLAUDE_ADAPTER, adapter_state, startup=False, installing=installing),
            adapter_state=adapter_state,
            installing=installing,
            version=version,
            skills=claude_skills,
            cli_path=binary,
            release_check=check,
            path_command=claude_path_hint(binary),
            terminal_action="claude-install",
        )
    if not binary:
        # No CLI means no chats, whatever credentials exist: report the install
        # step rather than an auth command the user cannot run yet.
        app_path = claude_app_path()
        detail = (
            f"The Claude desktop app is installed ({app_path}), but Ciaobot runs "
            "chats through the claude CLI, which is not on PATH."
            if app_path
            else "Claude Code is not installed on this machine."
        )
        return _provider(
            name="claude",
            ok=False,
            auth="not_installed",
            state=PROVIDER_STATE_NOT_INSTALLED,
            command=claude_install_command(),
            detail=detail,
            version=version,
            skills=claude_skills,
            install_url=CLAUDE_INSTALL_DOCS_URL,
            app_path=app_path,
            path_command=claude_path_hint(""),
            terminal_action="claude-install",
        )
    if _claude_cli_unsupported(version):
        # Every session/new would fail with a bare internal error, signed in or not.
        return _provider(
            name="claude",
            ok=False,
            auth="unsupported_version",
            command=update_command("claude", adapter_install.CLAUDE_CLI_MIN_VERSION, binary),
            detail=(
                f"Claude Code {adapter_install.CLAUDE_CLI_MIN_VERSION} or newer is required. "
                f"Installed: {version}. Update it, then check again."
            ),
            version=version,
            skills=claude_skills,
            cli_path=binary,
            release_check=check,
            path_command=claude_path_hint(binary),
        )
    auth_status = claude_auth_status(binary, env=env)
    if auth_status["logged_in"]:
        email = auth_status.get("email", "")
        org_name = auth_status.get("org_name", "")
        account = email or org_name or "Claude OAuth"
        detail = f"Signed in as {email}" if email else "Claude OAuth is connected."
        if org_name and email:
            detail += f" Organization: {org_name}."
        return _provider(
            name="claude",
            ok=True,
            auth="oauth",
            command=claude_auth_command(binary),
            detail=detail,
            version=version,
            account=account,
            skills=claude_skills,
            cli_path=binary,
            release_check=check,
            terminal_action="claude-login",
            mcp_command=claude_launch_command(binary),
            adapter=adapter_install.describe(adapter_install.CLAUDE_ADAPTER, "ready"),
        )
    # No fallback on unparseable probe output: a timeout or process error is
    # not evidence of authentication, and neither is Desktop metadata — an
    # `oauthAccount` block in ~/.claude.json can belong to the Desktop app
    # while the CLI credential store is signed out (issue #347). Fail closed.
    if auth_status.get("cli_too_old"):
        # This CLI predates `claude auth status`; reporting it as "signed out"
        # would send the user to re-authenticate against a command that
        # cannot exist yet, instead of upgrading (issue #354). Still fails
        # closed (`ok=False`) — this only changes the actionable text, which
        # is the field the PWA already renders verbatim for every provider
        # row, so no new field needs plumbing through to the client.
        return _provider(
            name="claude",
            ok=False,
            auth="missing",
            command=claude_install_command(),
            detail=(
                "This Claude CLI build is too old to report sign-in status "
                "(`claude auth status` is not a recognized command). Upgrade "
                "the Claude CLI, then check again."
            ),
            version=version,
            skills=claude_skills,
            install_url=CLAUDE_INSTALL_DOCS_URL,
            cli_path=binary,
            release_check=check,
            path_command=claude_path_hint(binary),
            terminal_action="claude-install",
            mcp_command=claude_launch_command(binary),
        )
    app_path = claude_app_path()
    auth_command = claude_auth_command(binary)
    detail = (
        "Claude Desktop uses an app-private login. Sign in once via "
        f"`{auth_command}`; no separate CLI install is needed."
        if app_path
        else "Run Claude OAuth."
    )
    return _provider(
        name="claude",
        ok=False,
        auth="missing",
        command=auth_command,
        detail=detail,
        version=version,
        skills=claude_skills,
        cli_path=binary,
        release_check=check,
        # An installed CLI the terminal cannot find still needs the PATH line:
        # the user is about to be handed a command to type into that terminal.
        path_command=claude_path_hint(binary),
        terminal_action="claude-login",
        mcp_command=claude_launch_command(binary),
    )


#  Commander.js-style CLIs (which `claude` is) reject an unknown subcommand
#  with one of these shapes on stderr (occasionally stdout), e.g.
#  "error: unknown command 'auth'". An old `claude` binary predating the
#  `auth` subcommand fails this way, and must be told apart from a real
#  "not signed in" so the message points at upgrading, not re-authenticating.
_UNKNOWN_SUBCOMMAND_RE = re.compile(
    r"unknown command|unrecognized command|no such command", re.IGNORECASE
)


def _looks_like_unknown_subcommand(*texts: str) -> bool:
    return any(_UNKNOWN_SUBCOMMAND_RE.search(text or "") for text in texts)


def claude_auth_status(
    binary: str,
    *,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Probe the Claude Code credential store without making a network call."""
    result: dict[str, Any] = {
        "logged_in": False,
        "unparseable": False,
        "email": "",
        "org_name": "",
        # Set when `claude auth status` itself is unavailable (an old CLI
        # predating the `auth` subcommand) rather than reachable-but-signed-out.
        "cli_too_old": False,
    }
    process_env = child_env()
    if env is not None:
        process_env.update(env)
    try:
        completed = subprocess.run(
            [binary, "auth", "status", "--json"],
            capture_output=True,
            text=True, encoding="utf-8",
            timeout=_CLAUDE_AUTH_STATUS_TIMEOUT_SECONDS,
            check=False,
            env=process_env,
        )
    except (OSError, subprocess.TimeoutExpired):
        return result
    if completed.returncode != 0:
        # Fail closed either way (`logged_in` stays False), but an unknown
        # subcommand is not evidence of being signed out — it means this CLI
        # cannot even report status, so say that instead (issue #354).
        if _looks_like_unknown_subcommand(completed.stdout or "", completed.stderr or ""):
            result["cli_too_old"] = True
        return result
    try:
        payload = json.loads(completed.stdout or "")
    except (TypeError, ValueError):
        result["unparseable"] = True
        return result
    if not isinstance(payload, dict):
        result["unparseable"] = True
        return result
    result["logged_in"] = payload.get("loggedIn") is True
    result["email"] = str(payload.get("email", "")).strip()
    result["org_name"] = str(payload.get("orgName", "")).strip()
    return result


def _workspace_guide_present(workspace_root: Path) -> bool:
    """True when the workspace has a guide both providers will discover.

    ``AGENTS.md`` is that guide. It used to be a symlink at ``CLAUDE.md``,
    because Claude Code read only the latter; since 2.1.277 it reads
    ``AGENTS.md`` natively whenever no ``CLAUDE.md`` is present, so the pair is
    gone (see ciao/workspace_guide.py). A pre-migration install still passes
    this check on its legacy ``CLAUDE.md`` — the guide is there, it just has
    not been renamed yet.
    """
    try:
        return guide_path(workspace_root).is_file()
    except OSError:
        return False


def _memory_regions_well_formed(workspace_root: Path) -> bool:
    """True when both bounded memory regions are present and well-formed in the guide."""
    from ciao.memory_tool import diagnose_guide

    guide = guide_path(workspace_root)
    return guide.is_file() and not diagnose_guide(guide)


def provider_connection_status(
    descriptor: provider_registry.ProviderDescriptor, config: Any, env: Mapping[str, str],
    *, config_path: Path | None = None, workspace_root: Path | None = None,
) -> dict[str, Any]:
    if not provider_registry.is_enabled(config, descriptor.id):
        return _provider(name=descriptor.id, ok=False, state="disabled", auth="disabled", command="")
    return descriptor.status_probe(
        env, config=config, config_path=config_path, workspace_root=workspace_root,
    )


def setup_status(
    config: Any,
    *,
    env: Mapping[str, str] | None = None,
    claude_config_path: Path | None = None,
) -> dict[str, Any]:
    """Return setup readiness for the wizard and expert CLI.

    ``env`` is injectable for tests and lets the API route pass the live
    process environment without exposing secret values in the response.
    """
    # No cache-clear here any more. This endpoint is polled every 2s by the
    # wizard, and clearing forced a fresh ~0.74s login shell on every one of
    # those polls. `tool_path.terminal_path` now invalidates on the mtimes of
    # the files a login shell reads, so the answer still refreshes the moment
    # the user saves their rc file — without a spawn when nothing changed.
    source = env if env is not None else os.environ
    # ``Path.cwd()`` cannot be the getattr default: it is evaluated even when the
    # config carries an explicit workspace_root, and it raises once the cwd is gone.
    configured_root = getattr(config, "workspace_root", None)
    workspace_root = _resolve_root(configured_root if configured_root is not None else Path("."))
    configured_vault = getattr(config, "vault_root", None)
    vault_root = _resolve_root(
        configured_vault if configured_vault is not None else workspace_root / "memory-vault"
    )
    config_path = claude_config_path or _claude_config_path_from_env(source)

    checks = [
        _check(
            check_id="workspace",
            label="Workspace folder",
            ok=workspace_root.is_dir(),
            required=True,
            detail=str(workspace_root),
        ),
        _check(
            check_id="vault",
            label="Vault folder",
            ok=vault_root.is_dir(),
            required=True,
            detail=str(vault_root),
        ),
        _check(
            check_id="workspace_guides",
            label="Workspace guide",
            ok=_workspace_guide_present(workspace_root),
            # Optional: sync-skills seeds the guide on the next startup, and a
            # pre-migration install still passes on its legacy CLAUDE.md.
            required=False,
            detail=str(guide_path(workspace_root)),
        ),
        _check(
            check_id="memory_regions",
            label="Bounded memory regions",
            ok=_memory_regions_well_formed(workspace_root),
            # Optional: sync-skills self-heals missing regions on the next
            # startup, so this is informational rather than blocking.
            required=False,
            detail=str(guide_path(workspace_root)),
        ),
        _check(
            check_id="pwa_auth_token",
            label="PWA auth token",
            ok=bool(getattr(config, "pwa_auth_token", "")),
            required=True,
        ),
    ]
    providers = {
        descriptor.id: provider_connection_status(
            descriptor, config, source, config_path=config_path, workspace_root=workspace_root,
        )
        for descriptor in provider_registry.descriptors()
        if descriptor.status_probe_path
    }
    # Routing backends, not runtime providers: they have no provider module and
    # run through Claude Code, but Settings still shows their credential state.
    configured = all(row["ok"] for row in checks if row["required"])
    provider_ready = any(row["ok"] for row in providers.values())
    bootstrap = bool(getattr(config, "bootstrap_mode", False))
    return {
        "configured": configured and provider_ready,
        "bootstrap": bootstrap,
        "mode": "bootstrap" if bootstrap else "configured",
        "workspace_root": str(workspace_root),
        "vault_root": str(vault_root),
        "port": int(getattr(config, "pwa_port", 0) or 0),
        "checks": checks,
        "providers": providers,
        "provider_ready": provider_ready,
    }
