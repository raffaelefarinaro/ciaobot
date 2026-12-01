#!/usr/bin/env python3
"""Disposable packaged-candidate supervisor and fail-closed evidence predicates."""

import argparse
import contextlib
import hashlib
import http.client
import http.cookies
import http.cookiejar
import io
import json
import os
import pwd
import re
import select
import signal
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path


def validate_scratch_root(root):
    """Only a not-yet-created direct child of the system temp root is eligible."""
    if root is None:
        raise ValueError("scratch root is required")
    root = Path(root)
    temp = Path(tempfile.gettempdir()).resolve()
    if not root.is_absolute() or root.parent.resolve() != temp:
        raise ValueError("scratch root must be a direct child of the system temp directory")
    if root.exists() or root.is_symlink():
        raise ValueError("scratch root already exists")
    return root


def scratch_environment(root, original):
    """Do not inherit credentials, live Ciao paths, or Python injection variables."""
    env = {key: original[key] for key in ("PATH", "LANG", "LC_ALL", "TZ") if key in original}
    env.update(HOME=str(root / "home"), CIAO_RUNTIME_ROOT=str(root / "workspace" / ".runtime"),
               CIAO_MEMORY_DIR=str(root / "memory"), CIAO_LAUNCH_AGENTS_DIR=str(root / "LaunchAgents"),
               PYTHONDONTWRITEBYTECODE="1")
    return env


def validate_limits(port, seconds):
    if not 1 <= port <= 65535 or not 1 <= seconds <= 3600:
        raise ValueError("port must be 1..65535 and lifetime 1..3600 seconds")


def verify_import_path(engine, imported):
    if not Path(imported).resolve().is_relative_to(Path(engine).resolve() / "lib"):
        raise ValueError("ciao import is not from the candidate engine")


def validate_provider_paths(paths):
    for path in paths:
        if not Path(path).is_absolute() or not Path(path).is_dir() or os.pathsep in path:
            raise ValueError("provider PATH entries must be existing absolute directories")
    return paths


def candidate_bootstrap(home, user, listener_fd=None):
    code = "import sys\n"
    if home is not None:
        code += f"""
from ciao.providers.acp.agents import ClaudeAcpProvider, CodexAcpProvider
claude_spawn = ClaudeAcpProvider.spawn_env.__func__
codex_spawn = CodexAcpProvider.spawn_env.__func__
ClaudeAcpProvider.spawn_env = classmethod(lambda cls: {{**claude_spawn(cls), "HOME": {home!r}, "USER": {user!r}}})
CodexAcpProvider.spawn_env = classmethod(lambda cls: {{**codex_spawn(cls), "HOME": {home!r}}})
original_meta = ClaudeAcpProvider.session_meta
def strict_meta(self, request):
    meta = original_meta(self, request)
    meta["claudeCode"]["options"].update({{"settingSources": [], "strictMcpConfig": True}})
    return meta
ClaudeAcpProvider.session_meta = strict_meta
"""
    if listener_fd is not None:
        code += f"""
import ciao.main as candidate
original_kwargs = candidate._uvicorn_config_kwargs
def listener_kwargs(config):
    kwargs = original_kwargs(config)
    import os, socket
    with socket.socket(fileno=os.dup({listener_fd})) as reserved:
        address = reserved.getsockname()
        socket_type = reserved.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE)
    if kwargs.get("host") != "127.0.0.1" or address != ("127.0.0.1", kwargs.get("port")) or socket_type != socket.SOCK_STREAM:
        raise RuntimeError("candidate listener must be loopback")
    kwargs["fd"] = {listener_fd}
    return kwargs
candidate._uvicorn_config_kwargs = listener_kwargs
candidate._bind_or_fail = lambda *args, **kwargs: None
"""
    return code + "sys.argv=['ciao','run']\nfrom ciao.main import main\nmain(managed_mcp_candidate=True)\n"


def package_fingerprint(engine):
    package = engine / "lib/python3.12/site-packages/ciao"
    if not package.is_dir():
        raise ValueError("packaged ciao module not found")
    digest = hashlib.sha256()
    for path in sorted(package.rglob("*.py")):
        if path.is_symlink():
            raise ValueError("symlink in packaged ciao source")
        digest.update(path.relative_to(package).as_posix().encode() + b"\0")
        digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def verify_package_provenance(engine, candidate_sha):
    path = engine / "provenance.json"
    if (not re.fullmatch(r"[0-9a-f]{40}", candidate_sha or "") or path.is_symlink()
            or not path.is_file() or path.stat().st_size > 1024 * 1024):
        raise ValueError("invalid package provenance")
    try:
        metadata = json.loads(path.read_text(encoding="utf-8"))
        commit = metadata["source"]["commit"]
    except (ValueError, KeyError, TypeError):
        raise ValueError("invalid package provenance") from None
    if commit != candidate_sha:
        raise ValueError("package source commit mismatch")
    return commit


def capture_checkpoint(readback, provider, chat, action_id, starting_turns):
    if ((action_id is not None and not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", action_id))
            or type(starting_turns) is not int or starting_turns < 0
            or str(readback.get("chat_id")) != chat or readback.get("provider") != provider
            or readback.get("user_turn_count") != starting_turns):
        raise ValueError("browser checkpoint does not match readback")
    actions = readback.get("actions")
    if not isinstance(actions, list):
        raise ValueError("actions unavailable")
    matches = [a for a in actions if isinstance(a, dict) and a.get("id") == action_id
               and a.get("kind") == "request_input" and a.get("state") == "open"]
    if action_id is not None and len(matches) != 1:
        raise ValueError("pending action not found")
    session = readback.get("session_id")
    return {"provider": provider, "chat_id": chat, "action_id": action_id,
            "starting_turn_count": starting_turns,
            "session_id": session if isinstance(session, str) and session else None}


def compare_checkpoint(checkpoint, final, provider, chat, expected_turns):
    if (checkpoint.get("provider") != provider or checkpoint.get("chat_id") != chat
            or str(final.get("chat_id")) != chat or final.get("provider") != provider
            or (checkpoint.get("action_id") is not None
                and not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", str(checkpoint["action_id"])))
            or type(checkpoint.get("starting_turn_count")) is not int
            or checkpoint["starting_turn_count"] < 0 or not isinstance(final.get("actions"), list)
            or type(final.get("user_turn_count")) is not int):
        raise ValueError("invalid checkpoint or final readback")
    turns = final["user_turn_count"]
    before_session, after_session = checkpoint.get("session_id"), final.get("session_id")
    same_session = (before_session == after_session
                    if isinstance(before_session, str) and before_session
                    and isinstance(after_session, str) and after_session else None)
    return {"starting_turn_count": checkpoint["starting_turn_count"],
             "turn_delta": turns - checkpoint["starting_turn_count"],
             "same_native_session": same_session,
             "pending_action_removed": (not any(
                 isinstance(a, dict) and a.get("id") == checkpoint["action_id"]
                 for a in final["actions"]) if checkpoint.get("action_id") is not None else None),
            "expected_turn_count_matches": turns == expected_turns}


def scratch_filename(name):
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", name) or name in (".", ".."):
        raise ValueError("invalid scratch filename")
    return name


def active_manifest(root):
    if (root.is_symlink() or root.parent.resolve() != Path(tempfile.gettempdir()).resolve()
            or not (root / "acceptance-owner").is_file() or (root / "stopped").exists()):
        raise ValueError("scratch supervisor is not active")
    path = root / "acceptance-manifest.json"
    if path.is_symlink() or path.stat().st_size > 4096:
        raise ValueError("invalid manifest")
    manifest = json.loads(path.read_text(encoding="utf-8"))
    if (type(manifest["port"]) is not int
            or not re.fullmatch(r"[0-9a-f]{64}", manifest["package_ciao_sha256"])
            or not re.fullmatch(r"[0-9a-f]{40}", manifest["candidate_sha"])
            or manifest["source_commit_metadata_match"] is not True):
        raise ValueError("invalid provenance")
    validate_limits(manifest["port"], 1)
    return manifest


def summarize_evidence(engine, trace, provider, chat, operation, readback, outcome, expected_turns):
    selected = [r for r in engine if r.get("surface") == "mcp"
                and r.get("provider") == provider and str(r.get("chat_id")) == chat
                and r.get("tool") == operation]
    matched = [r for r in selected if isinstance(r.get("token_id"), str) and r["token_id"]]
    tokens = {r["token_id"] for r in matched}
    cli_count = sum(r.get("surface") == "cli" for r in engine)
    trace_cli = sum(r.get("control_surface") == "cli" for r in trace)
    events = [r for r in trace if r.get("provider") == provider
              and str(r.get("chat_id")) == chat and r.get("control_surface") == "mcp"]
    actions = readback.get("actions")
    turns = readback.get("user_turn_count")
    open_count = (sum(a.get("kind") == "request_input" and a.get("state") == "open"
                      for a in actions if isinstance(a, dict)) if isinstance(actions, list) else None)
    return {
        "provider": provider, "operation": operation,
        "engine_mcp_count": len(matched),
        "engine_mcp_ok_count": sum(r.get("status") == "ok" for r in matched),
        "engine_cli_count": cli_count, "provider_cli_event_count": trace_cli,
        "token_correlation": ("single_nonempty_token" if len(tokens) == 1 and len(selected) == len(matched)
                              else "incomplete"),
        "provider_mcp_event_count": len(events) if provider != "opencode" else None,
        "readback": {"requested_outcome": outcome, "open_question_count": open_count,
                     "observed_turn_count": turns if type(turns) is int else None,
                     "expected_turn_count_matches": type(turns) is int and turns == expected_turns},
        "verdict": "fail" if cli_count or trace_cli else "blocked",
        "limitations": ["token issuance and turn provenance not independently verified",
                        "answer versus dismissal requires separate browser evidence",
                        "provider event is not correlated to operation by title",
                        "OpenCode provider event name cannot certify tool identity",
                        "plan and unattended policy cases not certified"],
    }


def read_jsonl(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 16 * 1024 * 1024:
        raise ValueError("telemetry unavailable or too large")
    rows = []
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            row = json.loads(line)
            if not isinstance(row, dict):
                raise ValueError("invalid telemetry")
            rows.append(row)
    return rows


@contextlib.contextmanager
def scratch_cwd(root):
    """Use a short Unix-socket path even under macOS's long temporary directory."""
    previous = os.open(".", os.O_RDONLY)
    try:
        os.chdir(root)
        yield
    finally:
        os.fchdir(previous)
        os.close(previous)


def signed_chat_readback(root, port, chat):
    """Ask the listener-owning supervisor to perform readback, never connect to TCP here."""
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", chat):
        raise ValueError("invalid chat id")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(15)
        with scratch_cwd(root):
            client.connect("readback.sock")
        client.sendall((json.dumps({"chat": chat, "port": port}) + "\n").encode())
        with client.makefile("rb") as stream:
            data = stream.readline(1024 * 1024 + 1)
    if len(data) > 1024 * 1024 or not data.endswith(b"\n"):
        raise ValueError("invalid supervisor response")
    result = json.loads(data)
    if not isinstance(result, dict) or str(result.get("chat_id")) != chat:
        raise ValueError("supervisor readback unavailable")
    return result


def supervisor_active(root):
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(2)
            with scratch_cwd(root):
                client.connect("readback.sock")
            client.sendall(b'{"ping": true}\n')
            return client.recv(64) == b'{"active":true}\n'
    except OSError:
        return False


def startup_state(root, worker):
    def terminal():
        return worker.poll() is not None or (root / "stopped").exists() or (root / "stop").exists()
    if terminal():
        return "failed"
    if (root / "ready").is_file() and supervisor_active(root):
        return "failed" if terminal() else "ready"
    return "failed" if terminal() else "pending"


def _signed_chat_readback(root, port, chat):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", chat):
        raise ValueError("invalid chat id")
    env_path = root / "workspace/.env"
    if env_path.is_symlink() or not env_path.is_file():
        raise ValueError("private sign-in file unavailable")
    values = {}
    for line in env_path.read_text(encoding="utf-8").splitlines():
        key, sep, value = line.partition("=")
        if sep and key == "PWA_AUTH_TOKEN":
            values[key] = value.strip().strip("\"'")
    token = values.get("PWA_AUTH_TOKEN")
    if not token:
        raise ValueError("private sign-in token unavailable")
    base = f"http://127.0.0.1:{port}"
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()), NoRedirect())
    request = urllib.request.Request(base + "/api/auth", data=json.dumps({"token": token}).encode(),
                                     headers={"Origin": base, "Content-Type": "application/json"})
    with opener.open(request, timeout=5) as response:
        if response.status != 200:
            raise ValueError("sign-in failed")
    with opener.open(base + "/api/chats/" + chat, timeout=5) as response:
        data = response.read(1024 * 1024 + 1)
    if len(data) > 1024 * 1024:
        raise ValueError("chat readback too large")
    result = json.loads(data)
    if not isinstance(result, dict) or str(result.get("chat_id")) != chat:
        raise ValueError("chat readback mismatch")
    return result


def prepare(root, engine, port, lifetime):
    validate_limits(port, lifetime)
    root = validate_scratch_root(root)
    engine = Path(engine).resolve(strict=True)
    launcher = engine / "bin" / "ciao"
    python = engine / "bin" / "python3.12"
    if not launcher.is_file() or not python.is_file():
        raise ValueError("candidate engine is incomplete")
    root.mkdir(mode=0o700)
    for name in ("home", "workspace", "memory", "LaunchAgents"):
        (root / name).mkdir(mode=0o700)
    env = scratch_environment(root, os.environ)
    env["SSL_CERT_FILE"] = str(engine / "lib/python3.12/site-packages/certifi/cacert.pem")
    imported = subprocess.run([str(python), "-I", "-B", "-c", "import ciao; print(ciao.__file__)"],
                              env=env, cwd=root, capture_output=True, text=True, timeout=30, check=True)
    verify_import_path(engine, imported.stdout.strip())
    with (root / "setup.log").open("w", encoding="utf-8") as log:
        subprocess.run([str(launcher), "setup", "--workspace", str(root / "workspace"),
                        "--port", str(port), "--launch-agents-dir", str(root / "LaunchAgents")],
                       cwd=root, env=env, stdout=log, stderr=subprocess.STDOUT,
                       timeout=120, check=True)
    settings_path = root / "workspace/.runtime/app_settings.json"
    settings = json.loads(settings_path.read_text())
    settings["pwa_host"] = "127.0.0.1"
    settings_path.write_text(json.dumps(settings), encoding="utf-8")
    env_file = root / "workspace/.env"
    if not env_file.is_file() or env_file.is_symlink():
        raise ValueError("setup did not create a private sign-in env file")
    env_file.chmod(0o600)
    return env


def reserve_listener(port):
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        listener.bind(("127.0.0.1", port))
        listener.listen(128)
        return listener
    except BaseException:
        listener.close()
        raise


def verify_normal_package(app, candidate_sha):
    """Verify the intact app seal; a seal is not a signer attestation."""
    app = Path(app)
    if app.is_symlink() or app.resolve() != app or app.suffix != ".app" or not app.is_dir():
        raise ValueError("normal mode requires an intact, canonical app bundle")
    engine = app / "Contents/Resources/engine"
    if engine.resolve() != engine:
        raise ValueError("engine path is not canonical")
    subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(app)],
                   capture_output=True, timeout=600, check=True)
    checker = Path(__file__).resolve().parents[1] / "mac/scripts/engine_sign.py"
    subprocess.run([sys.executable, "-I", "-S", str(checker), "check", str(engine)],
                   capture_output=True, timeout=600, check=True)
    detail = subprocess.run(["/usr/bin/codesign", "-dv", str(app)],
                            capture_output=True, text=True, timeout=30, check=True)
    output = detail.stdout + detail.stderr
    tier = "ad-hoc" if "Signature=adhoc" in output else "signed-unattested"
    verify_package_provenance(engine, candidate_sha)
    return engine, tier


def normal_pointer(root):
    state = root / "home/Library/Application Support/Ciaobot/engine"
    state.mkdir(parents=True, mode=0o700, exist_ok=True)
    pointer = state / "workspace.json"
    payload = {"schema": 1, "workspace": str((root / "workspace").resolve()),
               "runtime_root": str((root / "workspace/.runtime").resolve())}
    fd = os.open(pointer, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as out:
        json.dump(payload, out)
    return state


def launch_normal(root, engine, port, env):
    reader, writer = os.pipe()
    try:
        with (root / "engine.log").open("w", encoding="utf-8") as log:
            child = subprocess.Popen(
                [str(engine / "bin/ciao"), "run", "--app-engine",
                 "--app-engine-ready-fd", str(writer)],
                cwd=root / "home", env=env, stdout=log, stderr=subprocess.STDOUT,
                start_new_session=True, pass_fds=(writer,))
    except BaseException:
        os.close(reader)
        raise
    finally:
        os.close(writer)
    return child, reader


@contextlib.contextmanager
def defer_normal_signals():
    """Record termination without interrupting spawn, ownership transfer or cleanup."""
    received = []
    previous = {}
    def record(signum, _frame):
        received.append(signum)
    try:
        for signum in (signal.SIGTERM, signal.SIGINT):
            previous[signum] = signal.signal(signum, record)
        yield received
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler)


def normal_pinned_status(port, pin):
    """Check the leaf before sending even the unauthenticated probe."""
    context = ssl._create_unverified_context()
    with socket.create_connection(("127.0.0.1", port), timeout=3) as raw:
        with context.wrap_socket(raw, server_hostname="127.0.0.1") as conn:
            if hashlib.sha256(conn.getpeercert(binary_form=True)).hexdigest() != pin:
                raise ValueError("TLS pin mismatch")
            conn.sendall(f"GET /api/startup-status HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n".encode())
            response = http.client.HTTPResponse(conn)
            response.begin()
            data = response.read(65537)
            if response.status != 200 or len(data) > 65536:
                raise ValueError("invalid startup response")
            return json.loads(data)


def verify_normal_identity(frame, record, status, pid, port, workspace):
    if (not isinstance(frame, dict) or not isinstance(record, dict) or not isinstance(status, dict)
            or type(pid) is not int or pid <= 1
            or type(frame.get("pid")) is not int or frame["pid"] != pid
            or not isinstance(frame.get("startup_id"), str) or not frame["startup_id"]
            or type(frame.get("tls_port")) is not int or not 1 <= frame["tls_port"] <= 65535
            or not isinstance(frame.get("tls_cert_sha256"), str)
            or not re.fullmatch(r"[0-9a-f]{64}", frame["tls_cert_sha256"])
            or type(record.get("schema")) is not int or record["schema"] != 1
            or type(record.get("pid")) is not int or record["pid"] != pid
            or type(record.get("port")) is not int or record["port"] != port
            or record.get("bootstrap") is not False
            or record.get("workspace") != str(workspace.resolve())
            or type(record.get("tls_port")) is not int or record["tls_port"] != frame["tls_port"]
            or record.get("startup_id") != frame["startup_id"]
            or type(status.get("pid")) is not int or status["pid"] != pid
            or status.get("startup_id") != frame["startup_id"]):
        raise ValueError("normal engine generation mismatch")


def normal_private_token(root):
    """Read only the scratch setup token from an owner-private regular file."""
    fd = os.open(root / "workspace/.env", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 65536):
            raise ValueError("scratch token file is not private")
        content = stream.read(65537).decode("utf-8")
    if len(content) > 65536:
        raise ValueError("scratch token file too large")
    values = [line.partition("=")[2] for line in content.splitlines()
              if line.partition("=")[0] == "PWA_AUTH_TOKEN" and "=" in line]
    if len(values) != 1 or not re.fullmatch(r"[A-Za-z0-9_-]{1,256}", values[0]):
        raise ValueError("scratch token unavailable")
    return values[0]


def normal_ready_record(state):
    fd = os.open(state / "ready.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 4096):
            raise ValueError("invalid ready record")
        data = stream.read(4097)
    if len(data) > 4096:
        raise ValueError("ready record too large")
    return json.loads(data)


def normal_pinned_request(port, pin, method, path, body=b"", cookie=None, before_send=None):
    """Fixed loopback requests, no redirects or proxy; check the leaf before sending."""
    fixed = {("GET", "/api/startup-status"), ("POST", "/api/auth"),
             ("GET", "/api/auth/check"), ("POST", "/api/projects")}
    dynamic = ((method == "POST" and re.fullmatch(r"/api/projects/[A-Za-z0-9_-]{1,128}/chats", path))
               or (method == "GET" and re.fullmatch(r"/api/chats/[A-Za-z0-9_-]{1,128}", path)))
    if (method, path) not in fixed and not dynamic:
        raise ValueError("unsupported normal QA request")
    if cookie is not None and not re.fullmatch(r"ciao_session=[A-Za-z0-9._-]{1,4096}", cookie):
        raise ValueError("invalid session cookie")
    deadline = time.monotonic() + 5
    context = ssl._create_unverified_context()
    with socket.create_connection(("127.0.0.1", port), timeout=3) as raw:
        with context.wrap_socket(raw, server_hostname="127.0.0.1") as conn:
            if hashlib.sha256(conn.getpeercert(binary_form=True)).hexdigest() != pin:
                raise ValueError("TLS pin mismatch")
            if before_send:
                before_send()
            origin = f"https://127.0.0.1:{port}"
            headers = [f"{method} {path} HTTP/1.1", f"Host: 127.0.0.1:{port}",
                       f"Origin: {origin}", "Connection: close"]
            if method == "POST":
                headers += ["Content-Type: application/json", f"Content-Length: {len(body)}"]
            if cookie is not None:
                headers.append(f"Cookie: {cookie}")
            conn.settimeout(max(0.001, deadline - time.monotonic()))
            conn.sendall(("\r\n".join(headers) + "\r\n\r\n").encode("ascii") + body)
            chunks = []
            size = 0
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise ValueError("normal QA request timed out")
                conn.settimeout(remaining)
                part = conn.recv(65536)
                if not part:
                    break
                size += len(part)
                if size > 1024 * 1024 + 65536:
                    raise ValueError("normal QA response too large")
                chunks.append(part)
    class MemorySocket:
        def makefile(self, *args, **kwargs):
            return io.BytesIO(b"".join(chunks))
    response = http.client.HTTPResponse(MemorySocket())
    response.begin()
    expected_status = 201 if path == "/api/projects" or (method == "POST" and dynamic) else 200
    if response.status != expected_status:
        raise ValueError("normal QA request refused")
    data = response.read(1024 * 1024 + 1)
    if len(data) > 1024 * 1024:
        raise ValueError("normal QA response too large")
    return json.loads(data), response.headers.get_all("Set-Cookie", [])


def normal_auth_check(root, state, child, frame, port, interrupted=None):
    """One-shot synthetic project/chat checkpoint; no provider is started."""
    token = normal_private_token(root)
    expected = hashlib.sha256(token.encode()).digest()
    def check_record():
        if interrupted or process_exited(child):
            raise ValueError("normal engine exited")
        record = normal_ready_record(state)
        verify_normal_identity(frame, record, {"pid": child.pid, "startup_id": frame["startup_id"]},
                               child.pid, port, root / "workspace")
        if hashlib.sha256(normal_private_token(root).encode()).digest() != expected:
            raise ValueError("scratch token changed")
    def checkpoint():
        check_record()
        status, _ = normal_pinned_request(frame["tls_port"], frame["tls_cert_sha256"],
                                           "GET", "/api/startup-status", before_send=check_record)
        record = normal_ready_record(state)
        verify_normal_identity(frame, record, status, child.pid, port, root / "workspace")
        check_record()
    checkpoint()
    result, cookies = normal_pinned_request(
        frame["tls_port"], frame["tls_cert_sha256"], "POST", "/api/auth",
        json.dumps({"token": token}).encode(), before_send=check_record)
    if result != {"ok": True} or len(cookies) != 1:
        raise ValueError("scratch sign-in failed")
    parsed = http.cookies.SimpleCookie()
    parsed.load(cookies[0])
    if (set(parsed) != {"ciao_session"} or not parsed["ciao_session"]["secure"]
            or not parsed["ciao_session"]["httponly"] or parsed["ciao_session"]["domain"]
            or parsed["ciao_session"]["path"] != "/"):
        raise ValueError("invalid scratch session")
    cookie = "ciao_session=" + parsed["ciao_session"].value
    checkpoint()
    result, _ = normal_pinned_request(frame["tls_port"], frame["tls_cert_sha256"],
                                      "GET", "/api/auth/check", cookie=cookie,
                                      before_send=check_record)
    if result != {"ok": True}:
        raise ValueError("scratch session check failed")
    def authenticated_request(method, path, body=b""):
        checkpoint()
        result, _ = normal_pinned_request(frame["tls_port"], frame["tls_cert_sha256"],
                                          method, path, body=body, cookie=cookie,
                                          before_send=check_record)
        check_record()
        return result
    project = authenticated_request("POST", "/api/projects",
                                    b'{"name":"Synthetic acceptance QA"}')
    project_id = project.get("project_id") if isinstance(project, dict) else None
    if not isinstance(project_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", project_id):
        raise ValueError("synthetic project unavailable")
    chat = authenticated_request("POST", f"/api/projects/{project_id}/chats",
                                 b'{"title":"Synthetic acceptance QA","provider":"codex"}')
    chat_id = chat.get("chat_id") if isinstance(chat, dict) else None
    if not isinstance(chat_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", chat_id):
        raise ValueError("synthetic chat unavailable")
    readback = authenticated_request("GET", f"/api/chats/{chat_id}")
    if not isinstance(readback, dict) or readback.get("project_id") != project_id:
        raise ValueError("synthetic project mismatch")
    checkpoint_data = capture_checkpoint(readback, "codex", chat_id, None, 0)
    if checkpoint_data["session_id"] is not None or readback["actions"]:
        raise ValueError("synthetic chat is not empty")


def normal_probe(root, app, port, lifetime, candidate_sha, authenticated=False):
    """Provider-free readiness only; no authenticated requests or acceptance claim."""
    validate_limits(port, lifetime)
    if port < 1024:
        raise ValueError("app engine port must be at least 1024")
    root = validate_scratch_root(root)
    engine, tier = verify_normal_package(app, candidate_sha)
    env = prepare(root, engine, port, lifetime)
    state = normal_pointer(root)
    with defer_normal_signals() as interrupted:
        if interrupted:
            raise ValueError("normal probe interrupted")
        child, reader = launch_normal(root, engine, port, env)
        try:
            deadline = time.monotonic() + min(lifetime, 90)
            frame_bytes = b""
            ready = False
            while not interrupted and time.monotonic() < deadline and not process_exited(child):
                readable, _, _ = select.select([reader], [], [], 0.2)
                if readable:
                    part = os.read(reader, 513 - len(frame_bytes))
                    if not part:
                        raise ValueError("readiness pipe closed")
                    frame_bytes += part
                    if len(frame_bytes) > 512:
                        raise ValueError("readiness frame too large")
                    if b"\n" in frame_bytes:
                        frame = json.loads(frame_bytes.split(b"\n", 1)[0])
                        if not isinstance(frame, dict):
                            raise ValueError("invalid readiness frame")
                        record = json.loads((state / "ready.json").read_text(encoding="utf-8"))
                        verify_normal_identity(frame, record, {"pid": child.pid,
                                               "startup_id": frame.get("startup_id")},
                                               child.pid, port, root / "workspace")
                        status = normal_pinned_status(frame["tls_port"], frame["tls_cert_sha256"])
                        verify_normal_identity(frame, record, status, child.pid, port, root / "workspace")
                        if process_exited(child):
                            raise ValueError("engine exited")
                        ready = True
                        break
            if interrupted or not ready:
                raise ValueError("normal engine readiness unavailable or interrupted")
            if authenticated:
                normal_auth_check(root, state, child, frame, port, interrupted)
                if interrupted:
                    raise ValueError("normal probe interrupted")
        finally:
            try:
                os.close(reader)
            finally:
                terminate_owned_group(child)
        if interrupted:
            raise ValueError("normal probe interrupted during cleanup")
        print(json.dumps({"result": "synthetic-chat-checkpoint" if authenticated else "readiness-only",
                          "candidate_sha": candidate_sha,
                          "signing_tier": tier, "signature_attested": False,
                          "provider_acceptance": "not tested"}))


def process_exited(child):
    """Observe exit without reaping: the leader's PID must remain reserved."""
    with contextlib.closing(select.kqueue()) as queue:
        event = select.kevent(child.pid, filter=select.KQ_FILTER_PROC,
                              flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                              fflags=select.KQ_NOTE_EXIT)
        try:
            return bool(queue.control([event], 1, 0))
        except ProcessLookupError:
            return True


def group_has_live_members(pgid):
    result = subprocess.run(["/bin/ps", "-axo", "pid=,pgid=,stat="],
                            capture_output=True, text=True, timeout=5, check=True)
    for line in result.stdout.splitlines():
        fields = line.split()
        if len(fields) != 3:
            raise RuntimeError("cannot verify process group")
        if int(fields[1]) == pgid and not fields[2].startswith("Z"):
            return True
    return False


def terminate_owned_group(child):
    """The unreaped session leader reserves the group ID throughout cleanup."""
    if child.pid <= 1 or child.pid == os.getpgrp():
        raise RuntimeError("invalid owned process group")
    for sig, wait in ((signal.SIGTERM, 10), (signal.SIGKILL, 5)):
        if group_has_live_members(child.pid):
            try:
                os.killpg(child.pid, sig)
            except ProcessLookupError:
                pass
        deadline = time.monotonic() + wait
        while group_has_live_members(child.pid) and time.monotonic() < deadline:
            time.sleep(0.1)
        if not group_has_live_members(child.pid):
            child.wait(timeout=5)
            return
    raise RuntimeError("owned process group still has live members")


def supervise(root, engine, port, lifetime, env, account=None, listener=None):
    """Keep the inherited listener reserved until the owned process group is gone."""
    python = engine / "bin/python3.12"
    if listener is None:
        raise ValueError("reserved listener required")
    cmd = [str(python), "-I", "-B", "-c",
           candidate_bootstrap(*(account or (None, None)), listener.fileno())]
    with (root / "engine.log").open("w", encoding="utf-8") as log:
        child = subprocess.Popen(cmd, cwd=root / "workspace", env=env, stdout=log,
                                 stderr=subprocess.STDOUT, start_new_session=True,
                                 pass_fds=(listener.fileno(),))
        deadline = time.monotonic() + lifetime
        ready = False
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as control:
                with scratch_cwd(root):
                    control.bind("readback.sock")
                os.chmod(root / "readback.sock", 0o600)
                control.listen(4)
                while not process_exited(child) and time.monotonic() < deadline and not (root / "stop").exists():
                    if not ready:
                        try:
                            with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=1) as response:
                                ready = response.status == 200 and not process_exited(child)
                        except (OSError, urllib.error.URLError):
                            pass
                        if ready:
                            (root / "ready").write_text("ready\n", encoding="utf-8")
                    readable, _, _ = select.select([control], [], [], 0.2)
                    if readable:
                        conn, _ = control.accept()
                        with conn:
                            conn.settimeout(2)
                            try:
                                with conn.makefile("rb") as stream:
                                    request = json.loads(stream.readline(4097))
                                if (not ready or process_exited(child)
                                        or (root / "stop").exists() or time.monotonic() >= deadline):
                                    raise ValueError("supervisor not active")
                                if request == {"ping": True}:
                                    conn.sendall(b'{"active":true}\n')
                                    continue
                                if request.get("port") != port:
                                    raise ValueError("port mismatch")
                                result = _signed_chat_readback(root, port, request["chat"])
                                conn.sendall(json.dumps(result).encode() + b"\n")
                            except (OSError, ValueError, KeyError, TypeError, urllib.error.URLError):
                                pass
        finally:
            (root / "ready").unlink(missing_ok=True)
            terminate_owned_group(child)
            (root / "stopped").write_text("stopped\n", encoding="utf-8")


def check_receipt(case):
    """Return pass only for independently corroborated, matching dispatch evidence."""
    required = ("provider", "chat_id", "token_id", "operation", "status",
                "error_code", "state_readback", "principal_verified",
                "provider_tool_event", "rows")
    if case.get("blocked") or any(key not in case for key in required):
        return "blocked"
    if not all(isinstance(case[k], str) and case[k] for k in
               ("provider", "chat_id", "token_id", "operation", "status")):
        return "blocked"
    if not isinstance(case["rows"], list) or not all(isinstance(row, dict) for row in case["rows"]):
        return "blocked"
    if not all(case[k] is True for k in
               ("state_readback", "principal_verified", "provider_tool_event")):
        return "fail"
    rows = case["rows"]
    if any(row.get("surface") == "cli" for row in rows):
        return "fail"
    matches = [row for row in rows if row.get("surface") == "mcp"
               and row.get("tool") == case["operation"]
               and row.get("chat_id") == case["chat_id"]
               and row.get("token_id") == case["token_id"]
               and row.get("provider") == case["provider"]]
    if (len(matches) != 1 or matches[0].get("status") != case["status"]
            or matches[0].get("error_code") != case["error_code"]):
        return "fail"
    if case.get("denial") is True and not (
        case["status"] == "error"
        and isinstance(case["error_code"], str) and bool(case["error_code"])
        and case.get("approval_evidence") is True
        and case.get("state_unchanged") is True
        and type(case.get("effect_count")) is int
        and case["effect_count"] == 0
    ):
        return "fail"
    if case.get("denial") is not True and case["operation"] == "task_create" and not (
        case["status"] == "ok" and type(case.get("effect_count")) is int
        and case["effect_count"] == 1
    ):
        return "fail"
    if case["operation"] == "chat_reload" and not (
        case["status"] == "ok" and case.get("same_native_session") is True
        and case.get("reload_effect_verified") is True
    ):
        return "fail"
    return "pass"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("normal-probe", help="provider-free normal packaged readiness probe")
    p.add_argument("--root", type=Path, required=True)
    p.add_argument("--app", type=Path, required=True)
    p.add_argument("--port", type=int, required=True)
    p.add_argument("--lifetime", type=int, default=90)
    p.add_argument("--candidate-sha", required=True)
    p.add_argument("--authenticated-check", action="store_true",
                   help="also create and read back a synthetic scratch project/chat")
    for name in ("start", "_worker"):
        p = sub.add_parser(name)
        p.add_argument("--root", type=Path, required=True)
        p.add_argument("--engine", type=Path, required=True)
        p.add_argument("--port", type=int, required=True)
        p.add_argument("--lifetime", type=int, default=900)
        p.add_argument("--use-current-provider-account", action="store_true")
        p.add_argument("--provider-path", action="append", default=[], metavar="ABS_DIR")
        p.add_argument("--candidate-sha", required=True, help="full commit matching packaged metadata")
    p = sub.add_parser("stop")
    p.add_argument("--root", type=Path, required=True)
    p = sub.add_parser("evidence")
    p.add_argument("--root", type=Path, required=True)
    p.add_argument("--provider", choices=("claude", "codex", "opencode"), required=True)
    p.add_argument("--chat", required=True)
    p.add_argument("--operation", choices=("request_input", "vault_search", "task_create", "chat_reload"),
                   required=True)
    p.add_argument("--outcome", choices=("open", "answer", "dismiss", "none"), required=True)
    p.add_argument("--expected-turns", type=int, required=True)
    p.add_argument("--output", default="receipt.json", help="new filename within scratch root")
    p.add_argument("--checkpoint", help="checkpoint filename within scratch root")
    p = sub.add_parser("checkpoint")
    p.add_argument("--root", type=Path, required=True)
    p.add_argument("--provider", choices=("claude", "codex", "opencode"), required=True)
    p.add_argument("--chat", required=True)
    p.add_argument("--action-id", help="open question action ID; omit for a session-only checkpoint")
    p.add_argument("--starting-turns", type=int, required=True)
    p.add_argument("--output", required=True, help="new private filename within scratch root")
    args = parser.parse_args()
    if args.command == "normal-probe":
        try:
            normal_probe(args.root, args.app, args.port, args.lifetime, args.candidate_sha,
                         authenticated=args.authenticated_check)
            return 0
        except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException,
                http.cookies.CookieError,
                subprocess.SubprocessError):
            print("Normal packaged readiness blocked; inspect private scratch logs.", file=sys.stderr)
            return 2
    if args.command == "checkpoint":
        try:
            manifest = active_manifest(args.root)
            readback = signed_chat_readback(args.root, manifest["port"], args.chat)
            checkpoint = capture_checkpoint(readback, args.provider, args.chat,
                                            args.action_id, args.starting_turns)
            checkpoint["candidate_sha"] = manifest["candidate_sha"]
            target = args.root / scratch_filename(args.output)
            fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as out:
                json.dump(checkpoint, out)
            print("Browser checkpoint matched signed readback; private checkpoint saved.")
            return 0
        except (OSError, ValueError, KeyError, TypeError, urllib.error.URLError):
            print("Checkpoint blocked: invalid observation or signed readback unavailable.", file=sys.stderr)
            return 2
    if args.command == "evidence":
        try:
            root = args.root
            if args.expected_turns < 0:
                raise ValueError("invalid evidence arguments")
            scratch_filename(args.output)
            manifest = active_manifest(root)
            port = manifest["port"]
            runtime = root / "workspace/.runtime"
            if runtime.resolve() != root.resolve() / "workspace/.runtime":
                raise ValueError("invalid runtime location")
            engine_rows = read_jsonl(runtime / "mcp_tool_calls.jsonl")
            trace_rows = read_jsonl(runtime / "agent_tool_calls.jsonl")
            readback = signed_chat_readback(root, port, args.chat)
            if readback.get("provider") != args.provider:
                raise ValueError("provider mismatch")
            receipt = summarize_evidence(engine_rows, trace_rows, args.provider, args.chat,
                                         args.operation, readback, args.outcome, args.expected_turns)
            if args.checkpoint:
                path = root / scratch_filename(args.checkpoint)
                if path.is_symlink() or path.stat().st_size > 4096:
                    raise ValueError("invalid checkpoint")
                checkpoint = json.loads(path.read_text(encoding="utf-8"))
                if checkpoint.get("candidate_sha") != manifest["candidate_sha"]:
                    raise ValueError("checkpoint candidate mismatch")
                receipt["browser_checkpoint_comparison"] = compare_checkpoint(
                    checkpoint, readback, args.provider, args.chat, args.expected_turns)
            receipt["provenance"] = {"candidate_sha": manifest["candidate_sha"],
                                     "package_ciao_sha256": manifest["package_ciao_sha256"],
                                     "source_commit_metadata_match": True,
                                     "signature_attested": False}
            with (root / args.output).open("x", encoding="utf-8") as out:
                json.dump(receipt, out, indent=2)
                out.write("\n")
            print(json.dumps(receipt, indent=2))
            return 1 if receipt["verdict"] == "fail" else 2
        except (OSError, ValueError, KeyError, TypeError, urllib.error.URLError):
            print("Evidence blocked: scratch telemetry, signed readback, or manifest unavailable.", file=sys.stderr)
            return 2
    if args.command == "stop":
        root = args.root
        if root.is_symlink() or root.parent.resolve() != Path(tempfile.gettempdir()).resolve():
            raise ValueError("invalid scratch root")
        if not (root / "acceptance-owner").is_file():
            raise ValueError("not an acceptance scratch root")
        (root / "stop").touch(mode=0o600)
        return 0
    if args.command == "_worker":
        validate_provider_paths(args.provider_path)
        verify_package_provenance(args.engine.resolve(), args.candidate_sha)
        account = None
        if args.use_current_provider_account:
            entry = pwd.getpwuid(os.getuid())
            if not Path(entry.pw_dir).is_absolute() or not entry.pw_name:
                raise ValueError("cannot resolve current account")
            account = (entry.pw_dir, entry.pw_name)
        env = prepare(args.root, args.engine, args.port, args.lifetime)
        if args.provider_path:
            env["PATH"] = os.pathsep.join(args.provider_path + env.get("PATH", "").split(os.pathsep))
        manifest = {"port": args.port, "candidate_sha": args.candidate_sha,
                    "source_commit_metadata_match": True,
                    "package_ciao_sha256": package_fingerprint(args.engine.resolve())}
        (args.root / "acceptance-manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        (args.root / "acceptance-owner").write_text("managed-mcp\n", encoding="utf-8")
        with reserve_listener(args.port) as listener:
            supervise(args.root, args.engine.resolve(), args.port, args.lifetime, env, account, listener)
        return 0
    validate_limits(args.port, args.lifetime)
    validate_scratch_root(args.root)
    validate_provider_paths(args.provider_path)
    verify_package_provenance(args.engine.resolve(), args.candidate_sha)
    cmd = [sys.executable, str(Path(__file__).resolve()), "_worker", "--root", str(args.root),
           "--engine", str(args.engine), "--port", str(args.port), "--lifetime", str(args.lifetime)]
    if args.use_current_provider_account:
        cmd.append("--use-current-provider-account")
    if args.candidate_sha:
        cmd.extend(("--candidate-sha", args.candidate_sha))
    for path in args.provider_path:
        cmd.extend(("--provider-path", path))
    worker = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, start_new_session=True)
    deadline = time.monotonic() + 150
    while time.monotonic() < deadline:
        state = startup_state(args.root, worker)
        if state == "failed":
            print("Candidate did not start; inspect private scratch logs.", file=sys.stderr)
            return 2
        if state == "ready":
            print(f"Ready: http://127.0.0.1:{args.port}/")
            print(f"Private sign-in file: {args.root / 'workspace/.env'}")
            return 0
        time.sleep(0.2)
    print("Candidate startup timed out; supervisor retains its deadline.", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
