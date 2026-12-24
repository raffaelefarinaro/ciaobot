from __future__ import annotations

import os

# A Ciaobot chat (or the bundled app's launcher) exports its own CIAO_*
# settings - vault root, workspace, agent token - and
# PWA_AUTH_TOKEN to every command it runs, this suite included. Drop them
# before any `ciao` module is imported, so code reading them at import time
# sees a clean environment too; pytest-xdist workers inherit the cleaned one.
# Tests that need one set it with monkeypatch.
INHERITED_ENV_PREFIXES = ("CIAO_", "PWA_")
for _name in [name for name in os.environ if name.startswith(INHERITED_ENV_PREFIXES)]:
    del os.environ[_name]

import gc
import logging
import sys
import pytest
from pathlib import Path
from types import FrameType
from typing import Any
from ciao import config as ciao_config
from ciao import job_runs as jr
from ciao import transcripts
from types import SimpleNamespace

# A Ciaobot chat exports the live install's settings and credentials into every
# command it runs, this suite included. Tests that build a config or call the
# CLI would read those values instead of their own fixtures, so drop them once,
# before any test module is collected. Tests that need a value set it with
# monkeypatch.setenv (#2356).
_INHERITED_ENV_PREFIXES = ("CIAO_", "PWA_", "GWS_")
for _key in [key for key in os.environ if key.startswith(_INHERITED_ENV_PREFIXES)]:
    del os.environ[_key]

# The release tooling lives in scripts/ (not in the wheel); its tests import it by module name.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

# Captured before any fixture runs, so the guard test can prove no test sees it.
REAL_HOME = Path.home()


@pytest.fixture(autouse=True)
def _isolate_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Point every test's home at ``tmp_path / "home"``, on every OS.

    ``Path.home()`` reads ``HOME`` on POSIX and ``USERPROFILE`` on Windows
    (``HOMEDRIVE``/``HOMEPATH`` only when that is unset), so a test that faked
    the home with ``HOME`` alone read and wrote the developer's real
    ``~/.claude``, ``~/Applications`` and gws config on Windows (#696), and one
    run's leftovers satisfied the next run's assertions. Autouse and
    unconditional, like ``_isolate_ciao_home``: remembering it per test is what
    failed. The directory is not created; a test that needs files in the home
    uses the ``home_dir`` fixture (same path) and makes them.
    """
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.delenv("HOMEDRIVE", raising=False)
    monkeypatch.delenv("HOMEPATH", raising=False)
    # Windows keeps the installed engine's task definition under
    # %LOCALAPPDATA%\Ciaobot\service, and install discovery reads it to pin
    # the workspace: on a machine with an install, every config-discovery test
    # resolved to the developer's real workspace. The hosted runner has none.
    monkeypatch.setenv("LOCALAPPDATA", str(home / "AppData" / "Local"))


_TESTS_DIR = Path(__file__).resolve().parent
_ERROR_PRIVILEGE_NOT_HELD = 1314


def _test_frame_called(frame: FrameType | None) -> bool:
    """Whether the first frame outside ``os``/``pathlib`` is in a test file."""
    while frame is not None:
        name = frame.f_globals.get("__name__", "")
        if name not in {"os", "pathlib", "pathlib._local", "pathlib._abc", "ntpath"}:
            try:
                return _TESTS_DIR in Path(frame.f_code.co_filename).resolve().parents
            except OSError:
                return False
        frame = frame.f_back
    return False


@pytest.fixture(autouse=True)
def _skip_when_symlinks_need_a_privilege(monkeypatch: pytest.MonkeyPatch) -> None:
    """Skip a test whose own symlink Windows refuses, as CI's runner never does.

    Creating a symlink on Windows needs Developer Mode or an elevated token; the
    hosted runner is elevated, a contributor's account usually is not, and every
    symlink test then failed with WinError 1314 instead of skipping as the
    suite's per-test ``pytest.skip("cannot create a symlink here")`` convention
    intends. Only a symlink the *test* makes is skipped: the engine itself must
    not need one on Windows (it uses junctions and hard links), so a refusal
    raised from ``ciao`` code still fails the test.
    """
    if sys.platform != "win32":
        return
    real_symlink = os.symlink

    def symlink(src: Any, dst: Any, *args: Any, **kwargs: Any) -> None:
        try:
            real_symlink(src, dst, *args, **kwargs)
        except OSError as exc:
            if getattr(exc, "winerror", None) == _ERROR_PRIVILEGE_NOT_HELD and _test_frame_called(
                sys._getframe(1)
            ):
                pytest.skip(f"cannot create a symlink here: {exc}")
            raise

    monkeypatch.setattr(os, "symlink", symlink)


@pytest.fixture
def home_dir(tmp_path: Path) -> Path:
    """This test's isolated home (``_isolate_home``), created."""
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    return home


@pytest.fixture(autouse=True)
def _no_real_tailscale(monkeypatch: pytest.MonkeyPatch) -> None:
    """An engine under test must not publish a listener on the developer's tailnet."""
    monkeypatch.setattr("ciao.network_addresses._tailscale_cli", lambda: None)


@pytest.fixture(autouse=True)
def _no_installed_opencode(monkeypatch: pytest.MonkeyPatch) -> None:
    """Never find the developer's own ``opencode`` on ``PATH``.

    A setup-status or Settings test that reaches the CLI would read the real
    home's OpenCode config through it, the leak ``_isolate_home`` closes; and
    under the isolated home the CLI starts a ``serve --service`` of its own
    that holds the output pipes, so on Windows the call never returns.
    CI has no OpenCode installed, so this is what CI already sees. A test that
    wants a binary sets ``CIAO_OPENCODE_BIN``, which is resolved first.
    """
    monkeypatch.setattr("ciao.opencode_cli.resolve_tool", lambda name: None)


@pytest.fixture(autouse=True)
def _no_installed_agy(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep Settings probes from running the developer's own `agy models`."""
    from ciao.providers.acp import agents

    resolve = agents.resolve_tool
    monkeypatch.setattr(agents, "resolve_tool", lambda name: None if name == "agy" else resolve(name))


@pytest.fixture(autouse=True)
def _no_installed_codex(monkeypatch: pytest.MonkeyPatch) -> None:
    """Never find the developer's own ``codex`` on ``PATH``.

    The Codex status probe runs ``codex login status`` against whatever it finds, so a test
    that reaches Settings would otherwise run the real CLI. A test that needs a binary patches
    ``ciao.providers.acp.agents.codex_binary`` itself.
    """
    monkeypatch.setattr("ciao.providers.acp.agents.codex_binary", lambda: None)


@pytest.fixture(autouse=True)
def _git_stores_exact_bytes(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every git a test spawns stores exact bytes, as macOS and Linux git do.

    Git for Windows ships ``core.autocrlf=true`` in its system config, so a
    fixture repo a test committed with plain ``git`` held LF blobs under CRLF
    files, and the engine (which passes ``git_proc.EXACT_BYTES``) then saw every
    such file as modified. Environment config overrides every config file and
    is overridden by an explicit ``git -c``; ``tests/test_git_exact_bytes.py``
    sets it back to ``true`` to prove the engine does not rely on this.
    """
    monkeypatch.setenv("GIT_CONFIG_COUNT", "1")
    monkeypatch.setenv("GIT_CONFIG_KEY_0", "core.autocrlf")
    monkeypatch.setenv("GIT_CONFIG_VALUE_0", "false")


@pytest.fixture(autouse=True)
def _reset_exported_dotenv() -> None:
    """Undo any workspace ``.env`` a test exported into ``os.environ``.

    ``CiaoConfig.from_env()`` applies the workspace's ``.env`` through
    ``load_dotenv``, which is deliberate — provider subprocesses read
    ``${NAME}`` credentials out of the environment they inherit. But it sets
    keys the process has never seen and nothing restores them, and
    ``monkeypatch`` cannot undo a key it never saw set, so one test's fixture
    workspace leaked into every test after it.

    That is not merely untidy. A ``.env`` used to set
    ``CIAO_RUNTIME_ROOT=.runtime`` (no longer exported), which is relative; leaked into a later test whose ``CIAO_WORKSPACE`` is
    unset, it resolved against the cwd and sent that test's outcome log into
    the repository checkout's own ``.runtime`` instead of its ``tmp_path``.
    """
    ciao_config.reset_exported_dotenv()
    yield
    ciao_config.reset_exported_dotenv()


@pytest.fixture(autouse=True)
def _restore_ciao_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """Put ``CIAO_*`` / ``PWA_*`` back as the test found them.

    ``/api/setup/finish`` writes ``CIAO_WORKSPACE``, ``PWA_PORT`` and
    ``PWA_AUTH_TOKEN`` straight into ``os.environ`` on purpose (a foreground
    ``ciao run`` re-execs with its environment, see ``_publish_setup_environment``),
    so a test that drives it leaks them to every later test in the process.
    ``monkeypatch`` cannot undo a key it never saw set. A later test's implicit
    workspace resolution then skipped install discovery, because a workspace was
    already named, and read an unregistered root: ``memory-proposals`` listed
    nothing, but only in the serial full run, where an earlier driven setup
    left the variables behind.

    Depends on ``monkeypatch`` so it is torn down before it: both then restore
    to the same pre-test state.
    """
    before = {k: v for k, v in os.environ.items() if k.startswith(INHERITED_ENV_PREFIXES)}
    yield
    # Only drop what the test added and revert what it rewrote. A key present
    # before and gone now was removed by the test's own ``monkeypatch.undo()``
    # (or ``delenv``) and is not put back.
    for key in [k for k in os.environ if k.startswith(INHERITED_ENV_PREFIXES)]:
        if key not in before:
            del os.environ[key]
        elif os.environ[key] != before[key]:
            os.environ[key] = before[key]


@pytest.fixture(autouse=True)
def _reset_claude_session_scan_cache() -> None:
    """Drop the cross-test ``~/.claude/projects`` listing cache.

    The cache in ``transcripts`` is module-level and keyed by the projects
    root; tests that monkeypatch ``Path.home`` would otherwise serve the
    previous test's directory listing within the TTL window.
    """
    transcripts._global_session_scan_cache = None
    yield
    transcripts._global_session_scan_cache = None


@pytest.fixture(autouse=True)
def _isolate_ciao_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Never let a test touch the developer's own `~/.ciao`.

    `fts_search.get_db_path()` falls back to `~/.ciao/vault-fts.db` when
    `CIAO_MEMORY_DIR` is unset, and anything that rebuilds the search index
    without an explicit `db_path` lands there. A test that migrated a fixture
    install did exactly that: it wiped the real database and refilled it with
    four fixture notes, so vault search on this machine returned almost nothing
    until it was rebuilt.

    Autouse and unconditional on purpose. Remembering to set it per test is the
    thing that failed, and the blast radius is the developer's own data.
    """
    monkeypatch.setenv("CIAO_MEMORY_DIR", str(tmp_path / ".ciao"))


@pytest.fixture(autouse=True)
def _isolate_launch_agents(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Never let a test write the developer's own `~/Library/LaunchAgents`.

    `setup_workspace()` defaults `launch_agents_dir` to the real one, so every
    test that called it rewrote `com.ciao.server.plist` — repointing the live
    LaunchAgent at a pytest tmpdir. It was silent: the suite passed while the
    operator's engine was relaunched against a temp workspace and reindexed
    their vault database with fixture notes.

    Autouse and unconditional, for the same reason as `_isolate_ciao_home`:
    passing the argument per test is precisely the step that gets forgotten.
    """
    monkeypatch.setenv("CIAO_LAUNCH_AGENTS_DIR", str(tmp_path / "LaunchAgents"))


@pytest.fixture(autouse=True)
def _isolate_linux_unit(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Never let a test read the machine's real `/etc/systemd/system/ciaobot.service`.

    Bare-shell discovery trusts that unit on Linux, so a suite run on the VPS (or
    any box with the engine installed) would otherwise discover the live
    workspace. Autouse for the same reason as `_isolate_launch_agents`.
    """
    monkeypatch.setattr(
        "ciao.linux_service.UNIT_PATH", tmp_path / "no-systemd" / "ciaobot.service"
    )


@pytest.fixture(autouse=True)
def _isolate_install_receipt(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Never let a test read or write the machine's real install receipt.

    `detect_install_mode()` now consults the installer receipt, so a developer's
    own terminal install would classify the test process as `installer` and a
    test that exercised the receipt would rewrite the receipt their real engine
    depends on. Autouse for the same reason as the fixtures above.
    """
    monkeypatch.setattr(
        "ciao.install_receipt.default_receipt_path",
        lambda: tmp_path / "state" / "install-receipt.json",
    )


@pytest.fixture(autouse=True)
def _isolate_update_state(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Never let a test touch the machine's real update staging area.

    ``engine_update`` stages whole environments (a ``uv venv`` plus a full
    ``pip install``) under ``~/.local/state/ciaobot/updates``, so an
    un-isolated test would download and install a release into the developer's
    own machine. Autouse and unconditional for the same reason as its siblings.
    """
    monkeypatch.setattr(
        "ciao.engine_update.default_state_dir", lambda: tmp_path / "update-state"
    )


@pytest.fixture(autouse=True)
def _isolate_bootstrap_workspace(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Never let a test mint a token under the developer's own `~/.ciao`.

    A config built without `CIAO_WORKSPACE` takes the bootstrap branch, and
    `_read_or_create_secret` then writes
    `~/.ciao/bootstrap/.runtime/bootstrap-auth-token`. `CiaoConfig.from_env({})`
    and the common `from_env({"PWA_AUTH_TOKEN": "t"})` idiom both do this, so 51
    tests across 7 files were fabricating a bootstrap install under the
    developer's home — on a fresh checkout, creating one that was never
    installed.

    Autouse and unconditional, for the same reason as its two siblings above:
    the per-test argument is exactly the step that gets forgotten, and the
    blast radius is the developer's own install.
    """
    monkeypatch.setenv("CIAO_BOOTSTRAP_WORKSPACE", str(tmp_path / "bootstrap"))


@pytest.fixture(autouse=True)
def _isolate_queue_locks(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep proposal-queue lock files out of the shared system temp directory.

    Queue locks live outside the vault by design; without this they would
    accumulate in ``/tmp/ciao-queue-locks`` across the suite and could collide
    between tests that reuse a path.
    """
    monkeypatch.setenv("CIAO_QUEUE_LOCK_DIR", str(tmp_path / "queue-locks"))


@pytest.fixture(autouse=True)
def _isolate_job_runs(tmp_path: Path) -> None:
    """Isolate job runs recording by pointing to a temp directory for every test."""
    jr.configure(tmp_path)
    yield
    jr._runtime_dir_override = None


def attach_stub_mcp(manager):
    """Give a test-built ``ProjectChatManager`` a stub agent control plane.

    The Ciaobot agent surface is mandatory: ``build_agent_request`` raises
    ``AgentSurfaceUnavailableError`` without one, so any test that dispatches a
    turn needs a service the way a running server always has one.
    """
    from ciao.mcp_server import CiaoMcpService

    manager._mcp_service = CiaoMcpService(manager._config)
    return manager


class _UnretrievedTaskExceptions(logging.Handler):
    """Collects asyncio's "Task exception was never retrieved" reports."""

    def __init__(self) -> None:
        super().__init__(level=logging.ERROR)
        self.messages: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        message = record.getMessage()
        if message.startswith("Task exception was never retrieved"):
            self.messages.append(message)


@pytest.fixture(scope="session", autouse=True)
def _fail_on_unretrieved_task_exceptions() -> Any:
    """Fail the run when a test leaked a task that died with an unretrieved exception.

    asyncio reports such a task only when it is garbage-collected, usually under
    a later test, so the reports are collected for the whole session (one per
    xdist worker) and fail it at the end (#2842).
    """
    handler = _UnretrievedTaskExceptions()
    asyncio_logger = logging.getLogger("asyncio")
    asyncio_logger.addHandler(handler)
    try:
        yield
        gc.collect()
    finally:
        asyncio_logger.removeHandler(handler)
    if handler.messages:
        pytest.fail(
            "a test leaked a background task that died unobserved:\n"
            + "\n".join(handler.messages),
            pytrace=False,
        )


class RealRunnerReached(BaseException):
    """A takeover test reached the real ``subprocess.run`` launchctl runner.

    A ``BaseException`` on purpose: ``mac_takeover.run_cli`` turns every
    ``Exception`` into an error document, which would swallow the guard.
    """


class BackgroundUpdateOnRequestLoop(AssertionError):
    """A route test let a real shared-brain git update start on a request portal."""


@pytest.fixture(autouse=True)
def no_brain_update_on_a_request_portal(monkeypatch: pytest.MonkeyPatch) -> None:
    """A route test must stub `schedule_update`, not start a real git update.

    `TestClient` without a context manager runs each request on its own portal
    loop and tears that loop down the moment the response is read, cancelling
    every task still alive, including asyncio's own pipe-connect task of a git
    subprocess that is mid-spawn. On CPython 3.12 that leaves the cancelled
    spawn waiting forever for pipes that never disconnect, so the portal never
    closes and the xdist worker dies after the faulthandler timeout (CI run
    45780398529). The engine has one long-lived loop and cancels only its own
    update tasks (`shutdown_updates`), so only this harness is exposed.
    Tests of `schedule_update` itself call it from the main thread.
    """
    import threading

    from ciao import shared_brain

    real = shared_brain.schedule_update

    def schedule_update(*args: Any, **kwargs: Any) -> None:
        link = args[0] if args else None
        if getattr(link, "kind", None) == "git" and threading.current_thread() is not threading.main_thread():
            raise BackgroundUpdateOnRequestLoop(
                "stub shared_brain.schedule_update in a route test: a real update "
                "would be cancelled mid-spawn when the request portal closes"
            )
        real(*args, **kwargs)

    monkeypatch.setattr(shared_brain, "schedule_update", schedule_update)


@pytest.fixture(autouse=True)
def never_the_real_launchctl(monkeypatch: pytest.MonkeyPatch) -> None:
    """A takeover test that forgets to inject its runner must fail, not drive launchd.

    Every public entry point and every helper resolves a missing runner through
    ``mac_takeover._default_runner``, the one place the real ``subprocess.run``
    is chosen; replacing it covers helper-built runners too.
    """
    from ciao import mac_takeover

    def refuse(*args: Any, **kwargs: Any) -> Any:
        raise RealRunnerReached(f"a test reached the real subprocess runner: {args}")

    monkeypatch.setattr(mac_takeover, "_default_runner", lambda: refuse)


def rebuild_search_index(install_root, workspaces, *, db_path=None):
    """Index every workspace vault and every transcript archive into a fresh database.

    A test helper for the search-audit and transcript-archive tests: each vault is
    keyed against the install root so two roots holding a note of the same name
    stay distinct. Returns ``{"database", "indexed", "errors", "logs"}``.
    """
    import sqlite3
    from pathlib import Path

    from ciao.fts_search import get_db_path, index_logs, index_vault, init_db

    install_root = Path(install_root).resolve()
    db = Path(db_path) if db_path is not None else get_db_path(install_root / ".runtime")
    result: dict = {"database": str(db), "indexed": [], "errors": []}
    if db.exists():
        db.unlink()
    db.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db)
    try:
        init_db(conn)
        for name in workspaces:
            vault = install_root / name / "memory-vault"
            if not vault.is_dir():
                result["errors"].append({"workspace": name, "error": f"no vault at {vault}"})
                continue
            indexed, removed = index_vault(conn, vault, path_base=install_root)
            result["indexed"].append({"workspace": name, "indexed": indexed, "removed": removed})
        for logs in [install_root / name / "Logs" for name in workspaces] + [install_root / "Logs"]:
            if not logs.is_dir():
                continue
            indexed, removed = index_logs(conn, logs.parent, logs_root=logs, path_base=install_root)
            totals = result.setdefault("logs", {"indexed": 0, "removed": 0})
            totals["indexed"] += indexed
            totals["removed"] += removed
    finally:
        conn.close()
    return result


@pytest.fixture(autouse=True)
def _patient_brain_git(monkeypatch):
    """A timed-out Git read refuses the action, as it should. On a loaded runner
    a healthy local read can outlast the app's 5 s, which tests must not take
    for a refusal. A test about timeouts sets its own limit."""
    from ciao import shared_brain

    monkeypatch.setattr(shared_brain, "GIT_TIMEOUT_S", 60.0)
    monkeypatch.setitem(shared_brain._git_async.__kwdefaults__, "timeout", 60.0)
