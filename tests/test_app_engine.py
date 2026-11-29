"""The app-owned engine: pointer, ready record, parent watchdog, and the wiring.

The Mac app spawns ``ciao run --app-engine`` as its child. Before a takeover the
old LaunchAgent plist still names the 1.x workspace, and after it nothing does —
so in app mode the engine answers "which workspace" only through the app-owned
pointer, never through the LaunchAgent, and never plants a service definition of
its own.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import textwrap
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from ciao import app_engine
from ciao.cli import setup_workspace
from ciao.config import CiaoConfig


def _pointer_body(workspace: object, runtime_root: object, *, schema: int = 1) -> str:
    return json.dumps(
        {
            "schema": schema,
            "workspace": str(workspace),
            "runtime_root": str(runtime_root),
        }
    )


def _write_pointer_file(body: str, name: str = "workspace.json") -> Path:
    state = app_engine.state_dir()
    state.mkdir(parents=True, exist_ok=True)
    (state / name).write_text(body, encoding="utf-8")
    os.chmod(state / name, 0o600)
    return state / name


def _app_mode(monkeypatch: pytest.MonkeyPatch, bundled: bool = True) -> None:
    """Act as if this engine runs from Ciaobot.app's Resources/engine."""
    monkeypatch.setattr(
        "ciao.package_version.running_from_app_bundle", lambda: bundled
    )


# --- the workspace pointer -----------------------------------------------------


def test_read_pointer_round_trips_the_workspace(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    runtime = tmp_path / "workspace" / ".runtime"
    runtime.mkdir(parents=True)

    target = app_engine.write_pointer(workspace, runtime)

    assert target == app_engine.state_dir() / "workspace.json"
    pointer = app_engine.read_pointer()
    assert pointer == app_engine.WorkspacePointer(
        workspace=workspace.resolve(), runtime_root=runtime.resolve()
    )


def test_read_pointer_returns_none_when_missing(tmp_path: Path) -> None:
    assert app_engine.read_pointer() is None


def test_read_pointer_returns_none_for_unparsable_json(
    tmp_path: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    _write_pointer_file("not json at all")

    assert app_engine.read_pointer() is None


def test_read_pointer_returns_none_for_a_foreign_schema(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    runtime = tmp_path / "workspace" / ".runtime"
    runtime.mkdir()
    _write_pointer_file(_pointer_body(workspace, runtime, schema=2))

    assert app_engine.read_pointer() is None


def test_read_pointer_returns_none_for_a_boolean_schema(tmp_path: Path) -> None:
    """JSON `true` compares equal to 1 in Python; only the integer 1 is schema 1."""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    runtime = tmp_path / "workspace" / ".runtime"
    runtime.mkdir()
    _write_pointer_file(
        json.dumps({"schema": True, "workspace": str(workspace), "runtime_root": str(runtime)})
    )

    assert app_engine.read_pointer() is None


def test_read_pointer_returns_none_for_relative_paths(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_pointer_file(_pointer_body("workspace", "workspace/.runtime"))

    assert app_engine.read_pointer() is None


def test_read_pointer_returns_none_for_a_pointer_that_is_a_list(
    tmp_path: Path,
) -> None:
    _write_pointer_file("[]")

    assert app_engine.read_pointer() is None


def test_read_pointer_returns_none_when_the_workspace_directory_is_gone(
    tmp_path: Path,
) -> None:
    runtime = tmp_path / "runtime"
    runtime.mkdir()
    _write_pointer_file(_pointer_body(tmp_path / "deleted-workspace", runtime))

    assert app_engine.read_pointer() is None


def test_write_pointer_permissions_and_placement(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    runtime = tmp_path / "workspace" / ".runtime"
    runtime.mkdir(parents=True)

    target = app_engine.write_pointer(workspace, runtime)

    assert target.stat().st_mode & 0o777 == 0o600
    assert target.parent.stat().st_mode & 0o777 == 0o700
    payload = json.loads(target.read_text(encoding="utf-8"))
    assert payload == {
        "schema": 1,
        "workspace": str(workspace.resolve()),
        "runtime_root": str(runtime.resolve()),
    }


def test_write_pointer_replaces_the_previous_workspace(tmp_path: Path) -> None:
    first = tmp_path / "workspace"
    (first / ".runtime").mkdir(parents=True)
    second = tmp_path / "moved"
    (second / ".runtime").mkdir(parents=True)

    app_engine.write_pointer(first, first / ".runtime")
    target = app_engine.write_pointer(second, second / ".runtime")

    assert app_engine.read_pointer().workspace == second.resolve()  # type: ignore[union-attr]
    assert [entry.name for entry in target.parent.iterdir()] == ["workspace.json"]


def test_a_failed_pointer_write_leaves_no_temp_file_behind(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "workspace"
    runtime = tmp_path / "workspace" / ".runtime"
    runtime.mkdir(parents=True)
    app_engine.write_pointer(workspace, runtime)

    def broken_replace(src: object, dst: object) -> None:
        raise OSError("no rename")

    # A nested context undoes only this patch. ``monkeypatch.undo()`` would
    # also undo conftest's HOME isolation and write the last pointer into the
    # real home.
    with monkeypatch.context() as patched:
        patched.setattr(app_engine.os, "replace", broken_replace)
        with pytest.raises(OSError):
            app_engine.write_pointer(tmp_path / "other", tmp_path / "other" / ".runtime")

    # The temp file was cleaned up, and the old pointer still stands.
    assert [entry.name for entry in app_engine.state_dir().iterdir()] == [
        "workspace.json"
    ]
    app_engine.write_pointer(tmp_path / "other", tmp_path / "other" / ".runtime")
    assert [entry.name for entry in app_engine.state_dir().iterdir()] == ["workspace.json"]


def test_clear_pointer_refuses_a_different_workspace(tmp_path: Path) -> None:
    named = tmp_path / "named"
    (named / ".runtime").mkdir(parents=True)
    other = tmp_path / "other"
    other.mkdir()
    app_engine.write_pointer(named, named / ".runtime")

    assert app_engine.clear_pointer(expected_workspace=other) is False

    pointer_path = app_engine.state_dir() / "workspace.json"
    assert pointer_path.exists()


def test_clear_pointer_removes_only_matching_workspaces(tmp_path: Path) -> None:
    named = tmp_path / "named"
    (named / ".runtime").mkdir(parents=True)

    # Missing pointer: nothing to clear, nothing to create.
    assert app_engine.clear_pointer(expected_workspace=named) is False
    # A corrupt file never names the workspace, so it is never cleared.
    _write_pointer_file("corrupt")
    assert app_engine.clear_pointer(expected_workspace=named) is False

    app_engine.write_pointer(named, named / ".runtime")
    assert app_engine.clear_pointer(expected_workspace=named.resolve()) is True
    assert not (app_engine.state_dir() / "workspace.json").exists()


def test_clear_pointer_accepts_a_symlinked_workspace_path(tmp_path: Path) -> None:
    """The pointer stores the resolved directory; the caller may name it
    through an alias, and an alias of a different directory still refuses."""
    real = tmp_path / "real-workspace"
    (real / ".runtime").mkdir(parents=True)
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    alias = tmp_path / "alias-workspace"
    alias.symlink_to(real, target_is_directory=True)
    decoy = tmp_path / "decoy-alias"
    decoy.symlink_to(elsewhere, target_is_directory=True)
    app_engine.write_pointer(real, real / ".runtime")

    assert app_engine.clear_pointer(expected_workspace=decoy) is False
    assert app_engine.clear_pointer(expected_workspace=alias) is True
    assert not (app_engine.state_dir() / "workspace.json").exists()


def test_clear_pointer_accepts_the_var_alias_form(tmp_path: Path) -> None:
    """On macOS ``/var`` and ``/private/var`` name one directory; a caller
    clearing with the ``/var`` spelling must reach the record either way."""
    workspace = tmp_path / "real-workspace"
    (workspace / ".runtime").mkdir(parents=True)
    text = str(workspace)
    if text.startswith("/private/var/"):
        alias = Path("/var" + text[len("/private/var") :])
    elif text.startswith("/var/"):
        alias = Path("/private/var" + text[len("/var") :])
    else:
        pytest.skip(f"tmp_path is not under the macOS /var alias: {text}")
    app_engine.write_pointer(workspace, workspace / ".runtime")

    assert app_engine.clear_pointer(expected_workspace=alias) is True
    assert not (app_engine.state_dir() / "workspace.json").exists()


# --- the records are this engine's private files --------------------------------


def test_writes_refuse_a_symlinked_record_directory(tmp_path: Path) -> None:
    """The record is written where the state dir names it, never through a
    swapped link — and nothing is left wherever the link pointed."""
    real = tmp_path / "elsewhere"
    real.mkdir()
    state = app_engine.state_dir()
    state.parent.mkdir(parents=True, exist_ok=True)
    state.symlink_to(real, target_is_directory=True)
    workspace = tmp_path / "workspace"
    (workspace / ".runtime").mkdir(parents=True)

    with pytest.raises(OSError):
        app_engine.write_pointer(workspace, workspace / ".runtime")

    assert list(real.iterdir()) == []


def test_a_custom_path_refuses_a_symlinked_record_directory(tmp_path: Path) -> None:
    """A caller-named ``path=`` is checked the same way as the state dir."""
    real = tmp_path / "elsewhere"
    real.mkdir()
    decoy = tmp_path / "custom-decoy"
    decoy.symlink_to(real, target_is_directory=True)
    workspace = tmp_path / "workspace"
    (workspace / ".runtime").mkdir(parents=True)

    with pytest.raises(OSError):
        app_engine.write_pointer(workspace, workspace / ".runtime", path=decoy / "pointer.json")

    assert list(real.iterdir()) == []


def test_a_custom_path_keeps_a_pre_existing_record_directory(tmp_path: Path) -> None:
    """A caller-owned directory keeps its mode: this module created nothing.

    The record itself is still owner-only (0600), checked on its own
    descriptor, so a permissive directory still yields a private record.
    """
    existing = tmp_path / "existing"
    existing.mkdir()
    os.chmod(existing, 0o755)
    workspace = tmp_path / "workspace"
    (workspace / ".runtime").mkdir(parents=True)

    target = app_engine.write_pointer(
        workspace, workspace / ".runtime", path=existing / "workspace.json"
    )

    assert target.exists()
    assert target.stat().st_mode & 0o777 == 0o600
    assert existing.stat().st_mode & 0o777 == 0o755


def test_a_custom_path_makes_only_its_own_new_directories_private(
    tmp_path: Path,
) -> None:
    """Missing levels are created (0700); an existing level is left alone."""
    existing = tmp_path / "existing"
    existing.mkdir()
    os.chmod(existing, 0o755)
    workspace = tmp_path / "workspace"
    (workspace / ".runtime").mkdir(parents=True)

    target = app_engine.write_pointer(
        workspace,
        workspace / ".runtime",
        path=existing / "fresh" / "pointer.json",
    )

    assert target.exists()
    assert (existing / "fresh").stat().st_mode & 0o777 == 0o700
    assert existing.stat().st_mode & 0o777 == 0o755


def test_read_pointer_refuses_a_group_or_world_readable_record(
    tmp_path: Path,
) -> None:
    """A record another account could read is not this engine's record."""
    workspace = tmp_path / "workspace"
    (workspace / ".runtime").mkdir(parents=True)
    target = _write_pointer_file(_pointer_body(workspace, workspace / ".runtime"))
    os.chmod(target, 0o644)

    assert app_engine.read_pointer() is None


def test_read_pointer_refuses_a_symlinked_record(tmp_path: Path) -> None:
    """A symlink standing in for the record is never read through."""
    workspace = tmp_path / "workspace"
    (workspace / ".runtime").mkdir(parents=True)
    real = tmp_path / "real-pointer.json"
    real.write_text(_pointer_body(workspace, workspace / ".runtime"), encoding="utf-8")
    os.chmod(real, 0o600)
    state = app_engine.state_dir()
    state.mkdir(parents=True, exist_ok=True)
    (state / "workspace.json").symlink_to(real)

    assert app_engine.read_pointer() is None


# --- the ready record ----------------------------------------------------------


def test_write_ready_record_shape_and_permission(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    target = app_engine.write_ready_record(
        pid=os.getpid(),
        port=8443,
        startup_id="abc123",
        workspace=workspace,
        bootstrap=True,
    )

    assert target == app_engine.state_dir() / "ready.json"
    assert target.stat().st_mode & 0o777 == 0o600
    assert json.loads(target.read_text(encoding="utf-8")) == {
        "schema": 1,
        "pid": os.getpid(),
        "port": 8443,
        "startup_id": "abc123",
        "workspace": str(workspace.resolve()),
        "bootstrap": True,
    }


@pytest.mark.asyncio
async def test_app_engine_serves_the_same_app_over_a_separate_pinned_tls_port(tmp_path: Path) -> None:
    import asyncio
    import hashlib
    import ssl
    from contextlib import asynccontextmanager

    import uvicorn
    import websockets
    from starlette.applications import Starlette
    from starlette.responses import PlainTextResponse
    from starlette.routing import Route, WebSocketRoute

    lifespan_events: list[str] = []

    @asynccontextmanager
    async def lifespan(app):
        lifespan_events.append("startup")
        yield
        lifespan_events.append("shutdown")

    async def echo_scheme(request):
        return PlainTextResponse(request.url.scheme)

    async def echo_socket(websocket):
        await websocket.accept()
        await websocket.send_text(websocket.url.scheme)
        await websocket.close()

    app = Starlette(
        routes=[Route("/", echo_scheme), WebSocketRoute("/ws", echo_socket)],
        lifespan=lifespan,
    )
    published = asyncio.get_running_loop().create_future()
    server = app_engine.AppEngineServer(
        uvicorn.Config(app, host="127.0.0.1", port=0, lifespan="on"),
        app,
        lambda endpoint: published.set_result(endpoint),
    )

    async def request(port: int, context: ssl.SSLContext | None = None):
        reader, writer = await asyncio.open_connection("127.0.0.1", port, ssl=context)
        try:
            tls = writer.get_extra_info("ssl_object")
            cert = tls.getpeercert(binary_form=True) if tls else None
            writer.write(b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return await asyncio.wait_for(reader.read(), 3), cert
        finally:
            writer.close()
            await writer.wait_closed()

    task = asyncio.create_task(server.serve())
    try:
        endpoint = await asyncio.wait_for(published, 3)
        plain_port = server.servers[0].sockets[0].getsockname()[1]
        assert endpoint.port != plain_port
        assert app.state.app_browser_http_origin == f"http://127.0.0.1:{plain_port}"
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
        response, cert = await request(endpoint.port, context)
        assert cert
        assert endpoint.cert_sha256 == hashlib.sha256(cert).hexdigest()
        assert response.endswith(b"https")
        assert (
            f"content-security-policy: connect-src https://127.0.0.1:{endpoint.port} "
            f"wss://127.0.0.1:{endpoint.port}"
        ).encode() in response
        plain_response, _ = await request(plain_port)
        assert plain_response.endswith(b"http")
        assert b"content-security-policy:" not in plain_response
        async with websockets.connect(
            f"wss://127.0.0.1:{endpoint.port}/ws", ssl=context, proxy=None, open_timeout=3,
        ) as websocket:
            assert await asyncio.wait_for(websocket.recv(), 3) == "wss"

        target = app_engine.write_ready_record(
            pid=os.getpid(), port=plain_port, startup_id="id", workspace=tmp_path,
            bootstrap=False, tls_port=endpoint.port,
        )
        record = app_engine.read_private_json(target, label="TLS ready fixture")
        assert record is not None
        assert record["port"] == plain_port
        assert record["tls_port"] == endpoint.port
        assert "tls_cert_sha256" not in record
        assert app_engine.remembered_tls_port() == endpoint.port
    finally:
        server.should_exit = True
        await asyncio.wait_for(task, 3)

    assert lifespan_events == ["startup", "shutdown"]


@pytest.mark.asyncio
async def test_app_engine_preserves_lifespan_startup_failure(caplog: pytest.LogCaptureFixture) -> None:
    from contextlib import asynccontextmanager

    import uvicorn
    from starlette.applications import Starlette
    from uvicorn.server import STARTUP_FAILURE

    @asynccontextmanager
    async def lifespan(_app):
        raise RuntimeError("app lifespan startup failed")
        yield

    app = Starlette(lifespan=lifespan)
    published = []
    server = app_engine.AppEngineServer(
        uvicorn.Config(app, host="127.0.0.1", port=0, lifespan="on", log_config=None),
        app,
        published.append,
    )

    with pytest.raises(SystemExit) as failure:
        await server.serve()

    assert failure.value.code == STARTUP_FAILURE
    assert "app lifespan startup failed" in caplog.text
    assert not server.started
    assert published == []


@pytest.mark.parametrize(
    ("bound_address", "expected"),
    [
        (("0.0.0.0", 8443), "http://127.0.0.1:8443"),
        (("127.0.0.1", 8443), "http://127.0.0.1:8443"),
        (("::", 8443, 0, 0), "http://[::1]:8443"),
        (("::1", 8443, 0, 0), "http://[::1]:8443"),
        (("192.0.2.1", 8443), None),
        (("2001:db8::1", 8443, 0, 0), None),
    ],
)
def test_browser_sign_in_uses_only_bound_loopback_http_sockets(bound_address, expected) -> None:
    listener = SimpleNamespace(sockets=[SimpleNamespace(getsockname=lambda: bound_address)])
    assert app_engine._loopback_http_origin([listener]) == expected


@pytest.fixture
def ready_pipe():
    reader, writer = os.pipe()
    try:
        yield reader, writer
    finally:
        os.close(reader)
        os.close(writer)


def test_ready_pipe_publishes_a_frame_per_generation(ready_pipe) -> None:
    reader, writer = ready_pipe
    app_engine.protect_ready_fd(writer)
    with pytest.raises(ValueError, match="pipe writer"):
        app_engine.protect_ready_fd(reader)
    app_engine.publish_tls_endpoint(writer, "first", app_engine.LocalTLSEndpoint(8444, "a" * 64))
    app_engine.publish_tls_endpoint(writer, "second", app_engine.LocalTLSEndpoint(8445, "b" * 64))

    frames = [json.loads(line) for line in os.read(reader, 1024).splitlines()]
    assert frames == [
        {"pid": os.getpid(), "startup_id": "first", "tls_port": 8444, "tls_cert_sha256": "a" * 64},
        {"pid": os.getpid(), "startup_id": "second", "tls_port": 8445, "tls_cert_sha256": "b" * 64},
    ]


def test_ready_fd_is_inherited_only_on_engine_exec(ready_pipe) -> None:
    _, writer = ready_pipe
    os.set_inheritable(writer, True)
    app_engine.protect_ready_fd(writer)
    assert not os.get_inheritable(writer)
    normal_child = subprocess.run(
        [sys.executable, "-c", f"import os; os.fstat({writer})"],
        capture_output=True, close_fds=False,
    )
    assert normal_child.returncode != 0

    def failed_exec(executable, argv):
        assert os.get_inheritable(writer)
        assert executable == sys.executable
        assert argv == [sys.executable]
        raise OSError("exec failed")

    with pytest.raises(OSError, match="exec failed"):
        app_engine.exec_with_ready_fd(writer, sys.executable, [sys.executable], failed_exec)
    assert not os.get_inheritable(writer)


@pytest.mark.asyncio
async def test_app_engine_keeps_the_saved_tls_port_on_bind_failure() -> None:
    import asyncio
    import errno
    import socket

    import uvicorn
    from starlette.applications import Starlette

    with socket.socket() as occupied:
        occupied.bind(("127.0.0.1", 0))
        occupied.listen()
        port = occupied.getsockname()[1]
        app = Starlette()
        published = []
        server = app_engine.AppEngineServer(
            uvicorn.Config(app, host="127.0.0.1", port=0, lifespan="on"),
            app,
            published.append,
            preferred_port=port,
        )

        with pytest.raises(app_engine.LocalTLSPortInUse, match=f"HTTPS port {port} is in use") as failure:
            await asyncio.wait_for(server.serve(), 3)

        assert isinstance(failure.value.__cause__, OSError)
        assert failure.value.__cause__.errno == errno.EADDRINUSE
        assert not published
        assert all(not listener.is_serving() for listener in server.servers)


# --- the parent watchdog -------------------------------------------------------


@pytest.mark.skipif(sys.platform == "win32", reason="no kqueue on Windows")
def test_watch_parent_calls_back_at_once_for_init() -> None:
    fired: list[int] = []

    thread = app_engine.watch_parent(lambda: fired.append(1), ppid=1)
    thread.join(timeout=5)

    assert fired == [1]


@pytest.mark.skipif(sys.platform != "darwin", reason="the watchdog needs select.kqueue (macOS)")
def test_watch_parent_calls_back_at_once_when_the_parent_is_already_gone() -> None:
    gone = subprocess.Popen([sys.executable, "-c", "pass"])
    gone.wait()

    fired: list[int] = []

    thread = app_engine.watch_parent(lambda: fired.append(1), ppid=gone.pid)
    thread.join(timeout=5)

    assert fired == [1]


@pytest.mark.skipif(sys.platform != "darwin", reason="kqueue EVFILT_PROC is macOS-only")
def test_watch_parent_fires_when_the_watched_parent_dies(tmp_path: Path) -> None:
    """The app is killed while the engine keeps running; the engine must notice.

    The real shape, small: the grandchild here is the engine running
    ``watch_parent`` against its own parent (default ``os.getppid()``); killing
    the middle process is killing the app. The ``registered`` marker proves the
    kqueue filter is in place *before* the watched pid dies — without it, a
    kill that lands too early leaves the grandchild to the ``ESRCH`` branch
    and the blocking ``NOTE_EXIT`` wait would never be exercised.
    """
    repo = str(Path(app_engine.__file__).resolve().parents[1])
    grandchild = tmp_path / "grandchild.py"
    grandchild.write_text(
        textwrap.dedent(
            """
            import sys
            import time
            from pathlib import Path

            from ciao.app_engine import watch_parent


            def on_parent_exit() -> None:
                Path(sys.argv[1]).write_text("fired", encoding="utf-8")


            def on_registered() -> None:
                Path(sys.argv[2]).write_text("registered", encoding="utf-8")


            watch_parent(on_parent_exit, on_registered=on_registered)
            time.sleep(30)
            """
        ),
        encoding="utf-8",
    )
    child = tmp_path / "child.py"
    child.write_text(
        textwrap.dedent(
            """
            import json
            import os
            import subprocess
            import sys
            import time

            repo, grandchild, registered, marker = sys.argv[1:5]
            env = dict(os.environ)
            env["PYTHONPATH"] = repo + os.pathsep + env.get("PYTHONPATH", "")
            process = subprocess.Popen(
                [sys.executable, grandchild, marker, registered], env=env
            )
            print(json.dumps({"grandchild": process.pid}), flush=True)
            time.sleep(30)
            """
        ),
        encoding="utf-8",
    )
    registered = tmp_path / "watch-registered"
    marker = tmp_path / "callback-fired"
    env = dict(os.environ)
    env["PYTHONPATH"] = repo + os.pathsep + env.get("PYTHONPATH", "")
    middle = subprocess.Popen(
        [sys.executable, str(child), repo, str(grandchild), str(registered), str(marker)],
        stdout=subprocess.PIPE,
        env=env,
    )

    def _kill(pid: int) -> None:
        try:
            os.kill(pid, 9)
        except ProcessLookupError:
            pass

    try:
        grandchild_pid = int(
            json.loads((middle.stdout or b"").readline().decode())["grandchild"]
        )
        # Wait until the grandchild's kqueue filter is actually registered;
        # killing before that would prove nothing about the blocking wait.
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not registered.exists():
            time.sleep(0.05)
        assert registered.exists(), "the grandchild never registered its watch"
        _kill(middle.pid)
        middle.wait(timeout=5)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not marker.exists():
            time.sleep(0.05)
        assert marker.exists(), "the engine never learned its parent died"
    finally:
        try:
            _kill(middle.pid)
        except ValueError:  # pragma: no cover — middle.pid is always an int
            pass
        if "grandchild_pid" in locals():
            _kill(grandchild_pid)
        if middle.stdout is not None:
            middle.stdout.close()


# --- the run command wiring -----------------------------------------------------


def test_app_engine_flag_is_hidden_and_parses() -> None:
    from ciao import cli

    args = cli.build_parser().parse_args(["run", "--app-engine"])
    assert args.app_engine is True
    assert cli.build_parser().parse_args(["run"]).app_engine is False


def test_app_engine_refused_outside_the_bundle(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Only the engine inside Ciaobot.app may run in app mode."""
    from ciao import cli, package_version

    monkeypatch.setattr(package_version, "running_from_app_bundle", lambda: False)
    dispatched: list[dict[str, object]] = []
    monkeypatch.setattr(
        cli, "_run_server", lambda **kwargs: dispatched.append(kwargs) or 0
    )

    assert cli.main(["run", "--app-engine"]) == 2

    assert dispatched == []
    assert "Ciaobot.app" in capsys.readouterr().err


def test_app_engine_dispatch_carries_the_app_engine_kwarg(
    monkeypatch: pytest.MonkeyPatch, ready_pipe,
) -> None:
    from ciao import cli, package_version

    monkeypatch.setattr(package_version, "running_from_app_bundle", lambda: True)
    dispatched: list[dict[str, object]] = []
    monkeypatch.setattr(
        cli, "_run_server", lambda **kwargs: dispatched.append(kwargs) or 0
    )

    _, writer = ready_pipe
    assert cli.main(["run", "--app-engine", "--app-engine-ready-fd", str(writer)]) == 0

    assert dispatched == [{
        "supervised": False, "app_engine": True, "app_engine_port": None,
        "app_engine_ready_fd": writer,
    }]


# --- setup under the app ---------------------------------------------------------


def test_setup_in_app_mode_writes_the_pointer_and_no_plist(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The Mac app owns this engine, so setup must not plant a LaunchAgent."""
    from ciao import app_engine, package_version

    monkeypatch.setattr(package_version, "running_from_app_bundle", lambda: True)
    launch_agents = tmp_path / "LaunchAgents"
    workspace = tmp_path / "workspace"

    written = setup_workspace(
        workspace, auth_token="t", launch_agents_dir=launch_agents, port=8443
    )

    assert not list(launch_agents.glob("*.plist"))
    pointer = app_engine.read_pointer()
    assert pointer is not None
    assert pointer.workspace == workspace.resolve()
    assert pointer.runtime_root == (workspace / ".runtime").resolve()
    assert app_engine.state_dir() / "workspace.json" in written


def test_setup_outside_the_app_still_writes_the_plist(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from ciao import package_version
    from ciao.cli import setup_workspace

    monkeypatch.setattr(package_version, "running_from_app_bundle", lambda: False)
    launch_agents = tmp_path / "LaunchAgents"
    workspace = tmp_path / "workspace"

    setup_workspace(
        workspace, auth_token="t", launch_agents_dir=launch_agents, port=8443
    )

    assert list(launch_agents.glob("*.plist"))


# --- the server entry wiring ------------------------------------------------------


def _recording_config(tmp_path: Path) -> SimpleNamespace:
    return SimpleNamespace(
        state_path=tmp_path / "runtime" / "state.json",
        workspace_root=tmp_path / "workspace",
        pwa_port=8443,
        bootstrap_mode=False,
        _workspace_registry_changed=False,
        _workspace_registry_bytes=None,
        import_legacy_workspaces_env=lambda: None,
    )


class _RecordingLock:
    def __init__(self, *args: object, **kwargs: object) -> None:
        self.startup_id = "startup-1"

    def __enter__(self) -> "_RecordingLock":
        return self

    def __exit__(self, *args: object) -> None:
        return None


def test_async_main_publishes_the_ready_record_in_app_mode(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The app's readiness proof: pid, port, startup_id and workspace, under
    the lock, before the server starts serving."""
    import asyncio

    from ciao import app_engine
    from ciao import main as ciao_main

    config = _recording_config(tmp_path)
    seen: list[str] = []

    async def run_server_locked(_config: object, **kwargs: object) -> int:
        seen.append("run")
        return 0

    watched: list[bool] = []
    monkeypatch.setattr(ciao_main.CiaoConfig, "from_env", lambda **_: config)
    monkeypatch.setattr("ciao.instance_lock.WorkspaceInstanceLock", _RecordingLock)
    monkeypatch.setattr(ciao_main, "_run_server_locked", run_server_locked)
    monkeypatch.setattr(
        app_engine, "watch_parent", lambda _cb: watched.append(True) or None
    )

    assert asyncio.run(ciao_main._async_main(app_engine=True)) == 0

    record = json.loads(
        (app_engine.state_dir() / "ready.json").read_text(encoding="utf-8")
    )
    assert record == {
        "schema": 1,
        "pid": os.getpid(),
        "port": 8443,
        "startup_id": "startup-1",
        "workspace": str((tmp_path / "workspace").resolve()),
        "bootstrap": False,
    }
    assert watched == [True]
    assert seen == ["run"]


def test_async_main_writes_no_ready_record_outside_app_mode(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The legacy launchd run keeps its exact behaviour: no app files at all."""
    import asyncio

    from ciao import app_engine
    from ciao import main as ciao_main

    config = _recording_config(tmp_path)

    async def run_server_locked(_config: object, **kwargs: object) -> int:
        return 0

    monkeypatch.setattr(ciao_main.CiaoConfig, "from_env", lambda **_: config)
    monkeypatch.setattr("ciao.instance_lock.WorkspaceInstanceLock", _RecordingLock)
    monkeypatch.setattr(ciao_main, "_run_server_locked", run_server_locked)

    assert asyncio.run(ciao_main._async_main()) == 0

    assert not (app_engine.state_dir() / "ready.json").exists()


# --- the app engine's port, advice and bootstrap bind (#3277) -------------------


def test_port_flag_is_hidden_and_parses() -> None:
    from ciao import cli

    assert cli.build_parser().parse_args(["run", "--app-engine", "--port", "9100"]).port == 9100
    assert cli.build_parser().parse_args(["run"]).port is None
    help_text = cli.build_parser()._subparsers._group_actions[0].choices["run"].format_help()  # type: ignore[union-attr]
    assert "--port" not in help_text


def test_port_dispatch_carries_the_port(monkeypatch: pytest.MonkeyPatch, ready_pipe) -> None:
    from ciao import cli, package_version

    monkeypatch.setattr(package_version, "running_from_app_bundle", lambda: True)
    dispatched: list[dict[str, object]] = []
    monkeypatch.setattr(cli, "_run_server", lambda **kwargs: dispatched.append(kwargs) or 0)

    _, writer = ready_pipe
    assert cli.main(["run", "--app-engine", "--port", "9100", "--app-engine-ready-fd", str(writer)]) == 0

    assert dispatched == [{
        "supervised": False, "app_engine": True, "app_engine_port": 9100,
        "app_engine_ready_fd": writer,
    }]


def test_port_is_refused_without_app_engine(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from ciao import cli, package_version

    monkeypatch.setattr(package_version, "running_from_app_bundle", lambda: True)
    dispatched: list[dict[str, object]] = []
    monkeypatch.setattr(cli, "_run_server", lambda **kwargs: dispatched.append(kwargs) or 0)

    assert cli.main(["run", "--port", "9100"]) == 2

    assert dispatched == []
    assert "--app-engine" in capsys.readouterr().err


@pytest.mark.parametrize("bad", ["1023", "0", "65536", "-5"])
def test_port_outside_1024_65535_is_refused(
    bad: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from ciao import cli, package_version

    monkeypatch.setattr(package_version, "running_from_app_bundle", lambda: True)
    dispatched: list[dict[str, object]] = []
    monkeypatch.setattr(cli, "_run_server", lambda **kwargs: dispatched.append(kwargs) or 0)

    assert cli.main(["run", "--app-engine", f"--port={bad}"]) == 2

    assert dispatched == []
    assert "1024" in capsys.readouterr().err


def test_run_server_hands_the_port_to_the_server_main(monkeypatch: pytest.MonkeyPatch) -> None:
    from ciao import cli
    from ciao import main as ciao_main

    seen: list[dict[str, object]] = []
    monkeypatch.setattr(ciao_main, "main", lambda **kw: seen.append(kw))

    cli._run_server(app_engine=True, app_engine_port=9100)
    cli._run_server(app_engine=True)

    assert seen == [
        {"supervised": False, "app_engine": True, "app_engine_port": 9100, "app_engine_ready_fd": None},
        {"supervised": False, "app_engine": True, "app_engine_ready_fd": None},
    ]


def test_the_ready_record_and_the_lock_carry_the_overridden_port(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import asyncio

    from ciao import app_engine
    from ciao import main as ciao_main

    config = _recording_config(tmp_path)
    lock_ports: list[object] = []

    class _Lock(_RecordingLock):
        def __init__(self, *args: object, **kwargs: object) -> None:
            super().__init__()
            lock_ports.append(kwargs.get("port"))

    async def run_server_locked(_config: object, **kwargs: object) -> int:
        return 0

    monkeypatch.setattr(ciao_main.CiaoConfig, "from_env", lambda **_: config)
    monkeypatch.setattr("ciao.instance_lock.WorkspaceInstanceLock", _Lock)
    monkeypatch.setattr(ciao_main, "_run_server_locked", run_server_locked)
    monkeypatch.setattr(app_engine, "watch_parent", lambda _cb: None)

    assert asyncio.run(ciao_main._async_main(app_engine=True, app_engine_port=9100)) == 0

    record = json.loads((app_engine.state_dir() / "ready.json").read_text(encoding="utf-8"))
    assert record["port"] == 9100
    assert config.pwa_port == 9100
    assert lock_ports == [9100]


def test_the_port_advice_in_app_mode_does_not_mention_pwa_port(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from ciao import package_version
    from ciao.port_in_use import port_in_use_message

    monkeypatch.setattr(package_version, "running_from_app_bundle", lambda: True)
    message = port_in_use_message(8443, tmp_path)

    assert "8443" in message
    assert "PWA_PORT" not in message
    assert ".env" not in message
    assert "Try Again" in message

    monkeypatch.setattr(package_version, "running_from_app_bundle", lambda: False)
    assert "PWA_PORT" in port_in_use_message(8443, tmp_path)


def _settings_with_host(tmp_path: Path, host: str) -> "object":
    from ciao.app_settings import AppSettingsStore

    path = tmp_path / "app_settings.json"
    path.write_text(json.dumps({"pwa_host": host}), encoding="utf-8")
    return AppSettingsStore(path)


@pytest.mark.parametrize(
    ("bootstrap", "app_engine", "expected"),
    [
        pytest.param(True, True, "127.0.0.1", id="app-bootstrap-is-loopback"),
        pytest.param(False, True, "0.0.0.0", id="configured-app-uses-the-configured-host"),
        pytest.param(True, False, "0.0.0.0", id="not-the-app-engine-is-untouched"),
    ],
)
def test_app_engine_bootstrap_binds_loopback(
    bootstrap: bool, app_engine: bool, expected: str, tmp_path: Path
) -> None:
    from ciao import main as ciao_main

    config = SimpleNamespace(pwa_host="", bootstrap_mode=bootstrap)
    store = _settings_with_host(tmp_path, "0.0.0.0")
    store.apply_to_config(config)  # type: ignore[attr-defined]
    assert config.pwa_host == "0.0.0.0"

    ciao_main._pin_app_engine_bootstrap_host(config, app_engine=app_engine)

    assert config.pwa_host == expected


def test_the_server_applies_the_bootstrap_pin_after_the_settings_overlay() -> None:
    """The pin has to run in `_run_server_locked`, after `apply_to_config`
    (which would otherwise set the stored host), and the app-engine path has
    to hand the flag down."""
    import inspect

    from ciao import main as ciao_main

    source = inspect.getsource(ciao_main._run_server_locked)
    assert source.index("app_settings.apply_to_config(config)") < source.index(
        "_pin_app_engine_bootstrap_host(config, app_engine=app_engine)"
    )
    assert "app_engine=True," in inspect.getsource(ciao_main._async_main)
