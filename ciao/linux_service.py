"""Render a system-level systemd unit without privileged side effects."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from importlib import resources
import json
from pathlib import Path
import os
import re
import subprocess
import sys
import tempfile
import urllib.request

from ciao.os_support.limits import SERVER_NOFILE_TARGET
from ciao.os_support.tool_path import dedupe_path


# Where docs/LINUX.md installs the unit, and the only owner whose copy is trusted.
UNIT_PATH = Path("/etc/systemd/system/ciaobot.service")
TRUSTED_UNIT_UID = 0
# The stamped installer of the newest stable release (scripts/install.sh).
LATEST_INSTALLER_URL = "https://github.com/raffaelefarinaro/ciaobot/releases/latest/download/install.sh"
SUPERVISOR_COMMAND = "-I -m ciao.linux_supervisor"


def _unquote(value: str) -> str:
    """Reverse :func:`_quoted`; an unquoted value is returned as written."""
    if len(value) >= 2 and value.startswith('"') and value.endswith('"'):
        inner = value[1:-1]
        escapes = {"\\\\": "\\", '\\"': '"', "%%": "%"}
        return re.sub(r'\\\\|\\"|%%', lambda match: escapes[match.group(0)], inner)
    return value


def unit_workspace(path: Path = UNIT_PATH) -> Path | None:
    """The workspace recorded in the installed unit, or ``None`` if it is not trusted.

    Read-only and independent of the caller's environment. The engine runs as an
    unprivileged account, so a unit owned by ``TRUSTED_UNIT_UID`` and writable
    by nobody else is one the agent cannot have planted or edited.
    """
    try:
        info = path.stat()
        if info.st_uid != TRUSTED_UNIT_UID or info.st_mode & 0o022:
            return None
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None
    found: str | None = None
    for line in text.splitlines():
        key, sep, value = line.strip().partition("=")
        if not sep or key.strip() != "Environment":
            continue
        assignment = _unquote(value.strip())
        if assignment.startswith("CIAO_WORKSPACE="):
            found = assignment[len("CIAO_WORKSPACE="):]
    if not found:
        return None
    workspace = Path(found)
    return workspace if workspace.is_absolute() else None


def _quoted(value: str) -> str:
    if any(ord(char) < 32 or ord(char) == 127 for char in value):
        raise ValueError("Service values must not contain control characters")
    # systemd expands specifiers even inside quotes. Environment= does not
    # expand shell variables; ExecStart= additionally needs literal dollars.
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%") + '"'


def render_service(*, workspace: Path, user: str, home: Path, python: Path,
                   supervised: bool = False) -> str:
    if user == "root" or not re.fullmatch(r"[a-z_][a-z0-9_-]*\$?", user):
        raise ValueError("Choose an unprivileged Linux service account")
    for path in (workspace, home, python):
        if not path.is_absolute():
            raise ValueError("Workspace, home, and Python paths must be absolute")
        text = str(path)
        if any(ord(char) < 32 or ord(char) == 127 for char in text):
            raise ValueError("Service paths must not contain control characters")
        if text != text.rstrip():
            raise ValueError("Service paths must not end with whitespace")
    if "\\" in str(workspace):
        raise ValueError(
            "Workspace path must not contain a backslash: WorkingDirectory= "
            "takes a literal path and the unit-file lexer would consume the "
            "backslash as an escape, silently changing the directory"
        )
    # Do not resolve python: resolving a virtualenv symlink would select the
    # system interpreter and lose the installed Ciaobot dependencies.
    # The interpreter's folder is often /usr/bin already, so the composed PATH is
    # deduplicated like every other PATH this package hands on.
    tool_path = dedupe_path(f"{python.parent}:{home}/.local/bin:/usr/local/bin:/usr/bin:/bin")
    template = resources.files("ciao.stock").joinpath("deploy/ciaobot.service.tmpl").read_text(encoding="utf-8")
    return template.format(
        user=user,
        # WorkingDirectory= takes one literal absolute path: quoting is not
        # supported (systemd-analyze rejects a quoted value as "not
        # absolute"), while % specifiers are still expanded, hence %% above.
        # Quotes stay literal; backslashes are refused outright above.
        # ExecStart=/Environment= do accept quoting, so those keep _quoted().
        workspace=str(workspace).replace("%", "%%"),
        workspace_env=_quoted(f"CIAO_WORKSPACE={workspace}"),
        home_env=_quoted(f"HOME={home}"),
        path_env=_quoted(f"PATH={tool_path}"),
        python=_quoted(str(python)).replace("$", "$$"),
        command=SUPERVISOR_COMMAND if supervised else "-m ciao.cli run",
        nofile=SERVER_NOFILE_TARGET,
    )


INSTALL_SCRIPT = (  # constant: no user data is ever interpolated; the unit arrives on stdin
    'umask 022; stage=$(mktemp -d) || exit 1; '
    'cat > "$stage/ciaobot.service" && '
    'systemd-analyze verify "$stage/ciaobot.service" && '
    'install -m 644 "$stage/ciaobot.service" /etc/systemd/system/ciaobot.service; '
    'rc=$?; rm -rf "$stage"; exit $rc'
)


class UnitConflict(ValueError):
    """An existing unit runs another interpreter (a source install)."""


@dataclass(frozen=True)
class ServicePlan:
    """The rendered unit and the privileged commands that install it."""

    unit: str
    commands: tuple[tuple[tuple[str, ...], str | None], ...]  # (argv, stdin)


def _first_exec_token(value: str) -> str | None:
    """The value's first ExecStart token, keeping a quoted token whole."""
    if value.startswith('"'):
        escaped = False
        for index, char in enumerate(value[1:], start=1):
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                return value[: index + 1]
        return None
    return next(iter(value.split()), None)


def installed_unit_python(path: Path = UNIT_PATH) -> Path | None:
    """The interpreter in the unit's ExecStart (first token, `_unquote`d, `$$`→`$`), or None."""
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None
    for line in text.splitlines():
        key, sep, value = line.strip().partition("=")
        if not sep or key.strip() != "ExecStart":
            continue
        token = _first_exec_token(value.strip())
        if token is None:
            return None
        return Path(_unquote(token).replace("$$", "$"))
    return None


def _unit_user(path: Path) -> str | None:
    """The last ``User=`` assignment in the unit, ``None`` when unreadable."""
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None
    found: str | None = None
    for line in text.splitlines():
        key, sep, value = line.strip().partition("=")
        if not sep or key.strip() != "User":
            continue
        found = _unquote(value.strip())
    return found


def _existing_unit(path: Path) -> bool:
    """Whether ``path`` names anything, counting a dangling symlink.

    ``Path.exists`` follows the link and answers False when it dangles, but a
    link sitting at the unit path still blocks a fresh install, so this probes
    the link itself (``lstat`` never follows symlinks). A permission failure is
    not "absent": refusing beats planning an install this account cannot inspect.
    """
    try:
        os.lstat(path)
    except FileNotFoundError:
        return False
    except PermissionError as exc:
        raise ValueError(
            f"Cannot check {path}: permission denied. Refusing to install over a "
            "unit this account cannot inspect."
        ) from exc
    return True


def _readable(value: object) -> str:
    """A conflict message's rendering of a recorded value that may be unreadable."""
    return "nothing readable" if value is None else str(value)


def _supervised_base(unit_path: Path, user: str, home: Path, python: Path) -> Path | None:
    """Keep the trusted unit's base when reinstalling from it or its active child."""
    if unit_workspace(unit_path) is None or _unit_user(unit_path) != user:
        return None
    base = installed_unit_python(unit_path)
    if base is None or not base.is_absolute():
        return None
    command = _quoted(str(base)).replace("$", "$$")
    try:
        if f"ExecStart={command} {SUPERVISOR_COMMAND}" not in unit_path.read_text(encoding="utf-8").splitlines():
            return None
        if python == base:
            return base
        root = home / ".local/state/ciaobot/linux-updates"
        if python.parent.parent.parent != root / "releases":
            return None
        active = json.loads((root / "active.json").read_bytes())
        if isinstance(active, dict) and active.get("version") == python.parent.parent.name:
            if python == root / "releases" / active["version"] / "bin/python":
                return base
    except (OSError, ValueError):
        return None
    return None


def plan_install(*, workspace: Path, user: str, home: Path, python: Path,
                 replace: bool = False, start: bool = True,
                 unit_path: Path = UNIT_PATH) -> ServicePlan:
    """Render the unit for the invoking account and plan its privileged install.

    Raises :class:`UnitConflict` when ``unit_path`` exists, ``replace`` is not
    set, and the existing unit is not what this install would write: either its
    ``ExecStart`` interpreter is not this env's ``python`` (a source install),
    or, with the same interpreter, it records a different ``CIAO_WORKSPACE`` or
    ``User``. Taking such a unit over silently would strand an install people
    already have (#3131 D3).
    """
    existing = _existing_unit(unit_path)
    supervised = os.environ.get("CIAO_LINUX_INSTALLER") == "1"
    if existing and not supervised:
        base = _supervised_base(unit_path, user, home, python)
        if base is not None:
            python = base
            supervised = True
    unit = render_service(workspace=workspace, user=user, home=home, python=python, supervised=supervised)
    if existing and not replace:
        installed = installed_unit_python(unit_path)
        if installed != python:
            shown = str(installed) if installed else "an interpreter that cannot be read"
            raise UnitConflict(
                f"{unit_path} exists and runs Ciaobot with {shown}, but this "
                f"install runs {python}: that unit belongs to a source install, "
                "and installing over it would break that install. See "
                "docs/LINUX.md#existing-source-installs, or pass --replace to "
                "take the unit over."
            )
        recorded_workspace = unit_workspace(unit_path)
        recorded_user = _unit_user(unit_path)
        differences: list[str] = []
        if recorded_workspace != workspace:
            differences.append(
                f"its CIAO_WORKSPACE is {_readable(recorded_workspace)} but this "
                f"install would write CIAO_WORKSPACE={workspace}"
            )
        if recorded_user != user:
            differences.append(
                f"its User is {_readable(recorded_user)} but this install would "
                f"write User={user}"
            )
        if differences:
            raise UnitConflict(
                f"{unit_path} exists and already runs {python}, but "
                + "; ".join(differences)
                + ". Installing over it would repoint that install. See "
                "docs/LINUX.md#existing-source-installs, or pass --replace to "
                "take the unit over."
            )
    commands: list[tuple[tuple[str, ...], str | None]] = [
        (("sudo", "sh", "-c", INSTALL_SCRIPT), unit),
        (("sudo", "systemctl", "daemon-reload"), None),
        (("sudo", "systemctl", "enable", "ciaobot.service"), None),
    ]
    if start:
        commands.append((("sudo", "systemctl", "restart", "ciaobot.service"), None))
    return ServicePlan(unit=unit, commands=tuple(commands))


def run_plan(plan: ServicePlan, *, run: Callable[[Sequence[str], str | None], None]) -> None:
    """Run the plan's commands in order; ``run`` receives ``(argv, stdin)``."""
    for argv, stdin in plan.commands:
        run(argv, stdin)


def _download(url: str, dest: Path) -> None:
    """Fetch ``url`` into ``dest``. Only https is accepted, as in the installer itself."""
    if not url.startswith("https://"):
        raise ValueError(f"refusing to fetch a non-https installer: {url}")
    with urllib.request.urlopen(url, timeout=60) as response:
        dest.write_bytes(response.read())


def _run(argv: Sequence[str]) -> int:
    return subprocess.call(list(argv))


def run_update(
    argv: Sequence[str],
    *,
    fetch: Callable[[str, Path], None] = _download,
    run: Callable[[Sequence[str]], int] = _run,
) -> int:
    """Update a Linux install by re-running the latest stamped installer as this account.

    The installer is the update: it re-downloads the release wheel, checks it
    against the digest stamped into the script, refreshes the uv tool env and
    re-installs the unit. ``argv`` (for example ``--no-service``) is passed
    through to it. The child's exit status is the answer.
    """
    with tempfile.TemporaryDirectory(prefix="ciaobot-update-") as tmp:
        script = Path(tmp) / "install.sh"
        try:
            fetch(LATEST_INSTALLER_URL, script)
        except (OSError, ValueError) as exc:
            print(f"ciao update: could not download the installer: {exc}", file=sys.stderr)
            return 1
        return run(["sh", str(script), *argv])
