"""Move the install workspace to another folder: ``ciao workspace-move``.

The install workspace (``CIAO_WORKSPACE``: ``.env``, ``.runtime/``, the vault,
skills, the agent roots) cannot be moved by editing ``.env``: the engine finds
``.env`` *inside* the workspace, and the service definition (the LaunchAgent on
macOS, the systemd unit on Linux) is what names the folder. A move therefore
has to stop the engine, rename the folder, repair what recorded the old
absolute path, repoint the service definition and start the engine again —
and the engine cannot do that to itself while it runs.

So the work is split the way an engine update is:

* :func:`plan` is read-only. It answers whether a move to ``target`` is safe
  and what the operator should know first. The CLI prints it; the PWA shows it.
* :func:`start` records an operation outside the workspace and hands it to a
  one-shot job that is a *sibling* of the engine's own service (a launchd job),
  so stopping the engine cannot take the move with it.
  The CLI's ``--apply`` and the Settings button both call it.
* :func:`run_move` is that job: drain, stop, rename, rewrite, repoint, start,
  verify — and on any failure after the rename, put everything back and start
  the engine where it was.

The record lives beside the update state, outside every workspace, so it
survives the move and the PWA can read the outcome once the engine is back.
There is no separate undo: moving the folder back is the same operation.
"""

from __future__ import annotations

import argparse
import errno
import http.client
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from dataclasses import asdict, dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from types import SimpleNamespace
from typing import IO, Any, Callable, Protocol

from ciao.os_support.locks import lock_exclusive, unlock
from ciao.os_support.private import make_private, mkstemp_private
from ciao.os_support.processes import isolated_probe_flags
from ciao.server_host import (
    MOVE_HOST_PROTOCOL,
    HostOwnership,
    ServerHostError,
    host_interpreter,
    host_move_argv,
)

OPERATION_NAME = "operation.json"
LOCK_NAME = "move.lock"
JOB_LABEL = "com.ciao.workspace-move"
JOB_PLIST_NAME = f"{JOB_LABEL}.plist"
JOB_LOG_NAME = "workspace-move.log"
DEFINITION_BACKUP_PREFIX = "service-definition"
LINUX_UNIT = "ciaobot.service"
LINUX_UNIT_DIR = Path("/etc/systemd/system")
_LINUX_PROC = Path("/proc")
# How docs/LINUX.md installs the CLI; root's PATH does not include the venv.
LINUX_CLI = "/opt/ciaobot/venv/bin/ciao"

PHASES = (
    "queued",
    "draining",
    "stopping",
    "moving",
    "rewriting",
    "repointing",
    "starting",
    "verifying",
    "done",
    "failed",
    "rolling_back",
    "rolled_back",
    "rollback_failed",
)
TERMINAL_PHASES = frozenset({"done", "failed", "rolled_back", "rollback_failed"})

# The `.runtime` JSON files that record absolute paths under the workspace.
# A fixed list rather than every `*.json`: transcripts and caches are large,
# and a cache keyed by an old path simply regenerates.
_RUNTIME_JSON = (
    "web_projects.json",
    "state.json",
    "background/state.json",
)
# Never walked for symlinks: large, and nothing Ciaobot links from lives there.
_SYMLINK_WALK_PRUNE = frozenset({".git", "node_modules", ".venv", ".runtime", "__pycache__"})

_POLL_INTERVAL = 1.0
# For the GET probes only.
_HTTP_TIMEOUT = 5.0
# Drain and cancel POSTs reach an engine that is busy by definition, and the
# handler only does in-memory work, so 30s tolerates an event-loop stall
# without hiding a dead engine. Matches _STOP_TIMEOUT.
_DRAIN_REQUEST_TIMEOUT = 30.0
_IDLE_POLLS_REQUIRED = 3
_DRAIN_TIMEOUT = 600.0
_STOP_TIMEOUT = 30.0
_READY_TIMEOUT = 120.0
_QUEUED_GRACE = 120.0
# Phases in which nothing on disk has changed yet: a job that died here left
# the workspace where it was.
_PRE_MOVE_PHASES = frozenset({"queued", "draining", "stopping"})

_LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

GetJson = Callable[[str], "dict[str, Any] | None"]
PostJson = Callable[[str, "dict[str, Any] | None"], "dict[str, Any]"]
Sleep = Callable[[float], None]
Clock = Callable[[], float]


class MoveError(RuntimeError):
    """A move could not start or did not finish. The message is for the operator."""


class EngineHost(Protocol):
    """The part of :class:`ciao.update_host.UpdateHost` a move needs."""

    def engine_port(self) -> int: ...

    def start_engine(self) -> Any: ...

    def stop_engine(self, wait: Callable[[], bool] | None = None) -> bool: ...


class ServiceDefinition(Protocol):
    """The engine's service definition, which names the workspace folder."""

    def workspace(self) -> Path | None:
        """The workspace the definition serves, or None when there is none."""
        ...

    def backup(self, dest: Path) -> None:
        """Copy the definition's bytes to ``dest``."""
        ...

    def repoint(self, old: Path, new: Path) -> None:
        """Rewrite every path under ``old`` to ``new`` and make it current."""
        ...

    def restore(self, backup: Path) -> None:
        """Put the bytes saved by :meth:`backup` back and make them current."""
        ...

    def preflight(self) -> None:
        """Raise ``MoveError`` now if :meth:`repoint` would be refused later.

        Run with the engine stopped and nothing moved yet, so a refusal costs
        a restart rather than a rollback.
        """
        ...


# ── state ────────────────────────────────────────────────────────────


def default_state_dir() -> Path:
    """Beside the update state: outside every workspace, so it survives the move."""
    from ciao import package_version

    if package_version.running_from_app_bundle():
        # The app-mode engine has no install receipt to hang the record beside
        # (and no LaunchAgent at all): the app-owned engine state dir holds it.
        from ciao import app_engine

        return app_engine.state_dir() / "workspace-move"
    from ciao.engine_update import default_state_dir as update_state_dir

    return update_state_dir().parent / "workspace-move"


@dataclass
class MoveOperation:
    id: str
    phase: str
    source: str
    target: str
    started_at: str
    updated_at: str
    error: str = ""
    port: int = 0
    python: str = ""
    #: A macOS privacy denial, not a failure of the move itself: the folder is
    #: named in ``error`` and the job exits with ``ACCESS_DENIED_EXIT``.
    denied: bool = False
    startup_exit_code: int | None = None
    #: Performed by the app-mode engine (``workspace_move_app.before_boot``),
    #: never by a launchd job. Defaults off so 1.x records still parse.
    app: bool = False
    #: The pointer's or detached service's verified runtime before the move.
    #: Older queued records have no runtime and must establish it before moving.
    runtime_root: str = ""


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


def read_operation(state_dir: Path | None = None) -> MoveOperation | None:
    """The last recorded move, or None. A malformed file is no record."""
    path = (state_dir or default_state_dir()) / OPERATION_NAME
    try:
        parsed: Any = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return _parse_operation(parsed)


def read_operation_strict(state_dir: Path) -> MoveOperation | None:
    """The record at ``state_dir``, read as strictly as the workspace pointer.

    Used where the record drives a rename: the file must be this
    user's own ``0o600`` regular file, not a symlink, and bounded in size —
    anything else reads as "no record", never as an instruction.
    """
    from ciao import app_engine

    parsed = app_engine.read_private_json(
        state_dir / OPERATION_NAME, label="the workspace move record"
    )
    return _parse_operation(parsed)


def _parse_operation(parsed: Any) -> MoveOperation | None:
    if not isinstance(parsed, dict) or parsed.get("phase") not in PHASES:
        return None
    try:
        return MoveOperation(
            id=str(parsed["id"]),
            phase=str(parsed["phase"]),
            source=str(parsed["source"]),
            target=str(parsed["target"]),
            started_at=str(parsed.get("started_at", "")),
            updated_at=str(parsed.get("updated_at", "")),
            error=str(parsed.get("error", "")),
            port=int(parsed.get("port", 0) or 0),
            python=str(parsed.get("python", "")),
            denied=parsed.get("denied") is True,
            startup_exit_code=(
                int(parsed["startup_exit_code"])
                if parsed.get("startup_exit_code") is not None
                else None
            ),
            app=parsed.get("app") is True,
            runtime_root=str(parsed.get("runtime_root", "")),
        )
    except (KeyError, TypeError, ValueError):
        return None


def write_operation(op: MoveOperation, state_dir: Path | None = None) -> None:
    root = state_dir or default_state_dir()
    if op.app:
        # An app-mode record drives a rename, and `read_operation_strict`
        # refuses anything but this user's own `0o600`, ACL-free file: write
        # it with the same verified writer the workspace pointer uses, so a
        # record this process writes is always one it can read back.
        from ciao import app_engine

        app_engine.write_private_json(root / OPERATION_NAME, asdict(op))
        return
    root.mkdir(parents=True, exist_ok=True)
    _write_text_atomic(root / OPERATION_NAME, json.dumps(asdict(op), indent=2) + "\n", private=True)


def in_flight(op: MoveOperation | None) -> bool:
    return op is not None and op.phase not in TERMINAL_PHASES


def job_running(state_dir: Path | None = None) -> bool:
    """Whether a move job holds the move lock right now."""
    path = (state_dir or default_state_dir()) / LOCK_NAME
    try:
        handle = path.open("rb")
    except OSError:
        return False
    with handle:
        try:
            lock_exclusive(handle.fileno(), blocking=False)
        except OSError:
            return True
        unlock(handle.fileno())
        return False


def _age_seconds(stamp: str) -> float:
    try:
        return (datetime.now(UTC) - datetime.fromisoformat(stamp)).total_seconds()
    except (TypeError, ValueError):
        return float("inf")


def abandoned(op: MoveOperation | None, state_dir: Path | None = None) -> bool:
    """An in-flight record no job is working on: the job crashed, or the machine
    rebooted under it. A queued record gets a grace period, because the job takes
    the lock only once launchd has started it."""
    if not in_flight(op):
        return False
    assert op is not None
    if op.phase == "queued" and _age_seconds(op.updated_at) < _QUEUED_GRACE:
        return False
    return not job_running(state_dir)


def _running_as_root() -> bool:
    geteuid = getattr(os, "geteuid", None)
    return geteuid is not None and geteuid() == 0


def _keep_owner(path: Path, like: Path, *, follow: bool = True) -> None:
    """Give ``path`` the owner of ``like`` when running as root.

    On Linux the administrator runs the move as root while the files belong to
    the service account; a file root rewrote would otherwise become one the
    engine can no longer write.
    """
    if not _running_as_root():
        return
    try:
        st = like.stat()
        if follow:
            os.chown(path, st.st_uid, st.st_gid)
        else:
            os.lchown(path, st.st_uid, st.st_gid)
    except OSError:
        pass


def _keep_owner_tree(root: Path, like: Path) -> None:
    if not _running_as_root():
        return
    try:
        st = like.stat()
    except OSError:
        return
    os.chown(root, st.st_uid, st.st_gid)
    for dirpath, dirnames, filenames in os.walk(root):
        for name in [*dirnames, *filenames]:
            os.lchown(Path(dirpath) / name, st.st_uid, st.st_gid)


def _write_text_atomic(target: Path, text: str, *, private: bool = False) -> None:
    fd, tmp_name = mkstemp_private(dir=target.parent, prefix=f".{target.name}.", suffix=".tmp")
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        if private:
            make_private(tmp)
        else:
            try:
                os.chmod(tmp, target.stat().st_mode & 0o777)
            except OSError:
                pass
        _keep_owner(tmp, target if target.exists() else target.parent)
        os.replace(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)


# ── plan ─────────────────────────────────────────────────────────────


@dataclass
class MovePlan:
    source: str
    target: str
    refusals: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.refusals

    def as_dict(self) -> dict[str, Any]:
        return {**asdict(self), "ok": self.ok}


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
    except ValueError:
        return False
    return True


def _python_inside(python: str, source: Path) -> bool:
    try:
        return _is_within(Path(python).absolute(), source)
    except OSError:
        return False


def plan(
    source: Path,
    target_raw: str,
    *,
    registered: Path | None,
    python: str = sys.executable,
    platform: str | None = None,
    update_in_flight: bool = False,
    engine_running: bool = True,
    admin: bool | None = None,
    service_can_reach: Callable[[Path], bool] | None = None,
    state_dir: Path | None = None,
    host: HostOwnership | None = None,
    app_mode: bool = False,
) -> MovePlan:
    """Whether ``source`` can move to ``target_raw``, and what to know first.

    ``registered`` is the workspace the service definition serves: the move
    repoints that definition, so a definition for another folder, or none, is a
    refusal rather than something to guess around.

    ``host`` is this machine's *verified* server host, or ``None`` when there
    is none. The move job runs under that host, so a macOS folder grant the
    user gave the host covers the move too; without a host the job is a bare
    interpreter macOS never prompts for, and a protected folder stays refused.

    ``app_mode`` is the Ciaobot-for-Mac engine moving its own folder: it runs
    under the app, so there is no detached job and no host to verify, a
    protected folder warns instead of refusing (a denial is probed before the
    rename and undone, see ``ciao.workspace_move_app``), and the refusals
    name the app's setup rather than the service's.
    """
    platform = platform or sys.platform
    source = source.expanduser().resolve()
    raw = target_raw.strip()
    result = MovePlan(source=str(source), target=raw)
    if platform != "darwin" and not platform.startswith("linux"):
        result.refusals.append(f"Moving the workspace is not supported on {platform}.")
        return result
    if platform.startswith("linux") and not (_running_as_root() if admin is None else admin):
        # The service runs as an unprivileged account and its unit is root's:
        # stopping it and rewriting the unit is the administrator's job, as
        # updates are on Linux.
        result.refusals.append(
            "On Linux the administrator moves the workspace: run "
            f"`sudo {LINUX_CLI} workspace-move <new folder> --apply` on the server. "
            "It stops the systemd service and rewrites its unit."
        )
        return result
    if not raw:
        result.refusals.append("Choose a destination folder.")
        return result
    target = Path(raw).expanduser()
    if not target.is_absolute():
        result.refusals.append(f"The destination must be an absolute path: {raw}")
        return result
    parent = target.parent
    try:
        parent = parent.resolve(strict=True)
    except (OSError, RuntimeError):
        result.refusals.append(f"The folder {target.parent} does not exist.")
        return result
    target = parent / target.name
    result.target = str(target)

    if target == source:
        result.refusals.append("That is the folder the workspace is already in.")
    elif _is_within(target, source):
        result.refusals.append("The destination is inside the current workspace.")
    elif _is_within(source, target):
        result.refusals.append("The destination contains the current workspace.")
    if target.exists() or target.is_symlink():
        if not target.is_dir() or target.is_symlink():
            result.refusals.append(f"{target} already exists and is not a folder.")
        elif any(target.iterdir()):
            result.refusals.append(f"{target} already exists and is not empty.")
    try:
        if parent.stat().st_dev != source.stat().st_dev:
            result.refusals.append(
                "The destination is on a different disk. Ciaobot only moves the workspace "
                "within the same disk, where a move is a rename and cannot be left half-copied."
            )
    except OSError as exc:
        result.refusals.append(f"Could not read {parent}: {exc}")
    if service_can_reach is not None and parent.is_dir() and not service_can_reach(parent):
        # Root can move the folder anywhere, but the engine runs as the service
        # account: it would fail to start there, and the move would roll back
        # only after the full readiness wait.
        result.refusals.append(
            f"The Ciaobot service account cannot open {parent}. Choose a folder it can reach."
        )
    if platform == "darwin":
        from ciao.setup_status import tcc_protected_location

        # The move job runs under the branded host when one is verified, so the
        # grant the user gives the host covers the move too (#1658). Without
        # one the job is a bare interpreter macOS never prompts for: the
        # folder stays refused.
        #
        # The plan and the spawn each verify the host for themselves, so a
        # host that stops verifying between the two leaves the plan warning
        # and the job running as a bare interpreter. That fails closed: the
        # move cannot reach a protected folder without the host, and the
        # denial path below reports it.
        through_host = _host_can_run_move(host, python)
        for label, path in (("destination", target), ("workspace", source)):
            protected = tcc_protected_location(path)
            if not protected:
                continue
            if app_mode:
                # The engine itself moves the folder as Ciaobot.app's child, so
                # macOS attributes the access to Ciaobot for Mac. The move
                # probes the destination before anything is renamed and the
                # boot-side rollback undoes a denied move, so a refusal would
                # protect nothing the rollback does not already (the
                # maintainer's warn-but-undo answer for the app).
                result.warnings.append(
                    f"The {label} is inside ~/{protected}. macOS may ask Ciaobot "
                    f"for access to your {protected} folder; if access is "
                    "denied, the move is undone."
                )
            elif through_host:
                result.warnings.append(
                    f"The {label} is inside ~/{protected}. The move runs as the Ciaobot "
                    f"Server app. macOS may require access to your {protected} folder; "
                    "if access is denied, allow it in System Settings → Privacy & Security "
                    "→ Files and Folders (Ciaobot Server)."
                )
            else:
                result.refusals.append(
                    f"The {label} is inside ~/{protected}. The move runs as a background job "
                    "that macOS privacy protection keeps out of that folder, so Ciaobot cannot "
                    "move a workspace into or out of it."
                )
    if registered is None and platform.startswith("linux"):
        result.refusals.append(
            f"Could not verify the workspace from the loaded Ciaobot unit at {LINUX_UNIT_DIR / LINUX_UNIT}. "
            "Check the service configuration before moving (docs/LINUX.md)."
        )
    elif registered is None and app_mode:
        # The app-mode engine repoints the app-owned pointer, not a service
        # definition: nothing recorded means setup has not finished.
        result.refusals.append(
            "Ciaobot for Mac has no workspace recorded yet. Finish setup first."
        )
    elif registered is None:
        result.refusals.append(
            "No Ciaobot service is registered, so there is nothing to repoint. "
            "Run `ciao setup --workspace <folder> --load-launchd` instead."
        )
    elif registered.expanduser().resolve() != source:
        result.refusals.append(
            f"The Ciaobot service runs the workspace at {registered}, not {source}."
        )
    if _python_inside(python, source):
        result.refusals.append(
            f"The engine runs from a Python inside the workspace ({python}); "
            "it would be moved out from under itself."
        )
    if update_in_flight:
        result.refusals.append("An engine update is in progress. Try again when it has finished.")
    if not engine_running:
        # The detached job drains running chats through the engine before it
        # stops it, and the app-mode engine IS the mover, so a stopped engine
        # is a refusal rather than a mid-move failure.
        if app_mode:
            result.refusals.append("Ciaobot is not running. Open Ciaobot, then move it.")
        else:
            result.refusals.append(
                "Ciaobot is not running. Start it with `ciao service start`, then move it."
            )
    previous = read_operation(state_dir)
    if in_flight(previous):
        assert previous is not None
        if not abandoned(previous, state_dir):
            result.refusals.append("A workspace move is already in progress.")
        elif previous.phase not in _PRE_MOVE_PHASES:
            result.refusals.append(
                f"A previous move from {previous.source} to {previous.target} stopped during "
                f"'{previous.phase}' without finishing. Check both folders and the service, then "
                f"delete {(state_dir or default_state_dir()) / OPERATION_NAME} to move again."
            )

    if (source / ".venv").exists():
        result.warnings.append(
            "The Python environment in .venv names its old location and will stop "
            "working; recreate it after the move."
        )
    from ciao.setup_status import cloud_sync_warning

    cloud_warning = cloud_sync_warning(target, platform=platform)
    if cloud_warning:
        result.warnings.append(cloud_warning)
    worktrees = source / ".git" / "worktrees"
    if worktrees.is_dir() and any(worktrees.iterdir()):
        result.warnings.append(
            "This folder has git worktrees. Run `git worktree repair` in the new folder afterwards."
        )
    try:
        schedules: Any = json.loads((source / ".runtime" / "schedules.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        schedules = None
    if _mentions(schedules, str(source)):
        result.warnings.append(
            "Some automation prompts mention the old folder by path. Edit them after the move."
        )
    try:
        projects_state: Any = json.loads(
            (source / ".runtime" / "web_projects.json").read_text(encoding="utf-8")
        )
    except (OSError, ValueError):
        projects_state = None
    # OpenCode session ids live in the workspace's opencode state, which this
    # move does not rewrite. A missing or unreadable file is not a warning,
    # same as schedules.
    if _has_opencode_chat(projects_state):
        result.warnings.append(
            "OpenCode chats continue from their transcript after this move, not their previous session."
        )
    return result


def _has_opencode_chat(data: Any) -> bool:
    if not isinstance(data, dict):
        return False
    chats = data.get("chats")
    if not isinstance(chats, dict):
        return False
    return any(
        isinstance(chat, dict) and chat.get("provider") == "opencode" for chat in chats.values()
    )


def _mentions(data: Any, needle: str) -> bool:
    if isinstance(data, str):
        return needle in data
    if isinstance(data, list):
        return any(_mentions(item, needle) for item in data)
    if isinstance(data, dict):
        return any(_mentions(value, needle) for value in data.values())
    return False


# ── path rewriting ───────────────────────────────────────────────────


def _separators() -> tuple[str, ...]:
    return ("/", "\\") if os.sep == "\\" else ("/",)


def rewrite_prefix(value: str, old: str, new: str) -> str:
    """``value`` with a leading ``old`` path replaced by ``new``; else unchanged.

    Only a whole path component matches: ``/a/ciao`` rewrites ``/a/ciao/x`` but
    not ``/a/ciaobot``.
    """
    if value == old:
        return new
    for sep in _separators():
        if value.startswith(old + sep):
            return new + value[len(old):]
    return value


def _rewrite_tree(data: Any, old: str, new: str) -> Any:
    if isinstance(data, str):
        return rewrite_prefix(data, old, new)
    if isinstance(data, list):
        return [_rewrite_tree(item, old, new) for item in data]
    if isinstance(data, dict):
        return {key: _rewrite_tree(value, old, new) for key, value in data.items()}
    return data


def rewrite_json_file(path: Path, old: str, new: str) -> bool:
    """Rewrite path values under ``old`` in one JSON file. True when it changed."""
    try:
        raw = path.read_text(encoding="utf-8")
        data = json.loads(raw)
    except (OSError, ValueError):
        return False
    rewritten = _rewrite_tree(data, old, new)
    if rewritten == data:
        return False
    indent = 2 if raw.lstrip().startswith(("{\n", "[\n")) else None
    _write_text_atomic(path, json.dumps(rewritten, indent=indent, ensure_ascii=False) + "\n")
    return True


def rewrite_env_file(path: Path, old: str, new: str) -> bool:
    """Rewrite absolute paths under ``old`` in ``.env`` values. True when it changed."""
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError:
        return False
    boundary = "".join(re.escape(sep) for sep in _separators())
    pattern = re.compile(re.escape(old) + rf"(?=[{boundary}\"']|\s|$)", re.MULTILINE)
    lines = raw.splitlines(keepends=True)
    out = []
    for line in lines:
        key, sep, value = line.partition("=")
        if sep and not key.lstrip().startswith("#"):
            value = pattern.sub(lambda _match: new, value)
        out.append(key + sep + value)
    rewritten = "".join(out)
    if rewritten == raw:
        return False
    _write_text_atomic(path, rewritten, private=True)
    return True


def relink_symlinks(root: Path, old: str, new: str) -> int:
    """Repoint symlinks under ``root`` that name ``old``."""
    from ciao.os_support import links

    count = 0
    for dirpath, dirnames, filenames in os.walk(root):
        base = Path(dirpath)
        for name in [*dirnames, *filenames]:
            link = base / name
            if not links.is_link(link):
                continue
            try:
                current = links.link_target(link)
            except OSError:
                continue
            if not Path(current).is_absolute():
                continue
            updated = rewrite_prefix(str(Path(current)), old, new)
            if updated == str(Path(current)):
                continue
            links.remove_link(link)
            if Path(updated).is_dir():
                links.link_dir(updated, link)
            else:
                links.link_file(updated, link)
            _keep_owner(link, base, follow=False)
            count += 1
        # Never descend into a link, and never into the pruned trees.
        dirnames[:] = [
            d for d in dirnames
            if d not in _SYMLINK_WALK_PRUNE and not links.is_link(base / d)
        ]
    return count


def _rewrite_workspace_registry(runtime: Path, old: str, new: str, *, user: str | None = None) -> None:
    """Reconcile and rewrite the registry at the runtime's current location."""
    if not os.path.lexists(runtime / "workspaces.json"):
        return
    if user is not None and _running_as_root():
        import pwd

        account = pwd.getpwuid(int(user)) if user.isdecimal() else pwd.getpwnam(user)
        if account.pw_uid != os.geteuid():
            # The root Linux move job must take the claim and write receipts
            # and registry bytes as the service user, never as root.
            result = subprocess.run(
                [sys.executable, "-I", "-B", "-c",
                 "import sys; from pathlib import Path; "
                 "from ciao.workspace_move import _rewrite_workspace_registry; "
                 "_rewrite_workspace_registry(Path(sys.argv[1]), sys.argv[2], sys.argv[3])",
                 str(runtime), old, new],
                cwd="/", user=account.pw_uid, group=account.pw_gid,
                extra_groups=os.getgrouplist(account.pw_name, account.pw_gid),
                capture_output=True, encoding="utf-8", check=False,
            )
            if result.returncode:
                raise MoveError(f"could not rewrite the workspace registry: {_completed_detail(result)}")
            return

    from ciao.workspaces import QUEUE_RETIREMENT_WITNESS, acquire_registry_at

    with acquire_registry_at(runtime) as owner:
        raw = owner.current
        if raw is None:
            return
        try:
            text = raw.decode("utf-8")
            data = json.loads(text)
        except ValueError:
            return  # Preserve unreadable registry bytes, as for other move files.
        rewritten = _rewrite_tree(data, old, new)
        if rewritten == data:
            return
        # Only the exact old bytes may carry this witness. The claim's
        # replacement guard confirms its receipt before dropping it.
        if isinstance(rewritten, list):
            for row in rewritten:
                if isinstance(row, dict):
                    row.pop(QUEUE_RETIREMENT_WITNESS, None)
        indent = 2 if text.lstrip().startswith(("{\n", "[\n")) else None
        payload = json.dumps(rewritten, indent=indent, ensure_ascii=False) + "\n"
        owner.replace(payload.encode("utf-8"), expected=raw)


def rewrite_workspace_state(
    root: Path, old: str, new: str, *,
    registry_runtime: Path | None = None, registry_user: str | None = None,
) -> None:
    """Rewrite the moved workspace's path records and its authoritative registry."""
    runtime = root / ".runtime"
    _rewrite_workspace_registry(registry_runtime or runtime, old, new, user=registry_user)
    rewrite_env_file(root / ".env", old, new)
    for name in _RUNTIME_JSON:
        rewrite_json_file(runtime / name, old, new)
    migration = runtime / "migration"
    if migration.is_dir():
        for path in sorted(migration.glob("*.json")):
            rewrite_json_file(path, old, new)
    relink_symlinks(root, old, new)


def _agent_roots(root: Path) -> list[Path]:
    """The workspace and its immediate subfolders: every folder a chat runs in."""
    roots = [root]
    try:
        roots.extend(sorted(child for child in root.iterdir() if child.is_dir()))
    except OSError:
        pass
    return roots


def copy_claude_sessions(old: Path, new: Path, *, home: Path | None = None) -> list[str]:
    """Copy Claude Code's per-folder session stores to the new folders' names.

    Claude Code keeps a folder's sessions under ``~/.claude/projects/<slug>``;
    without a copy every chat in the moved workspace would silently start
    fresh. Copied, never moved: the originals are what a rollback, or a
    Claude Code session still open on the old path, would read.
    """
    from ciao.agent_paths import claude_project_slug

    projects = (home or Path.home()) / ".claude" / "projects"
    copied: list[str] = []
    for new_root in _agent_roots(new):
        old_root = old / new_root.relative_to(new)
        source = projects / claude_project_slug(old_root)
        dest = projects / claude_project_slug(new_root)
        if source == dest or not source.is_dir():
            continue
        shutil.copytree(source, dest, symlinks=True, dirs_exist_ok=True)
        _keep_owner_tree(dest, source)
        copied.append(dest.name)
    return copied


def rekey_claude_json(old: str, new: str, *, home: Path | None = None) -> int:
    """Copy ``~/.claude.json`` per-folder entries (trust, MCP approvals) to the new paths."""
    path = (home or Path.home()) / ".claude.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return 0
    projects = data.get("projects") if isinstance(data, dict) else None
    if not isinstance(projects, dict):
        return 0
    added = 0
    for key, value in list(projects.items()):
        updated = rewrite_prefix(key, old, new)
        if updated != key and updated not in projects:
            projects[updated] = value
            added += 1
    if added:
        _write_text_atomic(path, json.dumps(data, indent=2, ensure_ascii=False) + "\n")
    return added


# ── service definitions ──────────────────────────────────────────────


class MacServiceDefinition:
    """``~/Library/LaunchAgents/com.ciao.server.plist``."""

    def __init__(self, path: Path | None = None) -> None:
        from ciao import macos_service

        self.path = path or macos_service.default_launch_agents_dir() / f"{macos_service.SERVER_LABEL}.plist"

    def _load(self) -> dict[str, Any]:
        import plistlib

        with self.path.open("rb") as handle:
            loaded: Any = plistlib.load(handle)
        if not isinstance(loaded, dict):
            raise MoveError(f"{self.path} is not a launchd job definition")
        return loaded

    def workspace(self) -> Path | None:
        try:
            plist = self._load()
        except (OSError, ValueError, MoveError):
            return None
        env = plist.get("EnvironmentVariables")
        value = env.get("CIAO_WORKSPACE") if isinstance(env, dict) else None
        value = value or plist.get("WorkingDirectory")
        return Path(str(value)) if value else None

    def backup(self, dest: Path) -> None:
        shutil.copy2(self.path, dest)

    def runtime_override(self) -> str | None:
        env = self._load().get("EnvironmentVariables")
        value = env.get("CIAO_RUNTIME_ROOT") if isinstance(env, dict) else None
        return value if isinstance(value, str) else None

    def repoint(self, old: Path, new: Path) -> None:
        from ciao.update_host import _write_plist

        rewritten: Any = _rewrite_tree(self._load(), str(old), str(new))
        _write_plist(rewritten, self.path)

    def restore(self, backup: Path) -> None:
        shutil.copy2(backup, self.path)

    def preflight(self) -> None:
        if not os.access(self.path, os.W_OK) or not os.access(self.path.parent, os.W_OK):
            raise MoveError(f"cannot rewrite {self.path}")


@dataclass(frozen=True)
class _LinuxMoveBinding:
    workspace: Path
    runtime: Path
    user: str
    uid: int
    home: Path
    pid: int


class LinuxServiceDefinition:
    """The root-installed systemd unit (docs/LINUX.md), reloaded after every change."""

    def __init__(
        self, path: Path | None = None, *,
        systemctl: Callable[..., Any] | None = None, busctl: Callable[..., Any] | None = None,
    ) -> None:
        self.path = path or LINUX_UNIT_DIR / LINUX_UNIT
        self._systemctl = systemctl or _systemctl
        self._busctl = busctl or _busctl

    def _setting(self, key: str) -> str | None:
        """The last ``key=`` value in the unit (systemd: a later line wins)."""
        try:
            lines = self.path.read_text(encoding="utf-8").splitlines()
        except OSError:
            return None
        found: str | None = None
        for line in lines:
            name, sep, value = line.strip().partition("=")
            if sep and name == key:
                found = value
        return found

    def _environment(self, name: str) -> str | None:
        try:
            lines = self.path.read_text(encoding="utf-8").splitlines()
        except OSError:
            return None
        found: str | None = None
        for line in lines:
            key, sep, value = line.strip().partition("=")
            if not sep or key != "Environment":
                continue
            value = value.strip()
            if value.startswith('"') and value.endswith('"'):
                value = value[1:-1].replace('\\"', '"').replace("\\\\", "\\")
            var, eq, rest = value.partition("=")
            if eq and var == name:
                found = rest.replace("%%", "%")
        return found

    def workspace(self) -> Path | None:
        # `_environment` has already undoubled `%`; WorkingDirectory= has not.
        value = self._environment("CIAO_WORKSPACE")
        if not value:
            directory = self._setting("WorkingDirectory")
            value = directory.replace("%%", "%") if directory else None
        return Path(value) if value else None

    def home(self) -> Path | None:
        """The service account's home: ``HOME=`` in the unit, else ``User=``'s.

        systemd sets HOME from User= when the unit does not, so a hand-written
        unit without it still has one, and it is never root's.
        """
        value = self._environment("HOME")
        if value:
            return Path(value)
        import pwd

        user = self.user()
        if not user:
            return None
        try:
            return Path(pwd.getpwnam(user).pw_dir)
        except KeyError:
            return None

    def user(self) -> str | None:
        return self._setting("User")

    def _unit_properties(self, *names: str) -> dict[str, str]:
        result = self._systemctl("show", "--all", f"--property={','.join(names)}", LINUX_UNIT)
        pairs = [line.split("=", 1) for line in result.stdout.splitlines()]
        properties = dict(pairs)
        if result.returncode or len(pairs) != len(names) or set(properties) != set(names):
            raise ValueError("incomplete systemd service properties")
        return properties

    def is_stopped(self) -> bool:
        """Confirm the unit has no main or control process left."""
        try:
            state = self._unit_properties("LoadState", "ActiveState", "MainPID", "ControlPID")
        except (OSError, ValueError, subprocess.SubprocessError):
            return False
        return (
            state["LoadState"] == "loaded" and state["ActiveState"] in ("inactive", "failed")
            and state["MainPID"] == "0" and state["ControlPID"] == "0"
        )

    def main_pid(self) -> int:
        """Read the current PID from systemd, independent of the HTTP listener."""
        try:
            result = self._systemctl("show", "--property=MainPID", "--value", LINUX_UNIT)
            pid = int(result.stdout)
            if result.returncode or pid <= 0:
                raise ValueError
            return pid
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            raise MoveError("Cannot prove the running Linux service PID.") from exc

    def move_binding(self) -> _LinuxMoveBinding:
        """Read systemd's loaded binding, refusing settings we cannot repoint."""
        import pwd

        from ciao.config import resolve_engine_runtime_root
        from ciao.linux_service import TRUSTED_UNIT_UID

        auxiliary = ("PassEnvironment", "UnsetEnvironment", "PAMName", "RootImage")
        names = ("LoadState", "FragmentPath", "NeedDaemonReload", "WorkingDirectory",
                 "User", "MainPID", "DynamicUser", "RootDirectory", *auxiliary)
        try:
            unit = self.path.lstat()
            if not stat.S_ISREG(unit.st_mode) or unit.st_uid != TRUSTED_UNIT_UID or unit.st_mode & 0o022:
                raise ValueError("the service fragment is not trusted")
            properties = self._unit_properties(*names)
            if (
                properties["LoadState"] != "loaded"
                or properties["NeedDaemonReload"] != "no"
                or Path(properties["FragmentPath"]) != self.path
                or properties["DynamicUser"] != "no"
            ):
                raise ValueError("the loaded service does not match the installed unit")
            if any(properties[key] for key in auxiliary) or properties["RootDirectory"] not in ("", "/"):
                raise ValueError("the service uses environment or filesystem overrides that cannot be moved safely")

            result = self._systemctl("show-environment")
            if result.returncode or re.search(r"^(CIAO_RUNTIME_ROOT|CIAO_WORKSPACE)=", result.stdout, re.MULTILINE):
                raise ValueError("the systemd manager environment does not prove the workspace binding")
            # The stock unit name is alphanumeric apart from the escaped dot.
            service_property = (
                "get-property", "org.freedesktop.systemd1",
                f"/org/freedesktop/systemd1/unit/{LINUX_UNIT.replace('.', '_2e')}",
                "org.freedesktop.systemd1.Service",
            )
            # systemctl show --all omits an empty EnvironmentFiles array on
            # systemd 255. Prove it is empty using the loaded D-Bus property.
            result = self._busctl(*service_property, "EnvironmentFiles")
            if result.returncode or json.loads(result.stdout) != {"type": "a(sb)", "data": []}:
                raise ValueError("cannot prove that the Linux service has no EnvironmentFiles")
            result = self._busctl(*service_property, "Environment")
            env = json.loads(result.stdout)
            if (
                result.returncode or not isinstance(env, dict) or env.get("type") != "as"
                or not isinstance(env.get("data"), list)
                or any(not isinstance(item, str) or "=" not in item for item in env["data"])
            ):
                raise ValueError("invalid systemd service environment")
            values = dict(item.split("=", 1) for item in env["data"])
            workspace = Path(values.get("CIAO_WORKSPACE", "").strip() or properties["WorkingDirectory"])
            if not workspace.is_absolute():
                raise ValueError("the service workspace is not absolute")
            user = properties["User"] or "root"
            account = pwd.getpwuid(int(user)) if user.isdecimal() else pwd.getpwnam(user)
            home = Path(values.get("HOME") or account.pw_dir)
            runtime = resolve_engine_runtime_root(workspace, values.get("CIAO_RUNTIME_ROOT", ""), home=home)
            return _LinuxMoveBinding(workspace.resolve(), runtime, user, account.pw_uid, home,
                                     int(properties["MainPID"]))
        except (OSError, ValueError, LookupError, subprocess.SubprocessError) as exc:
            raise MoveError(f"Cannot prove the Linux service runtime: {exc}") from exc

    def drop_ins_naming(self, folder: Path) -> list[Path]:
        """Drop-ins (``<unit>.d/*.conf``) that name ``folder``: the move rewrites only the unit."""
        directory = self.path.parent / f"{self.path.name}.d"
        found: list[Path] = []
        for conf in sorted(directory.glob("*.conf")) if directory.is_dir() else []:
            try:
                if str(folder) in conf.read_text(encoding="utf-8"):
                    found.append(conf)
            except OSError:
                continue
        return found

    def backup(self, dest: Path) -> None:
        shutil.copy2(self.path, dest)

    def repoint(self, old: Path, new: Path) -> None:
        text = self.path.read_text(encoding="utf-8")
        rewritten = text
        # The unit holds the path as written and with `%` doubled (specifiers).
        # One pass when there is no `%`: a second would rewrite the new path
        # again whenever it ends with the old one (/srv/a -> /home/srv/a).
        forms = {str(old): str(new), str(old).replace("%", "%%"): str(new).replace("%", "%%")}
        for before, after in forms.items():
            # A whole path only: it starts a value (after `=`, a quote or space).
            pattern = re.compile(r'(?<=[="\s])' + re.escape(before) + r'(?=[/"\s]|$)', re.MULTILINE)
            rewritten = pattern.sub(after.replace("\\", r"\\"), rewritten)
        if rewritten == text:
            raise MoveError(f"could not repoint the workspace in {self.path}")
        _write_text_atomic(self.path, rewritten)
        self._reload()

    def restore(self, backup: Path) -> None:
        shutil.copy2(backup, self.path)
        self._reload()

    def preflight(self) -> None:
        # The repoint writes a temp file beside the unit and renames it over.
        if not os.access(self.path, os.W_OK) or not os.access(self.path.parent, os.W_OK):
            raise MoveError(f"cannot rewrite {self.path}; run the move as root")

    def _reload(self) -> None:
        completed = self._systemctl("daemon-reload")
        if completed.returncode != 0:
            raise MoveError(_completed_detail(completed) or "systemctl daemon-reload failed")


def _systemctl(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["systemctl", *args], capture_output=True, text=True, encoding="utf-8",
        errors="replace", check=False, timeout=180,
    )


def _busctl(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["busctl", "--system", "--json=short", *args], capture_output=True, text=True,
        encoding="utf-8", errors="strict", check=False, timeout=30,
    )


def _completed_detail(completed: Any) -> str:
    return str(getattr(completed, "stderr", "") or getattr(completed, "stdout", "") or "").strip()


def _dotenv_port(workspace: Path) -> int:
    """The port recorded in ``workspace``'s ``.env``, else the default one.

    Read through the one helper both service definitions and the app-mode
    pointer answer agree on: the port the engine serves is the workspace's own.
    """
    from ciao.macos_service import read_dotenv

    raw = read_dotenv(workspace / ".env").get("PWA_PORT", "").strip()
    try:
        return int(raw)
    except ValueError:
        return 8443


class LinuxEngineHost:
    """``systemctl`` for the engine's unit; the port from the workspace ``.env``."""

    def __init__(self, workspace: Path, *, systemctl: Callable[..., Any] | None = None) -> None:
        self._workspace = workspace
        self._systemctl = systemctl or _systemctl

    def engine_port(self) -> int:
        return _dotenv_port(self._workspace)

    def start_engine(self) -> Any:
        completed = self._systemctl("start", LINUX_UNIT)
        ok = completed.returncode == 0
        return SimpleNamespace(ok=ok, message="" if ok else _completed_detail(completed))

    def stop_engine(self, wait: Callable[[], bool] | None = None) -> bool:
        # The move independently verifies shutdown after this stop request.
        self._systemctl("stop", LINUX_UNIT)
        return wait() if wait is not None else True


def current_service_definition() -> ServiceDefinition:
    if sys.platform.startswith("linux"):
        return LinuxServiceDefinition()
    return MacServiceDefinition()


def current_engine_host(workspace: Path) -> EngineHost:
    if sys.platform.startswith("linux"):
        return LinuxEngineHost(workspace)
    from ciao.update_host import current_update_host

    return current_update_host()


# ── start: record the operation and hand it to the detached job ──────


def start(
    move_plan: MovePlan,
    *,
    port: int,
    runtime_root: Path | None = None,
    python: str = sys.executable,
    state_dir: Path | None = None,
    spawn: Callable[[MoveOperation, Path], None] | None = None,
) -> MoveOperation:
    """Record the move and start the job that performs it. Raises ``MoveError``."""
    from ciao import package_version

    if package_version.running_from_app_bundle():
        # Defence in depth: in app mode there is no launchd job and no service
        # definition to repoint — the engine performs the move itself in the
        # gap of its exec restart (ciao.workspace_move_app, whose move route
        # records through `record`, never through this).
        raise MoveError(
            "In Ciaobot for Mac the engine moves the workspace itself; "
            "use workspace_move_app."
        )
    if not move_plan.ok:
        raise MoveError(" ".join(move_plan.refusals))
    root = state_dir or default_state_dir()
    root.mkdir(parents=True, exist_ok=True)
    stamp = _now()
    op = MoveOperation(
        id=f"{datetime.now(UTC).strftime('%Y%m%dT%H%M%SZ')}-{uuid.uuid4().hex[:6]}",
        phase="queued",
        source=move_plan.source,
        target=move_plan.target,
        started_at=stamp,
        updated_at=stamp,
        port=port,
        python=python,
        runtime_root=str(runtime_root.resolve()) if runtime_root is not None else "",
    )
    write_operation(op, root)
    try:
        (spawn or spawn_job)(op, root)
    except Exception as exc:  # noqa: BLE001 — recorded, then re-raised as ours
        op.phase = "failed"
        op.error = f"could not start the move job: {exc}"
        op.updated_at = _now()
        write_operation(op, root)
        raise MoveError(op.error) from exc
    return op


def _verified_host_if_installed() -> HostOwnership | None:
    """This machine's verified server host, or ``None`` when there is none.

    The one proof the move job's program is rendered from: a snapshot from
    :func:`ciao.server_host.verify_owned_host` (via
    :func:`ciao.cli._verified_host_if_installed`), never a raw path. A missing
    record, a foreign or tampered bundle and every non-macOS platform read as
    "no host", and the move job then stays a bare interpreter.
    """
    from ciao.cli import _verified_host_if_installed as verified

    return verified()


def _host_can_run_move(host: HostOwnership | None, python: str) -> bool:
    """Whether ``host`` is a host the move can run under.

    Only a host that speaks the protocol with the ``run-move`` operation can
    run the move: an older host has no such operation, and the move job would
    be told to run something the host refuses. The interpreter must also be
    one the host would accept, so this answer and the rendered command can
    never disagree.

    The host's own parser checks that the interpreter *exists* and is
    executable, not only that its name looks like a python. This checks the
    same thing, so the plan never lifts the refusal for a move the host
    would refuse to launch.
    """
    if host is None or host.host_protocol < MOVE_HOST_PROTOCOL:
        return False
    try:
        interpreter = host_interpreter(PurePosixPath(python))
    except ServerHostError:
        return False
    try:
        candidate = Path(interpreter)
        if not candidate.is_file() or not os.access(candidate, os.X_OK):
            return False
    except OSError:
        return False
    return True


def _job_argv(op: MoveOperation, state_dir: Path, host: HostOwnership | None = None) -> list[str]:
    """The move job's argv: the host's ``run-move``, or the bare interpreter.

    The move must run as a descendant of the branded ``Ciaobot Server`` host,
    so a macOS folder grant the user gave the host covers the move too. The
    hosted argv is rendered from a *verified* snapshot, never from a raw path:
    :func:`ciao.server_host.host_move_argv` is syntax only, and the caller
    must prove ownership first.
    """
    if _host_can_run_move(host, op.python):
        assert host is not None
        try:
            return list(
                host_move_argv(
                    PurePosixPath(host.bundle_path),
                    PurePosixPath(op.python),
                    op.id,
                    PurePosixPath(str(state_dir)),
                )
            )
        except ServerHostError as exc:
            # The host is ours and the interpreter is one it accepts, so this
            # can only be the operation id or the state directory. Both are
            # minted here; a refusal means the move cannot be described to the
            # host, and it must not be started as a bare interpreter instead.
            raise MoveError(
                f"the Ciaobot Server host cannot run the workspace move: {exc}"
            ) from exc
    return [
        op.python,
        *isolated_probe_flags(),
        "-m",
        "ciao.workspace_move",
        "run",
        "--operation",
        op.id,
        "--state-dir",
        str(state_dir),
    ]


def spawn_job(op: MoveOperation, state_dir: Path) -> None:
    """Start the move as a sibling of the engine's service, never as its child.

    On Linux the administrator's own root shell is already outside the
    service's control group, so the move runs right here, in the foreground.
    Ctrl-C and a dropped SSH session are ignored while it runs: either would
    otherwise kill it past every rollback, leaving the engine drained or
    stopped and the folder half-moved.
    """
    if sys.platform.startswith("linux"):
        import signal

        previous = {sig: signal.signal(sig, signal.SIG_IGN) for sig in (signal.SIGINT, signal.SIGHUP)}
        try:
            execute(op.id, state_dir)
        finally:
            for sig, handler in previous.items():
                signal.signal(sig, handler)
    else:
        _spawn_mac_job(op, state_dir)


def _engine_bundle_ids() -> list[str]:
    """The engine plist's ``AssociatedBundleIdentifiers``, for the move job to share.

    macOS announces every new background job by the program it runs, which
    for the move job is the engine's Python. Naming the bundle the engine's own
    job names makes it read as Ciaobot (the branded server host) instead.
    """
    try:
        plist = MacServiceDefinition()._load()
    except (OSError, ValueError, MoveError):
        return []
    bundles = plist.get("AssociatedBundleIdentifiers")
    if not isinstance(bundles, list):
        return []
    return [str(bundle) for bundle in bundles if isinstance(bundle, str) and bundle]


def _spawn_mac_job(op: MoveOperation, state_dir: Path) -> None:
    from ciao import macos_service
    from ciao.update_host import _write_plist

    log = str(state_dir / JOB_LOG_NAME)
    job: dict[str, Any] = {
        "Label": JOB_LABEL,
        # The move runs under the branded host when one is verified, so a macOS
        # folder grant the user gave the host covers the move too (#1658).
        "ProgramArguments": _job_argv(op, state_dir, _verified_host_if_installed()),
        "WorkingDirectory": str(state_dir),
        "RunAtLoad": True,
        "KeepAlive": False,
        "AbandonProcessGroup": True,
        "StandardOutPath": log,
        "StandardErrorPath": log,
    }
    bundles = _engine_bundle_ids()
    if bundles:
        job["AssociatedBundleIdentifiers"] = bundles
    plist_path = _write_plist(job, state_dir / JOB_PLIST_NAME)
    domain = f"gui/{macos_service._getuid()}"
    macos_service._launchctl(["bootout", f"{domain}/{JOB_LABEL}"])
    bootstrap = macos_service._launchctl(["bootstrap", domain, str(plist_path)])
    if bootstrap.returncode != 0:
        detail = (bootstrap.stderr or bootstrap.stdout or "").strip()
        raise MoveError(detail or "launchctl bootstrap failed")


# ── the detached job ─────────────────────────────────────────────────


def _get_json(url: str) -> dict[str, Any] | None:
    try:
        with _LOCAL_OPENER.open(url, timeout=_HTTP_TIMEOUT) as response:
            parsed: Any = json.loads(response.read().decode("utf-8"))
    except Exception:  # noqa: BLE001 — unreachable is an answer here
        return None
    return parsed if isinstance(parsed, dict) else None


def _post_json(url: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
    data = b"" if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(url, method="POST", data=data)
    with _LOCAL_OPENER.open(request, timeout=_DRAIN_REQUEST_TIMEOUT) as response:
        parsed: Any = json.loads(response.read().decode("utf-8"))
    return parsed if isinstance(parsed, dict) else {}


def _schedule_work_idle(body: dict[str, Any]) -> bool:
    """True when the drain answer reports no scheduled work.

    An engine that does not report ``schedule_work_count`` predates it and
    cannot say whether scheduled work is running, so that is a refusal, never
    "idle": update that engine from Settings first.
    """
    count = body.get("schedule_work_count")
    if isinstance(count, bool) or not isinstance(count, int) or count < 0:
        raise MoveError(
            "the running engine does not report scheduled work, so it cannot be "
            "drained safely from here; update it from Settings, then move again"
        )
    return count == 0


def _no_answer(step: str) -> str:
    return (
        f"the running engine did not answer the {step} within "
        f"{int(_DRAIN_REQUEST_TIMEOUT)}s (it may be busy); nothing was moved"
    )


def _http_error_detail(exc: urllib.error.HTTPError) -> str:
    """``": <error>"`` from a JSON error body, or ``""`` when there is none."""
    try:
        parsed: Any = json.loads(exc.read().decode("utf-8"))
    except (OSError, ValueError):
        return ""
    error = parsed.get("error") if isinstance(parsed, dict) else None
    return f": {error}" if isinstance(error, str) else ""


def _drain_request(post: PostJson, url: str, step: str, owner: str) -> dict[str, Any]:
    """POST one drain-handshake request, failing with a reason that names ``step``.

    ``owner`` is this move's operation id; the engine refuses a drain request
    that names none.
    """
    try:
        return post(url, {"owner": owner})
    except urllib.error.HTTPError as exc:
        raise MoveError(
            f"the running engine refused the {step} (HTTP {exc.code}{_http_error_detail(exc)})"
        ) from exc
    except TimeoutError as exc:
        raise MoveError(_no_answer(step)) from exc
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, TimeoutError):
            raise MoveError(_no_answer(step)) from exc
        raise MoveError(f"could not reach the running engine for the {step}: {exc.reason}") from exc
    except (OSError, http.client.HTTPException, ValueError) as exc:
        raise MoveError(f"the running engine gave no usable answer to the {step}: {exc}") from exc


def _server_lock_held(workspace: Path) -> bool:
    """Check the default runtime; app-mode also checks its pointer runtime."""
    from ciao.config import resolve_engine_runtime_root

    return _runtime_lock_held(resolve_engine_runtime_root(workspace))


def _runtime_lock_held(runtime: Path) -> bool:
    """Whether a process holds the ``server.lock`` under runtime root ``runtime``."""
    try:
        handle = (runtime / "server.lock").open("rb")
    except OSError:
        return False
    with handle:
        try:
            lock_exclusive(handle.fileno(), blocking=False)
        except OSError:
            return True
        unlock(handle.fileno())
        return False


def _linux_runtime_lock_free(runtime: Path, uid: int) -> bool:
    """Prove the intended private lock is free; unreadable or missing is inconclusive."""
    lock = runtime / "server.lock"
    try:
        fd = os.open(lock, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            identity = os.fstat(fd)
            if not stat.S_ISREG(identity.st_mode) or stat.S_IMODE(identity.st_mode) != 0o600 or identity.st_uid != uid:
                return False
            lock_exclusive(fd, blocking=False)
            return os.path.samestat(lock.lstat(), identity)
        finally:
            os.close(fd)
    except OSError:
        return False


_LINUX_FLOCK = re.compile(
    r"lock:\s+[0-9]+:\s+FLOCK\s+ADVISORY\s+WRITE\s+([0-9]+)\s+"
    r"([0-9a-fA-F]+):([0-9a-fA-F]+):([0-9]+)\s+0\s+EOF"
)


def _linux_process_has_lock(pid: int, identity: os.stat_result) -> bool:
    process = _LINUX_PROC / str(pid)
    expected = (pid, os.major(identity.st_dev), os.minor(identity.st_dev), identity.st_ino)
    for descriptor in (process / "fd").iterdir():
        try:
            if not os.path.samestat(descriptor.stat(), identity):
                continue
            info = (process / "fdinfo" / descriptor.name).read_text(encoding="ascii")
            for line in info.splitlines():
                record = _LINUX_FLOCK.fullmatch(line)
                if record is not None and (
                    int(record[1]), int(record[2], 16), int(record[3], 16), int(record[4]),
                ) == expected and os.path.samestat(descriptor.stat(), identity):
                    return True
        except FileNotFoundError:
            continue  # The service may close another descriptor while we inspect it.
    return False


def _verify_linux_running_runtime(binding: _LinuxMoveBinding) -> str:
    """Prove the systemd MainPID holds the runtime flock and return its startup ID."""
    from ciao.os_support.definition import DefinitionReadError, read_bounded_file

    lock = binding.runtime / "server.lock"
    try:
        identity = lock.lstat()
        if binding.pid <= 0 or identity.st_uid != binding.uid:
            raise ValueError
        owner = json.loads(read_bounded_file(
            lock, max_bytes=8192, label="server lock", require_private=True,
        ).data)
        if (
            not isinstance(owner, dict) or owner.get("pid") != binding.pid
            or owner.get("workspace") != str(binding.workspace)
            or owner.get("runtime") != str(binding.runtime)
            or not _linux_process_has_lock(binding.pid, identity)
            or not os.path.samestat(lock.lstat(), identity)
        ):
            raise ValueError
        startup_id = owner.get("startup_id")
        if not isinstance(startup_id, str) or not startup_id:
            raise ValueError
        return startup_id
    except (OSError, ValueError, DefinitionReadError) as exc:
        raise MoveError("Cannot prove the Linux service runtime from the running engine's lock.") from exc


def _lock(state_dir: Path) -> IO[str]:
    handle = open(state_dir / LOCK_NAME, "a+", encoding="utf-8", newline="")
    try:
        lock_exclusive(handle.fileno(), blocking=False)
    except OSError as exc:
        handle.close()
        raise MoveError("another workspace move is running") from exc
    return handle


def _is_privacy_denial(exc: BaseException, platform: str | None = None) -> bool:
    """Whether ``exc`` is macOS refusing a folder, not a plain mode-bit denial.

    The same rule the engine's own probe applies
    (:func:`ciao.workspace_access.check_workspace_access`): a privacy denial
    is ``EPERM`` on macOS, while ``EACCES`` is an ordinary permission error
    that has nothing to do with a privacy grant.

    ``EPERM`` is not exclusively a TCC refusal on macOS - a sticky-bit or
    immutable-flag rename can raise it too. The convention is deliberately the
    engine's own: a refusal is reported as a denial with the folder named
    and the place to allow it, which is the actionable answer in the case
    that actually happens here (the move touching a protected home folder),
    and a rare non-TCC ``EPERM`` still ends in the same rollback.
    """
    return (
        (platform or sys.platform) == "darwin"
        and isinstance(exc, PermissionError)
        and exc.errno == errno.EPERM
    )


def _record_denied_folder(folder: Path, *, app: bool = False) -> str:
    """Record a macOS privacy denial of ``folder`` and name it for the operator.

    The move runs under the branded host, so a folder the user answered
    *Don't Allow* to is a first-class outcome, not a crash: the denial is
    recorded through the same machinery the engine's own probe uses, where
    ``ciao service status`` reads it, and the move's own record names the
    folder and the place to allow it.

    In app mode the move is performed by the engine inside Ciaobot.app
    itself, so the app names the folder and the app's own grant is the one
    to allow.
    """
    from ciao.workspace_access import record_denial

    if app:
        message = (
            f"macOS denied Ciaobot access to {folder}: allow it in System Settings "
            "→ Privacy & Security → Files and Folders (Ciaobot), then move the "
            "workspace again."
        )
    else:
        message = (
            f"macOS denied Ciaobot Server access to {folder}: allow it in System Settings "
            "→ Privacy & Security → Files and Folders (Ciaobot Server), then move the "
            "workspace again."
        )
    record_denial(message)
    return message


def _denied_folder(source: Path, target: Path) -> Path:
    """The folder macOS refused: the protected one, else the destination.

    A rename touches both ends, and the refusal names neither. The protected
    home folder is the one macOS actually keeps the move out of, so it wins;
    without one, the destination is the folder the move was going into.
    """
    from ciao.setup_status import tcc_protected_location

    for folder in (source, target):
        if tcc_protected_location(folder):
            return folder
    return target


def _probe_destination_access(target: Path) -> None:
    """Verify write access without creating any part of the destination tree."""
    directory = target if target.is_dir() else target.parent
    while not directory.is_dir():
        parent = directory.parent
        if parent == directory:
            raise OSError(f"no existing parent directory for {target}")
        directory = parent
    fd, name = tempfile.mkstemp(prefix=".ciao-workspace-move-probe-", dir=directory)
    os.close(fd)
    Path(name).unlink()


def run_move(
    op: MoveOperation,
    *,
    state_dir: Path,
    host: EngineHost,
    service: ServiceDefinition,
    get: GetJson = _get_json,
    post: PostJson = _post_json,
    sleep: Sleep = time.sleep,
    clock: Clock = time.monotonic,
    claude_home: Path | None = None,
    platform: str | None = None,
) -> MoveOperation:
    """Perform ``op``: the detached half. Returns the final record."""
    source, target = Path(op.source), Path(op.target)
    base = f"http://localhost:{op.port or host.engine_port()}"
    owner = f"move-{op.id}"
    backup = state_dir / f"{DEFINITION_BACKUP_PREFIX}-{op.id}"

    def advance(phase: str, error: str = "") -> None:
        op.phase = phase
        op.error = error
        op.updated_at = _now()
        write_operation(op, state_dir)

    forward_denial_before_start = ""
    forward_exit_before_start: int | None = None

    def engine_stopped() -> bool:
        if isinstance(service, LinuxServiceDefinition):
            return (
                linux_binding is not None and service.is_stopped()
                and _linux_runtime_lock_free(engine_runtime, linux_binding.uid)
            )
        # On macOS keep the port probe as well as the runtime lock check.
        return get(f"{base}/api/startup-status") is None and not _runtime_lock_held(engine_runtime)

    def wait_until_stopped() -> bool:
        deadline = clock() + _STOP_TIMEOUT
        while not engine_stopped():
            if clock() >= deadline:
                return False
            sleep(_POLL_INTERVAL)
        return True

    def wait_until_ready(
        *, monitor_startup_denial: bool = False, expected_linux: _LinuxMoveBinding | None = None,
    ) -> bool:
        deadline = clock() + _READY_TIMEOUT
        while True:
            body = get(f"{base}/api/startup-status") or {}
            if body.get("overall_ready") is True:
                if not isinstance(service, LinuxServiceDefinition):
                    return True
                if expected_linux is not None:
                    try:
                        pid = service.main_pid()
                        if type(body.get("pid")) is int and body["pid"] == pid:
                            startup_id = _verify_linux_running_runtime(replace(expected_linux, pid=pid))
                            if body.get("startup_id") == startup_id and startup_id != original_linux_startup_id:
                                return True
                    except MoveError:
                        pass  # A restart can briefly expose an incomplete binding.
            if monitor_startup_denial and (platform or sys.platform) == "darwin":
                from ciao import macos_service, workspace_access

                denial = workspace_access.read_denial()
                if denial and denial != forward_denial_before_start:
                    op.denied = True
                    op.error = denial
                    return False
                exit_code = macos_service.server_last_exit_code()
                if exit_code is not None:
                    op.startup_exit_code = exit_code
                if exit_code == 78 and forward_exit_before_start != 78:
                    op.denied = True
                    op.error = _record_denied_folder(_denied_folder(source, target))
                    return False
            if clock() >= deadline:
                return False
            sleep(_POLL_INTERVAL)

    def reopen() -> str:
        """Re-admit turns. ``""`` on success, else why the cancel did not land."""
        try:
            _drain_request(post, f"{base}/api/admin/drain/cancel", "drain cancel", owner)
        except Exception as exc:  # noqa: BLE001 — best effort; never raises
            return str(exc) or exc.__class__.__name__
        return ""

    try:
        from ciao.config import resolve_engine_runtime_root

        _probe_destination_access(target)
        original_linux_startup_id: str | None = None
        linux_binding = service.move_binding() if isinstance(service, LinuxServiceDefinition) else None
        if linux_binding is not None:
            if linux_binding.workspace != source.resolve():
                raise MoveError("The Linux service does not own the workspace named by the move.")
            original_linux_startup_id = _verify_linux_running_runtime(linux_binding)
            source_runtime = linux_binding.runtime
            claude_home = linux_binding.home
        else:
            override = service.runtime_override() if isinstance(service, MacServiceDefinition) else None
            source_runtime = resolve_engine_runtime_root(source, override or "", home=claude_home)
        if op.runtime_root and op.runtime_root != str(source_runtime):
            raise MoveError("The recorded runtime does not match the service's verified runtime.")
        op.runtime_root = str(source_runtime)
        target_runtime = Path(rewrite_prefix(str(source_runtime), str(source.resolve()), str(target)))
        registry_user = linux_binding.user if linux_binding is not None else None
        engine_runtime = source_runtime
    except Exception as exc:  # noqa: BLE001 — fail before touching the source engine
        reason = str(exc) or exc.__class__.__name__
        if _is_privacy_denial(exc, platform):
            reason = _record_denied_folder(target)
            op.denied = True
        advance("failed", reason)
        return op

    # Drain, then stop. Nothing has changed on disk yet, so a failure here
    # leaves the engine where it was, admitting turns again.
    try:
        advance("draining")
        deadline = clock() + _DRAIN_TIMEOUT
        idle = 0
        while idle < _IDLE_POLLS_REQUIRED:
            body = _drain_request(post, f"{base}/api/admin/drain", "drain status poll", owner)
            idle = 0 if body.get("active_chat_ids") or not _schedule_work_idle(body) else idle + 1
            if idle >= _IDLE_POLLS_REQUIRED:
                break
            if clock() >= deadline:
                raise MoveError(f"chats were still running after {int(_DRAIN_TIMEOUT)}s")
            sleep(_POLL_INTERVAL)
        if linux_binding is not None and isinstance(service, LinuxServiceDefinition):
            if service.move_binding() != linux_binding:
                raise MoveError("The Linux service runtime changed while draining.")
            if _verify_linux_running_runtime(linux_binding) != original_linux_startup_id:
                raise MoveError("The Linux service restarted while draining.")
        advance("stopping")
        if not host.stop_engine(wait=wait_until_stopped):
            host.start_engine()
            raise MoveError("the engine did not stop")
        try:
            service.preflight()
        except Exception as refusal:  # noqa: BLE001 — recorded for the operator
            reason = str(refusal) or refusal.__class__.__name__
            try:
                started = host.start_engine()
                restarted = bool(getattr(started, "ok", True))
                detail = str(getattr(started, "message", "") or "")
            except Exception as start_exc:  # noqa: BLE001
                restarted, detail = False, str(start_exc)
            if not restarted:
                reason = f"{reason}; the engine did not start again: {detail or 'no reason given'}"
            raise MoveError(reason) from refusal
    except Exception as exc:  # noqa: BLE001 — recorded for the operator
        cancel_error = reopen()
        reason = str(exc) or exc.__class__.__name__
        if cancel_error:
            reason = (
                f"{reason}; reopening chats also failed ({cancel_error}), "
                "so new chats may be refused until Ciaobot restarts"
            )
        advance("failed", reason)
        return op

    moved = False
    backed_up = False
    try:
        advance("moving")
        if target.is_dir() and not any(target.iterdir()):
            target.rmdir()
        os.rename(source, target)
        moved = True
        engine_runtime = target_runtime
        advance("rewriting")
        rewrite_workspace_state(
            target, str(source), str(target), registry_runtime=target_runtime, registry_user=registry_user,
        )
        copy_claude_sessions(source, target, home=claude_home)
        rekey_claude_json(str(source), str(target), home=claude_home)
        advance("repointing")
        service.backup(backup)
        # Restored on any failure from here on: a repoint can fail after it has already rewritten the definition.
        backed_up = True
        service.repoint(source, target)
        moved_binding: _LinuxMoveBinding | None = None
        if isinstance(service, LinuxServiceDefinition):
            moved_binding = service.move_binding()
            if (moved_binding.workspace, moved_binding.runtime, moved_binding.user) != (
                target.resolve(), target_runtime, registry_user,
            ):
                raise MoveError("The repointed Linux service does not use the moved workspace and runtime.")
        advance("starting")
        if (platform or sys.platform) == "darwin":
            from ciao import macos_service, workspace_access

            forward_denial_before_start = workspace_access.read_denial()
            forward_exit_before_start = macos_service.server_last_exit_code()
        started = host.start_engine()
        if not bool(getattr(started, "ok", True)):
            raise MoveError(str(getattr(started, "message", "") or "the engine did not start"))
        advance("verifying")
        if not wait_until_ready(monitor_startup_denial=True, expected_linux=moved_binding):
            if op.denied:
                raise MoveError(op.error)
            runtime_detail = " with its verified runtime" if moved_binding is not None else ""
            raise MoveError(f"the engine did not become ready{runtime_detail} within {int(_READY_TIMEOUT)}s")
    except Exception as exc:  # noqa: BLE001 — every failure rolls back
        reason = str(exc) or exc.__class__.__name__
        if _is_privacy_denial(exc, platform):
            # A folder the user did not allow is a first-class outcome: the
            # denial is recorded where `ciao service status` reads it, and the
            # move's own record names the folder and where to allow it.
            reason = _record_denied_folder(_denied_folder(source, target))
            op.denied = True
        advance("rolling_back", reason)
        try:
            stopped = host.stop_engine(wait=wait_until_stopped)
        except Exception as rollback_exc:  # noqa: BLE001
            advance("rollback_failed", f"{reason}; rollback: stopping the engine: {rollback_exc}")
            return op
        if not stopped:
            # Never move the folder out from under a running engine.
            advance("rollback_failed", f"{reason}; rollback: the engine at the new folder did not stop")
            return op
        # Every step runs even when an earlier one failed, and the engine is
        # started last whenever the definition names a folder that is there: a
        # half rollback with the engine up is easier to finish by hand than one
        # with the engine down, but not one serving a folder that is missing.
        errors: list[str] = []
        if backed_up:
            try:
                service.restore(backup)
            except Exception as rollback_exc:  # noqa: BLE001
                errors.append(f"restoring the service definition: {rollback_exc}")
        if moved:
            try:
                os.rename(target, source)
            except Exception as rollback_exc:  # noqa: BLE001
                errors.append(f"moving the folder back: {rollback_exc}")
            else:
                try:
                    rewrite_workspace_state(
                        source, str(target), str(source),
                        registry_runtime=source_runtime, registry_user=registry_user,
                    )
                except Exception as rollback_exc:  # noqa: BLE001
                    errors.append(f"rewriting the folder's paths back: {rollback_exc}")
        named: Path | None
        restored: _LinuxMoveBinding | None = None
        try:
            if isinstance(service, LinuxServiceDefinition):
                restored = service.move_binding()
                if (restored.workspace, restored.runtime, restored.user) != (
                    source.resolve(), source_runtime, registry_user,
                ):
                    raise MoveError("the restored Linux service does not use the original workspace and runtime")
                named = restored.workspace
            else:
                named = service.workspace()
        except MoveError as rollback_exc:
            errors.append(str(rollback_exc))
            named = None
        except Exception:  # noqa: BLE001 — an unreadable definition names nothing
            named = None
        if named is None or not named.is_dir():
            errors.append(f"not starting the engine: the service names {named or 'no folder'}, which is not there")
        else:
            try:
                started = host.start_engine()
                if not bool(getattr(started, "ok", True)):
                    errors.append(
                        f"starting the engine: {getattr(started, 'message', '') or 'the engine did not start'}"
                    )
                elif not wait_until_ready(expected_linux=restored):
                    runtime_detail = " with its verified runtime" if restored is not None else ""
                    errors.append(f"the engine did not come back at the old folder{runtime_detail}")
            except Exception as rollback_exc:  # noqa: BLE001
                errors.append(f"starting the engine: {rollback_exc}")
        if errors:
            advance("rollback_failed", f"{reason}; rollback: {'; '.join(errors)}")
            return op
        advance("rolled_back", reason)
        return op
    backup.unlink(missing_ok=True)
    advance("done")
    return op


# ── helpers for the CLI and the PWA ──────────────────────────────────


def registered_workspace() -> Path | None:
    """The workspace this engine is registered to serve, or ``None``."""
    from ciao import package_version

    if package_version.running_from_app_bundle():
        # The app owns the workspace pointer. In app mode the LaunchAgent
        # plist is never read (and never written), so no service definition
        # is constructed here at all.
        from ciao.app_engine import read_pointer

        pointer = read_pointer()
        return pointer.workspace if pointer is not None else None
    service = current_service_definition()
    if isinstance(service, LinuxServiceDefinition):
        try:
            return service.move_binding().workspace
        except MoveError:
            return None
    return service.workspace()


def update_in_flight() -> bool:
    from ciao.engine_update import _IN_FLIGHT_PHASES, read_operation as read_update

    update = read_update()
    return update is not None and update.phase in _IN_FLIGHT_PHASES


def engine_port() -> int:
    from ciao import package_version

    if package_version.running_from_app_bundle():
        # In app mode there is no update host to ask: the pointer names the
        # workspace and the workspace's own `.env` names the port.
        return _dotenv_port(registered_workspace() or Path("."))
    workspace = registered_workspace() or Path(".")
    return current_engine_host(workspace).engine_port()


def engine_running() -> bool:
    try:
        port = engine_port()
    except Exception:  # noqa: BLE001 — no update host: the plan refuses the platform
        return False
    return _get_json(f"http://localhost:{port}/api/startup-status") is not None


def _linux_service_can_reach() -> Callable[[Path], bool] | None:
    """On Linux as root: whether the unit's account can enter a folder."""
    if not sys.platform.startswith("linux") or not _running_as_root():
        return None
    user = LinuxServiceDefinition().user()
    if not user:
        return None

    def can_reach(folder: Path) -> bool:
        completed = subprocess.run(
            ["runuser", "-u", user, "--", "test", "-x", str(folder)],
            capture_output=True, check=False, timeout=30,
        )
        return completed.returncode == 0

    return can_reach


def plan_for(source: Path, target_raw: str) -> MovePlan:
    """:func:`plan` with this machine's service, engine, update and move state."""
    from ciao import package_version

    app_mode = package_version.running_from_app_bundle()
    result = plan(
        source,
        target_raw,
        registered=registered_workspace(),
        update_in_flight=update_in_flight(),
        engine_running=engine_running(),
        service_can_reach=_linux_service_can_reach(),
        # The move job runs under this machine's verified host, so the plan
        # knows whether a protected folder can be moved into or out of (#1658).
        # In app mode there is no host and no detached job: the engine is the
        # mover, and a protected folder warns instead of refusing.
        host=None if app_mode else _verified_host_if_installed(),
        app_mode=app_mode,
    )
    if app_mode:
        # A takeover that has not finished may still be rewriting the very
        # folders a move would rename. Private read of the journal; S4b owns
        # mac_takeover.py, so nothing there is edited from here.
        from ciao import mac_takeover

        if mac_takeover._unfinished_journal():
            result.refusals.append(
                "Ciaobot is still moving your existing install into the app. "
                "Try again once it has finished."
            )
    if sys.platform.startswith("linux"):
        for conf in LinuxServiceDefinition().drop_ins_naming(source.expanduser().resolve()):
            result.refusals.append(
                f"{conf} also names the workspace and the move only rewrites the unit. "
                "Fold it into the unit or remove that line first."
            )
    return result


def execute(operation_id: str, state_dir: Path) -> MoveOperation:
    """Run the queued move ``operation_id`` with this machine's host. Raises ``MoveError``."""
    handle = _lock(state_dir)
    try:
        op = read_operation_strict(state_dir)
        if op is None or op.app or op.id != operation_id or op.phase != "queued":
            raise MoveError(f"no trusted queued workspace move {operation_id}")
        source, target = Path(op.source), Path(op.target)
        if (
            not source.is_absolute() or not target.is_absolute()
            or source.resolve() != source or target.resolve() != target
            or _is_within(source, target) or _is_within(target, source)
        ):
            raise MoveError("The workspace move record does not name two separate absolute folders.")
        service = current_service_definition()
        return run_move(
            op,
            state_dir=state_dir,
            host=current_engine_host(source),
            service=service,
        )
    finally:
        unlock(handle.fileno())
        handle.close()


def main(argv: list[str] | None = None) -> int:
    """``python -m ciao.workspace_move run --operation <id>``: the detached job."""
    parser = argparse.ArgumentParser(prog="python -m ciao.workspace_move")
    sub = parser.add_subparsers(dest="verb", required=True)
    run_parser = sub.add_parser("run")
    run_parser.add_argument("--operation", required=True)
    run_parser.add_argument("--state-dir", type=Path, default=None)
    args = parser.parse_args(argv)
    state_dir = args.state_dir or default_state_dir()
    try:
        result = execute(args.operation, state_dir)
    except MoveError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    print(f"{result.phase}: {result.error}" if result.error else result.phase)
    if result.denied:
        # The same code the engine's own probe uses for a macOS privacy
        # denial, so the host passes it through unchanged and the log says
        # "denied" rather than "crashed".
        from ciao.workspace_access import ACCESS_DENIED_EXIT

        return ACCESS_DENIED_EXIT
    return 0 if result.phase == "done" else 1


if __name__ == "__main__":
    raise SystemExit(main())
