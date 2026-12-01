"""Deterministic acceptance evidence checks; no providers are started here."""

import importlib.util
import sys
import types
import socket
import subprocess
import time
from pathlib import Path

import pytest


SCRIPT = Path(__file__).parents[1] / "scripts" / "managed-mcp-acceptance.py"
spec = importlib.util.spec_from_file_location("managed_mcp_acceptance", SCRIPT)
assert spec and spec.loader
acceptance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acceptance)


def evidence():
    return {
        "provider": "claude",
        "chat_id": "chat-a",
        "token_id": "token-a",
        "operation": "task_create",
        "status": "ok",
        "error_code": "",
        "state_readback": True,
        "principal_verified": True,
        "provider_tool_event": True,
        "effect_count": 1,
        "rows": [{
            "surface": "mcp", "tool": "task_create", "status": "ok",
            "error_code": "", "chat_id": "chat-a", "token_id": "token-a",
            "provider": "claude",
        }],
    }


def test_receipt_requires_engine_mcp_call_and_state_readback():
    case = evidence()
    assert acceptance.check_receipt(case) == "pass"
    for field, value in [
        ("state_readback", False), ("principal_verified", False),
        ("provider_tool_event", False), ("chat_id", "other"),
        ("token_id", "other"), ("status", "error"),
    ]:
        changed = {**case, field: value}
        assert acceptance.check_receipt(changed) != "pass"
    assert acceptance.check_receipt({**case, "rows": []}) != "pass"
    assert acceptance.check_receipt({**case, "rows": case["rows"] + [
        {**case["rows"][0], "surface": "cli"},
    ]}) != "pass"


def test_destructive_denial_requires_no_side_effect():
    case = {**evidence(), "status": "error", "error_code": "denied",
            "rows": [{**evidence()["rows"][0], "status": "error", "error_code": "denied"}],
            "denial": True, "approval_evidence": True,
            "state_unchanged": True, "effect_count": 0}
    assert acceptance.check_receipt(case) == "pass"
    for field, value in [("approval_evidence", False), ("state_unchanged", False),
                         ("effect_count", 1)]:
        assert acceptance.check_receipt({**case, field: value}) != "pass"
    assert acceptance.check_receipt({**case, "status": "ok", "error_code": "",
                                     "rows": evidence()["rows"]}) != "pass"


def test_write_requires_one_effect_and_no_repeated_dispatch():
    case = evidence()
    for count in (None, 0, 2, True):
        assert acceptance.check_receipt({**case, "effect_count": count}) != "pass"
    repeated = {**case["rows"][0], "status": "error", "error_code": "denied"}
    assert acceptance.check_receipt({**case, "rows": case["rows"] + [repeated]}) != "pass"


def test_reload_receipt_requires_same_session_and_observed_reload():
    case = {**evidence(), "operation": "chat_reload",
            "rows": [{**evidence()["rows"][0], "tool": "chat_reload"}],
            "same_native_session": True, "reload_effect_verified": True}
    assert acceptance.check_receipt(case) == "pass"
    for field in ("same_native_session", "reload_effect_verified"):
        assert acceptance.check_receipt({**case, field: None}) != "pass"


def test_checkpoint_compares_native_session_without_disclosing_it():
    start = {"chat_id": "c", "provider": "claude", "user_turn_count": 1,
             "session_id": "private-session", "actions": [
                 {"kind": "request_input", "state": "open", "id": "a"}]}
    checkpoint = acceptance.capture_checkpoint(start, "claude", "c", "a", 1)
    final = {**start, "user_turn_count": 2, "actions": []}
    result = acceptance.compare_checkpoint(checkpoint, final, "claude", "c", 2)
    assert result["same_native_session"] is True
    assert "private-session" not in str(result)
    assert acceptance.compare_checkpoint(checkpoint, {**final, "session_id": "other"},
                                         "claude", "c", 2)["same_native_session"] is False
    assert acceptance.compare_checkpoint(checkpoint, {**final, "session_id": ""},
                                         "claude", "c", 2)["same_native_session"] is None


def test_session_checkpoint_can_compare_reload_without_a_question():
    start = {"chat_id": "c", "provider": "codex", "user_turn_count": 1,
             "session_id": "s", "actions": []}
    checkpoint = acceptance.capture_checkpoint(start, "codex", "c", None, 1)
    result = acceptance.compare_checkpoint(checkpoint, {**start, "user_turn_count": 2},
                                           "codex", "c", 2)
    assert result["same_native_session"] is True
    assert result["pending_action_removed"] is None


def test_isolation_rejects_unset_or_existing_root(tmp_path):
    with pytest.raises(ValueError):
        acceptance.validate_scratch_root(None)
    with pytest.raises(ValueError):
        acceptance.validate_scratch_root(tmp_path)
    with pytest.raises(ValueError):
        acceptance.validate_scratch_root(Path.home() / "new-acceptance")


def test_incomplete_evidence_is_blocked():
    assert acceptance.check_receipt({"blocked": True}) == "blocked"
    assert acceptance.check_receipt({}) == "blocked"


def test_supervisor_environment_is_isolated(tmp_path):
    env = acceptance.scratch_environment(tmp_path, {"PATH": "/bin", "PWA_AUTH_TOKEN": "do-not-inherit",
                                                    "PYTHONPATH": "/unsafe", "HOME": "/live"})
    assert env["HOME"] == str(tmp_path / "home")
    assert env["CIAO_RUNTIME_ROOT"] == str(tmp_path / "workspace" / ".runtime")
    assert env["CIAO_MEMORY_DIR"] == str(tmp_path / "memory")
    assert env["CIAO_LAUNCH_AGENTS_DIR"] == str(tmp_path / "LaunchAgents")
    assert "PWA_AUTH_TOKEN" not in env
    assert "PYTHONPATH" not in env


def test_port_validation_and_bounded_lifetime():
    for port in (0, 65536, -1):
        with pytest.raises(ValueError):
            acceptance.validate_limits(port, 300)
    for seconds in (0, 3601):
        with pytest.raises(ValueError):
            acceptance.validate_limits(18543, seconds)
    acceptance.validate_limits(18543, 300)


def test_reserved_listener_prevents_port_replacement():
    listener = acceptance.reserve_listener(0)
    port = listener.getsockname()[1]
    try:
        with socket.socket() as other:
            with pytest.raises(OSError):
                other.bind(("127.0.0.1", port))
    finally:
        listener.close()


def test_bootstrap_validates_real_inherited_listener_on_darwin(monkeypatch):
    main = types.ModuleType("ciao.main")
    main._uvicorn_config_kwargs = lambda config: {"host": "127.0.0.1", "port": config}
    main._bind_or_fail = lambda *args, **kwargs: 1
    main.main = lambda **kwargs: None
    package = types.ModuleType("ciao")
    package.main = main
    monkeypatch.setitem(sys.modules, "ciao", package)
    monkeypatch.setitem(sys.modules, "ciao.main", main)
    monkeypatch.setattr(sys, "argv", ["pytest"])
    with acceptance.reserve_listener(0) as listener:
        exec(acceptance.candidate_bootstrap(None, None, listener.fileno()), {})
        assert main._uvicorn_config_kwargs(listener.getsockname()[1])["fd"] == listener.fileno()
        with pytest.raises(RuntimeError):
            main._uvicorn_config_kwargs(listener.getsockname()[1] + 1)


def test_inherited_listener_serves_real_uvicorn_in_child():
    code = """
import sys, types, uvicorn
package = types.ModuleType("ciao")
module = types.ModuleType("ciao.main")
package.main = module
sys.modules["ciao"] = package
sys.modules["ciao.main"] = module
module._uvicorn_config_kwargs = lambda port: {"host": "127.0.0.1", "port": port, "log_level": "critical"}
module._bind_or_fail = lambda *args, **kwargs: None
async def app(scope, receive, send):
    if scope["type"] == "http":
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})
def main(**kwargs):
    uvicorn.run(app, **module._uvicorn_config_kwargs(int(sys.argv_port)))
module.main = main
sys.argv_port = sys.argv[1]
exec(sys.argv[2], {})
"""
    with acceptance.reserve_listener(0) as listener:
        port = listener.getsockname()[1]
        child = subprocess.Popen([sys.executable, "-c", code, str(port),
                                  acceptance.candidate_bootstrap(None, None, listener.fileno())],
                                 pass_fds=(listener.fileno(),), stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 5
            while True:
                try:
                    with acceptance.urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=0.2) as response:
                        assert response.read() == b"ok"
                    break
                except OSError:
                    assert child.poll() is None and time.monotonic() < deadline
        finally:
            child.terminate()
            child.wait(timeout=5)


def test_terminal_state_wins_over_ready(tmp_path, monkeypatch):
    class Worker:
        status = None
        def poll(self):
            return self.status
    worker = Worker()
    monkeypatch.setattr(acceptance, "supervisor_active", lambda root: True)
    (tmp_path / "ready").touch()
    assert acceptance.startup_state(tmp_path, worker) == "ready"
    (tmp_path / "stopped").touch()
    assert acceptance.startup_state(tmp_path, worker) == "failed"
    (tmp_path / "stopped").unlink()
    worker.status = 1
    assert acceptance.startup_state(tmp_path, worker) == "failed"
    worker.status = None
    (tmp_path / "stop").touch()
    assert acceptance.startup_state(tmp_path, worker) == "failed"
    (tmp_path / "stop").unlink()
    monkeypatch.setattr(acceptance, "supervisor_active", lambda root: False)
    assert acceptance.startup_state(tmp_path, worker) == "pending"


def test_readback_refuses_unknown_listener_before_opening_credentials(tmp_path, monkeypatch):
    (tmp_path / "workspace").mkdir()
    (tmp_path / "workspace/.env").write_text("PWA_AUTH_TOKEN=private-token\n")
    monkeypatch.setattr(acceptance.urllib.request, "build_opener",
                        lambda *args: pytest.fail("must not send credentials"))
    with socket.socket() as unknown:
        unknown.bind(("127.0.0.1", 0))
        unknown.listen()
        with pytest.raises((OSError, ValueError)):
            acceptance.signed_chat_readback(tmp_path, unknown.getsockname()[1], "chat1")


def test_supervisor_uses_owned_session_and_cleans_group_after_engine_exit(tmp_path, monkeypatch):
    (tmp_path / "workspace").mkdir()
    (tmp_path / "ready").touch()
    events = []
    class Child:
        pid = 123456
    def popen(*args, **kwargs):
        assert kwargs["start_new_session"] is True
        assert kwargs["pass_fds"]
        return Child()
    monkeypatch.setattr(acceptance.subprocess, "Popen", popen)
    monkeypatch.setattr(acceptance, "process_exited", lambda child: True)
    monkeypatch.setattr(acceptance, "terminate_owned_group", lambda child: events.append(child.pid))
    listener = acceptance.reserve_listener(0)
    try:
        acceptance.supervise(tmp_path, tmp_path, listener.getsockname()[1], 10, {}, listener=listener)
    finally:
        listener.close()
    assert events == [123456]
    assert (tmp_path / "stopped").exists()
    assert not (tmp_path / "ready").exists()


def test_cleanup_failure_never_marks_stopped(tmp_path, monkeypatch):
    (tmp_path / "workspace").mkdir()
    (tmp_path / "ready").touch()
    class Child:
        pid = 123456
    monkeypatch.setattr(acceptance.subprocess, "Popen", lambda *a, **kw: Child())
    monkeypatch.setattr(acceptance, "process_exited", lambda child: True)
    def fail(child):
        raise RuntimeError("cannot verify cleanup")
    monkeypatch.setattr(acceptance, "terminate_owned_group", fail)
    listener = acceptance.reserve_listener(0)
    try:
        with pytest.raises(RuntimeError):
            acceptance.supervise(tmp_path, tmp_path, listener.getsockname()[1], 10, {}, listener=listener)
    finally:
        listener.close()
    assert not (tmp_path / "stopped").exists()
    assert not (tmp_path / "ready").exists()


@pytest.mark.skipif(sys.platform != "darwin", reason="real Mac supervisor uses kqueue process notifications")
def test_real_group_cleanup_after_leader_exit(tmp_path):
    marker = tmp_path / "spawned"
    code = ("import subprocess,sys; "
            "subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); "
            "open(sys.argv[1], 'w').close()")
    child = subprocess.Popen([sys.executable, "-c", code, str(marker)],
                             start_new_session=True)
    try:
        deadline = time.monotonic() + 10
        while not acceptance.process_exited(child) and time.monotonic() < deadline:
            time.sleep(0.02)
        assert marker.exists()
        assert acceptance.process_exited(child)
        assert acceptance.group_has_live_members(child.pid)
    finally:
        acceptance.terminate_owned_group(child)
    assert not acceptance.group_has_live_members(child.pid)


def test_engine_import_must_be_inside_package(tmp_path):
    package = tmp_path / "engine"
    (package / "lib").mkdir(parents=True)
    acceptance.verify_import_path(package, package / "lib" / "ciao" / "__init__.py")
    with pytest.raises(ValueError):
        acceptance.verify_import_path(package, tmp_path / "other" / "ciao" / "__init__.py")


def test_account_override_is_opt_in_and_paths_must_be_absolute(tmp_path):
    plain = acceptance.candidate_bootstrap(None, None)
    assert "ClaudeAcpProvider" not in plain
    code = acceptance.candidate_bootstrap("/real/home", "operator")
    assert "ClaudeAcpProvider" in code
    assert "CodexAcpProvider" in code
    assert "strictMcpConfig" in code and "settingSources" in code
    assert acceptance.validate_provider_paths([str(tmp_path)]) == [str(tmp_path)]
    with pytest.raises(ValueError):
        acceptance.validate_provider_paths(["relative/path"])


def test_bootstrap_scopes_account_override_to_expected_provider_children(monkeypatch):
    class Claude:
        @classmethod
        def spawn_env(cls):
            return {"CLAUDE_CODE_EXECUTABLE": "/bin/claude"}

        def session_meta(self, request):
            return {"claudeCode": {"options": {"other": True}}}

    class Codex:
        @classmethod
        def spawn_env(cls):
            return {"CODEX_PATH": "/bin/codex"}

    agents = types.ModuleType("ciao.providers.acp.agents")
    agents.ClaudeAcpProvider = Claude
    agents.CodexAcpProvider = Codex
    main = types.ModuleType("ciao.main")
    calls = []
    main.main = lambda **kwargs: calls.append(kwargs)
    for name, module in (("ciao", types.ModuleType("ciao")),
                         ("ciao.providers", types.ModuleType("ciao.providers")),
                         ("ciao.providers.acp", types.ModuleType("ciao.providers.acp")),
                         ("ciao.providers.acp.agents", agents), ("ciao.main", main)):
        monkeypatch.setitem(sys.modules, name, module)
    monkeypatch.setattr(sys, "argv", ["pytest"])
    exec(acceptance.candidate_bootstrap("/real/home", "operator"), {})
    assert Claude.spawn_env() == {"CLAUDE_CODE_EXECUTABLE": "/bin/claude",
                                  "HOME": "/real/home", "USER": "operator"}
    assert Codex.spawn_env() == {"CODEX_PATH": "/bin/codex", "HOME": "/real/home"}
    assert Claude().session_meta(None)["claudeCode"]["options"] == {
        "other": True, "settingSources": [], "strictMcpConfig": True,
    }
    assert calls == [{"managed_mcp_candidate": True}]


def test_receipt_counts_only_correlated_real_engine_rows():
    engine = [
        {"provider": "claude", "chat_id": "c1", "tool": "request_input",
         "token_id": "t1", "surface": "mcp", "status": "ok"},
        {"provider": "claude", "chat_id": "c1", "tool": "request_input",
         "token_id": "", "surface": "mcp", "status": "ok"},
        {"provider": "claude", "chat_id": "other", "tool": "request_input",
         "token_id": "t1", "surface": "mcp", "status": "ok"},
    ]
    trace = [{"provider": "claude", "chat_id": "c1", "control_surface": "mcp",
              "tool": "mcp__ciaobot__request_input"}]
    receipt = acceptance.summarize_evidence(engine, trace, "claude", "c1",
                                            "request_input", {"actions": [], "user_turn_count": 2},
                                            "answer", 2)
    assert receipt["engine_mcp_count"] == 1
    assert receipt["token_correlation"] == "incomplete"
    assert receipt["readback"]["expected_turn_count_matches"] is True
    assert receipt["readback"]["open_question_count"] == 0
    assert receipt["verdict"] == "blocked"
    receipt = acceptance.summarize_evidence(engine[:1], trace, "claude", "c1",
                                            "request_input", {"actions": [], "user_turn_count": 2},
                                            "answer", 2)
    assert receipt["token_correlation"] == "single_nonempty_token"
    assert receipt["engine_cli_count"] == 0
    assert receipt["verdict"] == "blocked"


def test_receipt_never_uses_opencode_tool_title_or_equates_dismiss_with_answer():
    engine = [{"provider": "opencode", "chat_id": "c", "tool": "request_input",
               "token_id": "t", "surface": "mcp", "status": "ok"}]
    trace = [{"provider": "opencode", "chat_id": "c", "tool": "execute"}]
    result = acceptance.summarize_evidence(engine, trace, "opencode", "c", "request_input",
                                           {"actions": [], "user_turn_count": 1}, "dismiss", 1)
    assert result["provider_mcp_event_count"] is None
    assert result["readback"]["expected_turn_count_matches"]
    assert result["verdict"] == "blocked"
    engine.append({"surface": "cli"})
    assert acceptance.summarize_evidence(engine, trace, "opencode", "c", "request_input",
                                         {"actions": [], "user_turn_count": 1}, "dismiss", 1)["verdict"] == "fail"


def test_signed_readback_authenticates_without_exposing_credentials(tmp_path, monkeypatch):
    import json
    (tmp_path / "workspace").mkdir()
    (tmp_path / "workspace/.env").write_text("PWA_AUTH_TOKEN=private-token\n")
    requests = []

    class Response:
        status = 200
        def __enter__(self):
            return self
        def __exit__(self, *args):
            pass
        def read(self, limit):
            return json.dumps({"chat_id": "chat1", "actions": [], "user_turn_count": 2}).encode()

    class Opener:
        def open(self, request, timeout):
            requests.append(request)
            return Response()

    monkeypatch.setattr(acceptance.urllib.request, "build_opener", lambda *args: Opener())
    result = acceptance._signed_chat_readback(tmp_path, 1234, "chat1")
    assert result["user_turn_count"] == 2
    assert json.loads(requests[0].data) == {"token": "private-token"}
    assert requests[0].get_header("Origin") == "http://127.0.0.1:1234"
    assert requests[1] == "http://127.0.0.1:1234/api/chats/chat1"
    with pytest.raises(ValueError):
        acceptance._signed_chat_readback(tmp_path, 1234, "../other")


def test_provenance_metadata_requires_exact_commit_match(tmp_path):
    import json
    commit = "dff024617d29b7ef97054b833de0ed0507fdd4d3"
    (tmp_path / "provenance.json").write_text(json.dumps({"source": {"commit": commit}}))
    assert acceptance.verify_package_provenance(tmp_path, commit) == commit
    with pytest.raises(ValueError):
        acceptance.verify_package_provenance(tmp_path, "a" * 40)
    (tmp_path / "provenance.json").write_text("{}")
    with pytest.raises(ValueError):
        acceptance.verify_package_provenance(tmp_path, commit)
    (tmp_path / "provenance.json").write_text("x" * (1024 * 1024 + 1))
    with pytest.raises(ValueError):
        acceptance.verify_package_provenance(tmp_path, commit)


def test_browser_checkpoint_compares_pending_action_and_turns():
    start = {"chat_id": "c", "provider": "claude", "user_turn_count": 1,
             "actions": [{"kind": "request_input", "state": "open", "id": "action123"}]}
    checkpoint = acceptance.capture_checkpoint(start, "claude", "c", "action123", 1)
    with pytest.raises(ValueError):
        acceptance.capture_checkpoint(start, "claude", "c", "wrong", 1)
    with pytest.raises(ValueError):
        acceptance.capture_checkpoint(start, "claude", "c", "action123", 2)
    final = {"chat_id": "c", "provider": "claude", "user_turn_count": 2, "actions": []}
    result = acceptance.compare_checkpoint(checkpoint, final, "claude", "c", 2)
    assert result["starting_turn_count"] == 1
    assert result["turn_delta"] == 1
    assert result["pending_action_removed"] is True
    assert result["expected_turn_count_matches"] is True
    final["actions"] = start["actions"]
    assert acceptance.compare_checkpoint(checkpoint, final, "claude", "c", 2)["pending_action_removed"] is False
    with pytest.raises(ValueError):
        acceptance.compare_checkpoint(checkpoint, final, "codex", "c", 2)
