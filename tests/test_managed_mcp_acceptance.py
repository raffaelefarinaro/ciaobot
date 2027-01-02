"""Deterministic acceptance evidence checks; no providers are started here."""

import importlib.util
import json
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


def test_normal_provider_routing_is_explicit_and_keeps_scratch_paths(tmp_path, monkeypatch):
    for name in ("bin", "codex", "claude", "config"):
        (tmp_path / name).mkdir()
    db = tmp_path / "opencode.db"
    db.touch()
    monkeypatch.setattr("builtins.open", lambda *args, **kwargs: pytest.fail("must not open account files"))
    base = acceptance.scratch_environment(tmp_path / "scratch", {"PATH": "/bin", "SECRET": "no"})
    base["SSL_CERT_FILE"] = "/package/cert"
    codex = acceptance.normal_provider_environment(
        base, "codex", [str(tmp_path / "bin")], codex_home=str(tmp_path / "codex"))
    assert codex["CODEX_HOME"] == str(tmp_path / "codex")
    assert codex["HOME"] == base["HOME"] and codex["CIAO_RUNTIME_ROOT"] == base["CIAO_RUNTIME_ROOT"]
    assert codex["PATH"] == f"{tmp_path / 'bin'}:/usr/bin:/bin:/usr/sbin:/sbin"
    assert "SECRET" not in codex and "CLAUDE_CONFIG_DIR" not in codex
    claude = acceptance.normal_provider_environment(
        base, "claude", [str(tmp_path / "bin")], claude_config_dir=str(tmp_path / "claude"))
    assert claude["HOME"] == base["HOME"]
    assert claude["USER"] == acceptance.pwd.getpwuid(acceptance.os.getuid()).pw_name
    assert claude["CLAUDE_CONFIG_DIR"] == str(tmp_path / "claude")
    opencode = acceptance.normal_provider_environment(
        base, "opencode", [str(tmp_path / "bin")], opencode_db=str(db),
        opencode_config=str(tmp_path / "config"), opencode_data_home=str(tmp_path / "codex"))
    assert opencode["OPENCODE_DB"] == str(db)
    assert opencode["OPENCODE_CONFIG_DIR"] == str(tmp_path / "config")
    assert opencode["XDG_DATA_HOME"] == str(tmp_path / "codex")
    assert "XDG_CACHE_HOME" not in opencode and "XDG_STATE_HOME" not in opencode
    assert acceptance.normal_provider_environment(
        base, "opencode", [str(tmp_path / "bin")],
        opencode_data_home=str(tmp_path / "codex"))["XDG_DATA_HOME"] == str(tmp_path / "codex")
    assert "XDG_DATA_HOME" not in acceptance.normal_provider_environment(
        base, "opencode", [str(tmp_path / "bin")], opencode_db=str(db))
    assert "CODEX_HOME" not in opencode and "USER" not in opencode
    assert "CODEX_HOME" not in base


def test_normal_provider_routing_rejects_cross_provider_and_untrusted_paths(tmp_path):
    base = acceptance.scratch_environment(tmp_path, {"PATH": "/bin"})
    with pytest.raises(ValueError):
        acceptance.normal_provider_environment(base, "codex", [], codex_home=str(tmp_path))
    with pytest.raises(ValueError):
        acceptance.normal_provider_environment(base, "codex", [str(tmp_path)], codex_home="relative")
    with pytest.raises(ValueError):
        acceptance.normal_provider_environment(base, "claude", [str(tmp_path)], codex_home=str(tmp_path))
    with pytest.raises(ValueError):
        acceptance.normal_provider_environment(base, "opencode", [str(tmp_path)], opencode_db=str(tmp_path))


def smoke_events(provider, **result):
    from ciao.web.conversation_events import Conversation

    run = Conversation("chat1")
    return [
        *run.publish(dict(type="user_echo", text=acceptance.normal_smoke_prompt(provider, "mcp"), turn_index=0)),
        *run.publish(dict(type="text_delta", text="chat1 ")),
        *run.publish(dict(type="text_delta", text=provider)),
        *run.publish(dict(type="result", text=f"chat1 {provider}", **result)),
    ]


@pytest.mark.parametrize("terminal", ["success", "stopped", "error", "recovered_with_pending"])
async def test_normal_smoke_broker_endpoint(tmp_path, terminal):
    from starlette.requests import Request
    from ciao.config import CiaoConfig
    from ciao.sessions import StateStore
    from ciao.transcripts import TranscriptStore
    from ciao.providers.acp.agents import OPENCODE
    from ciao.providers.acp.normalize import UpdateNormalizer
    from ciao.providers.acp.session import journal_file
    from ciao.web.chat_broker import ChatStream, event_to_json
    from ciao.web.project_chats import ProjectChatManager
    from ciao.web.routes_api import chat_messages

    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    config = CiaoConfig(pwa_auth_token="test", workspace_root=tmp_path,
                        state_path=runtime / "state.json", media_root=runtime / "media")
    pcm = ProjectChatManager(config, state_store=StateStore(config.state_path, tmp_path, config.media_root),
                             transcript_store=TranscriptStore(runtime, tmp_path / "transcripts"),
                             path=runtime / "web_projects.json")
    chat = pcm.create_chat(pcm.create_project("QA", workspace="personal").project_id,
                           title="Smoke", provider="opencode")
    cid = chat.chat_id
    model = "openai/test-model"
    stream = ChatStream()
    pcm._broker.register(cid, stream)
    stream.publish(dict(type="user_echo", text=acceptance.normal_smoke_prompt("opencode", "mcp"), turn_index=0))
    stream.publish(dict(type="thinking", text="Checking"))
    normalizer = UpdateNormalizer(OPENCODE, "session1")
    journal = journal_file(runtime, "opencode", "session1")
    journal.parent.mkdir(parents=True, exist_ok=True)
    for update in (
        dict(sessionUpdate="tool_call", name="ciaobot_context", kind="other", status="pending"),
        dict(sessionUpdate="tool_call_update", status="in_progress", rawInput={"action": "get"}),
        dict(sessionUpdate="tool_call_update", status="completed"),
    ):
        for event in normalizer.feed(dict(update, toolCallId="call1")):
            payload = event_to_json(event)
            with journal.open("a") as f:
                f.write(json.dumps(payload) + "\n")
            stream.publish(payload)
    stream.publish(dict(type="text_delta", text=cid))
    stream.publish(dict(type="token_usage", input_tokens=10))
    stream.publish(dict(type="text_delta", text=" opencode"))
    stream.publish(dict(type="result", text=f"{cid} opencode", effective_model=model,
                        session_id="session1", is_error=terminal == "error", stopped=terminal == "stopped",
                        recovered_with_pending=terminal == "recovered_with_pending"))
    stream.finish()
    request = Request({"type": "http", "method": "GET", "path": f"/api/chats/{cid}/messages",
                       "path_params": {"chat_id": cid}, "query_string": b"",
                       "app": types.SimpleNamespace(state=types.SimpleNamespace(project_chat_manager=pcm))})
    events = json.loads((await chat_messages(request)).body)
    row = dict(surface="mcp", tool="context_get", status="ok", error_code="",
               provider="opencode", chat_id=cid, token_id="t1")
    detail = dict(chat_id=cid, provider="opencode", user_turn_count=1, session_id="session1",
                  last_error="", actions=[], model=model)
    saved = dict(detail, turn_owner="", last_response_status="success", last_response=f"{cid} opencode")
    uses = acceptance.normal_smoke_tool_uses(runtime, "opencode", "session1")
    args = ([row], "opencode", cid, "mcp", detail, events, saved, model, uses)
    if terminal == "success":
        acceptance.normal_provider_smoke_evidence(*args)
        assert all("tool_input" not in e["ciao"] for e in events if e["type"] == "TOOL_CALL_START")
        for invalid in (None, [], uses[:1], uses[::-1], uses + uses,
                        [uses[0], dict(uses[1], tool_input="set")],
                        [uses[0], dict(uses[1], tool_use_id="different")],
                        [uses[0], dict(uses[1], tool_name="bash")]):
            with pytest.raises(ValueError):
                acceptance.normal_provider_smoke_evidence(*args[:-1], invalid)
        assert [json.loads(e["delta"]) for e in events if e["type"] == "TOOL_CALL_ARGS"] == [
            {}, {"input": "get"}]
        call = next(i for i, e in enumerate(events) if e["type"] == "TOOL_CALL_START")
        for i in (call, call + 3):
            conflicting = events.copy()
            conflicting[i] = dict(events[i], toolCallName="bash")
            with pytest.raises(ValueError):
                acceptance.normal_provider_smoke_evidence(
                    [row], "opencode", cid, "mcp", detail, conflicting, saved, model, uses)
        duplicate = events[:call] + events[call:call + 3] + events[call:]
        with pytest.raises(ValueError):
            acceptance.normal_provider_smoke_evidence(
                [row], "opencode", cid, "mcp", detail, duplicate, saved, model, uses)
        reply = next(e for e in events if e["type"] == "TOOL_CALL_RESULT")
        for change in ({"toolCallId": "other"}, {"ciao": {"is_error": True}}):
            with pytest.raises(ValueError):
                acceptance.normal_provider_smoke_evidence(
                    [row], "opencode", cid, "mcp", detail,
                    [dict(e, **change) if e is reply else e for e in events], saved, model, uses)
    else:
        with pytest.raises(ValueError):
            acceptance.normal_provider_smoke_evidence(*args)


@pytest.mark.parametrize("name,summary,start_meta,result_meta", [
    ("bash", "echo hi", {}, {}),
    ("ciaobot_task", "list", {}, {}),
    ("context", '{"action":"set"}', {}, {}),
    ("context", "delete", {}, {}),
    ("context", '{"action":"get","command":"whoami"}', {}, {}),
    ("context", "get", {"shell": True}, {}),
    ("context", "get", {"file_touch": {"file_path": "x"}}, {}),
    ("context", "get", {}, {"tool_name": "Bash"}),
    ("context", "get", {}, {"exit_code": 0}),
    ("context", "get", {}, {"background": True}),
    ("context", "get", {}, {"schedule": {"action": "create"}}),
    ("execute", "return await tools.ciaobot.context({action:'set'})", {}, {}),
    ("execute", 'return await tools.ciaobot.context({action:"get"})', {"shell": True}, {}),
])
def test_normal_smoke_blocks_contradictory_broker_activity(name, summary, start_meta, result_meta):
    from ciao.web.conversation_events import Conversation

    run = Conversation("chat1")
    prompt = acceptance.normal_smoke_prompt("opencode", "mcp")
    events = [
        *run.publish(dict(type="user_echo", text=prompt, turn_index=0)),
        *run.publish(dict(type="tool_use", tool_name=name, tool_use_id="c", tool_input=summary, **start_meta)),
        *run.publish(dict(type="tool_result", tool_use_id="c", **result_meta)),
        *run.publish(dict(type="text_delta", text="chat1 opencode")),
        *run.publish(dict(type="result", text="chat1 opencode")),
    ]
    row = dict(surface="mcp", tool="context_get", status="ok", error_code="",
               provider="opencode", chat_id="chat1", token_id="t1")
    detail = dict(chat_id="chat1", provider="opencode", user_turn_count=1, session_id="session1",
                  last_error="", actions=[])
    saved = dict(detail, turn_owner="", last_response_status="success", last_response="chat1 opencode")
    with pytest.raises(ValueError):
        acceptance.normal_provider_smoke_evidence([row], "opencode", "chat1", "mcp", detail, events, saved)


@pytest.mark.parametrize("name,fields", [
    ("context", {"action": "get"}),
    ("mcp__ciaobot__context", {"input": "get"}),
    ("Tool: ciaobot/context", {"input": "ciaobot"}),
    ("execute", {"input": 'return await tools.ciaobot.context({action:"get"})'}),
])
def test_normal_smoke_context_display_summaries(name, fields):
    assert acceptance.normal_smoke_tool_display(name, json.dumps(fields), "opencode") == "get"


def test_normal_smoke_rejects_ambiguous_display_arguments():
    assert not acceptance.normal_smoke_tool_display("context", '{"action":"set","action":"get"}')


DISCOVER_CONTEXT = 'return search({namespace:"ciaobot",query:"context"})'
GET_CONTEXT = 'return await tools.ciaobot.context({action:"get"})'
SERIALIZE_CONTEXT = 'const x=await tools.ciaobot.context({action:"get"});return JSON.stringify(x)'
CAPPED_CONTEXT = SERIALIZE_CONTEXT + r""".replaceAll('\\"','"').m"""


def test_normal_smoke_prompt_is_bounded_and_provider_specific():
    prompt = acceptance.normal_smoke_prompt("opencode", "mcp")
    assert len(prompt) <= 512
    assert [s for s in prompt.splitlines() if s.startswith("return ")] == [DISCOVER_CONTEXT, GET_CONTEXT]
    assert all(len(s) < 100 for s in (DISCOVER_CONTEXT, GET_CONTEXT))
    assert "chat1" not in prompt and "opencode" not in prompt.lower()
    for provider in ("claude", "codex"):
        assert acceptance.normal_smoke_prompt(provider, "mcp") == acceptance.NORMAL_SMOKE_PROMPTS["mcp"]


def opencode_smoke_case(*summaries):
    from ciao.web.conversation_events import Conversation

    run = Conversation("chat1")
    events = run.publish(dict(type="user_echo", text=acceptance.normal_smoke_prompt("opencode", "mcp"), turn_index=0))
    for i, summary in enumerate(summaries):
        call = f"call{i}"
        for display in ("", summary):
            events.extend(run.publish(dict(type="tool_use", tool_name="execute",
                                           tool_use_id=call, tool_input=display)))
        events.extend(run.publish(dict(type="tool_result", tool_use_id=call, tool_name="")))
    events.extend(run.publish(dict(type="text_delta", text="chat1 ")))
    events.extend(run.publish(dict(type="text_delta", text="opencode")))
    events.extend(run.publish(dict(type="result", text="chat1 opencode", session_id="session1")))
    row = dict(surface="mcp", tool="context_get", status="ok", error_code="",
               provider="opencode", chat_id="chat1", token_id="t1")
    detail = dict(chat_id="chat1", provider="opencode", user_turn_count=1, session_id="session1",
                  last_error="", actions=[])
    saved = dict(detail, turn_owner="", last_response_status="success", last_response="chat1 opencode")
    return [row], "opencode", "chat1", "mcp", detail, events, saved


@pytest.mark.parametrize("summaries", [
    (DISCOVER_CONTEXT, GET_CONTEXT), (GET_CONTEXT,),
])
def test_normal_smoke_opencode_discovery_and_one_get(summaries):
    case = opencode_smoke_case(*summaries)
    acceptance.normal_provider_smoke_evidence(*case)
    for receipts in ([], case[0] * 2):
        with pytest.raises(ValueError):
            acceptance.normal_provider_smoke_evidence(receipts, *case[1:])
    case[5][1]["value"]["text"] = acceptance.NORMAL_SMOKE_PROMPTS["mcp"]
    with pytest.raises(ValueError):
        acceptance.normal_provider_smoke_evidence(*case)


@pytest.mark.parametrize("summaries", [
    (DISCOVER_CONTEXT,), (CAPPED_CONTEXT,), (GET_CONTEXT, DISCOVER_CONTEXT),
    (DISCOVER_CONTEXT, DISCOVER_CONTEXT, GET_CONTEXT),
    (DISCOVER_CONTEXT, GET_CONTEXT, GET_CONTEXT),
    (DISCOVER_CONTEXT.replace("ciaobot", "other"), GET_CONTEXT),
    (DISCOVER_CONTEXT.replace("context", "task"), GET_CONTEXT),
    (DISCOVER_CONTEXT + ";other()", GET_CONTEXT),
    (DISCOVER_CONTEXT + '.items.filter(x=>x.path.endsWith(".context"))', GET_CONTEXT),
    (DISCOVER_CONTEXT, SERIALIZE_CONTEXT), (DISCOVER_CONTEXT, CAPPED_CONTEXT),
    (DISCOVER_CONTEXT[:-1], GET_CONTEXT), (DISCOVER_CONTEXT, GET_CONTEXT[:-1]),
    (GET_CONTEXT + ";other()",), ("get",),
    (DISCOVER_CONTEXT, CAPPED_CONTEXT[:-1]), (DISCOVER_CONTEXT, CAPPED_CONTEXT + "ore()"),
    (DISCOVER_CONTEXT, CAPPED_CONTEXT.replace(".m", ".x")),
    (DISCOVER_CONTEXT, SERIALIZE_CONTEXT.replace("get", "set")),
    (DISCOVER_CONTEXT, SERIALIZE_CONTEXT.replace("(x)", "(y)")),
    (DISCOVER_CONTEXT, SERIALIZE_CONTEXT.replace("(x)", "(x,other())")),
    (DISCOVER_CONTEXT, SERIALIZE_CONTEXT.replace(";return", ";other();return")),
    (DISCOVER_CONTEXT, SERIALIZE_CONTEXT + ";other()"),
])
def test_normal_smoke_refuses_other_code_or_call_sequences(summaries):
    with pytest.raises(ValueError):
        acceptance.normal_provider_smoke_evidence(*opencode_smoke_case(*summaries))


def test_normal_smoke_discovery_requires_two_distinct_complete_clean_calls():
    case = opencode_smoke_case(DISCOVER_CONTEXT, GET_CONTEXT)
    events = case[5]
    with pytest.raises(ValueError):
        acceptance.normal_smoke_exchange(events, "chat1", acceptance.normal_smoke_prompt("opencode", "mcp"),
                                         "session1", None, "claude")
    for change in (
        {"toolCallId": "call0"}, {"ciao": {"shell": True}}, {"ciao": {"is_error": True}},
    ):
        changed = [dict(e, **change) if e.get("toolCallId") == "call1" else e for e in events]
        with pytest.raises(ValueError):
            acceptance.normal_provider_smoke_evidence(*case[:5], changed, case[6])
    for call in ("call0", "call1"):
        reply = next(e for e in events if e.get("toolCallId") == call and e["type"] == "TOOL_CALL_RESULT")
        for replacement in ([], [reply, reply], [dict(reply, ciao={"is_error": True})],
                            [dict(reply, ciao={"tool_name": "context" if call == "call0" else "bash"})]):
            i = events.index(reply)
            with pytest.raises(ValueError):
                changed = events[:i] + replacement + events[i + 1:]
                acceptance.normal_provider_smoke_evidence(*case[:5], changed, case[6])


@pytest.mark.parametrize("offset", [0, 1, 2, 3])
def test_normal_smoke_checks_every_start_and_refinement(offset):
    case = opencode_smoke_case(DISCOVER_CONTEXT, GET_CONTEXT)
    events = case[5]
    start = [e for e in events if e["type"] == "TOOL_CALL_START"][offset]
    for meta in (None, {"tool_input": "other()"}, {"tool_input": None},
                 {"tool_input": DISCOVER_CONTEXT if offset != 1 else GET_CONTEXT}):
        changed = start.copy()
        if meta is None:
            del changed["ciao"]
        else:
            changed["ciao"] = meta
        with pytest.raises(ValueError):
            acceptance.normal_provider_smoke_evidence(
                *case[:5], [changed if e is start else e for e in events], case[6])
    if offset in (1, 3):
        with pytest.raises(ValueError):
            acceptance.normal_provider_smoke_evidence(
                *case[:5], [dict(e, ciao={}) if e is start else e for e in events], case[6])


@pytest.mark.parametrize("summary", ["", "get", '{"action":"get"}', '{"input":"get"}'])
def test_smoke_input_matches_broker_and_history_encoding(summary):
    from ciao.web.conversation_events import Conversation

    events = Conversation("chat1").publish(dict(type="tool_use", tool_name="context", tool_input=summary))
    delta = next(e["delta"] for e in events if e["type"] == "TOOL_CALL_ARGS")
    assert acceptance.smoke_argument_matches(summary, delta)
    assert acceptance.smoke_argument_matches(summary, json.dumps(json.loads(delta), ensure_ascii=False))
    assert not acceptance.smoke_argument_matches('{"action":"set","action":"get"}', '{"action": "get"}')


def test_normal_smoke_rejects_incomplete_or_ambiguous_events():
    prompt = acceptance.NORMAL_SMOKE_PROMPTS["mcp"]
    events = smoke_events("codex", effective_model="model1", session_id="session1")
    start, echo, opening, first, second, closing, finish = events
    result = finish["result"]

    def check(rows):
        return acceptance.normal_smoke_exchange(rows, "chat1", prompt, "session1", "model1")

    assert check(events) == "chat1 codex"
    for rows in (
        [{"role": "user", "content": prompt}, {"role": "assistant", "content": "chat1 codex"}],
        [{"type": "MESSAGES_SNAPSHOT", "messages": []}, *events],
        events + events, [start, echo, *events[1:]], [*events, finish],
        [*events[:-1], *events[2:]], [start, echo, first, opening, second, closing, finish],
        [*events[:3], None, *events[3:]], [*events[:3], {"type": "RUN_ERROR"}, *events[3:]],
        [*events[:2], {"type": "CUSTOM", "name": "ciao.prompt_cancelled"}, *events[2:]],
        [*events[:2], {"type": "CUSTOM", "name": "ciao.tool_denied"}, *events[2:]],
        [*events[:2], {"type": "TOOL_CALL_START", "toolCallId": "x"}, *events[2:]],
        [*events[:2], {"type": "REASONING_START", "messageId": "r"}, *events[2:]],
    ):
        with pytest.raises(ValueError):
            check(rows)
    for index in range(len(events)):
        with pytest.raises(ValueError):
            check(events[:index] + events[index + 1:])
    for event, change in (
        (start, {"threadId": "other"}), (start, {"runId": ""}),
        (echo, {"value": {"text": "wrong", "turn_index": 0}}),
        (echo, {"value": {"text": prompt, "turn_index": 1}}),
        (opening, {"role": "user"}), (opening, {"subagentRunId": "child"}),
        (first, {"messageId": "foreign"}), (first, {"delta": 1}),
        (first, {"ciao": {"is_error": True}}), (closing, {"messageId": ""}),
        (finish, {"runId": "other"}), (finish, {"threadId": "other"}),
        (finish, {"outcome": {"type": "cancelled"}}), (finish, {"result": None}),
        (finish, {"result": dict(result, text="other")}),
        (finish, {"result": dict(result, stopped=True)}),
        (finish, {"result": dict(result, turn_index=1)}),
        (finish, {"result": dict(result, session_id="other")}),
        (finish, {"result": dict(result, effective_model="other")}),
        (finish, {"usage": [{"model": "other"}]}),
    ):
        with pytest.raises(ValueError):
            check([dict(e, **change) if e is event else e for e in events])


def test_normal_provider_smoke_requires_unique_receipt_and_persisted_success():
    row = {"surface": "mcp", "tool": "context_get", "status": "ok",
           "error_code": "", "provider": "codex", "chat_id": "chat1", "token_id": "t1"}
    detail = {"chat_id": "chat1", "provider": "codex", "user_turn_count": 1,
              "session_id": "session1", "last_error": "", "actions": []}
    messages = smoke_events("codex")
    saved = {"provider": "codex", "session_id": "session1", "user_turn_count": 1,
             "turn_owner": "", "last_response_status": "success", "last_error": "",
             "last_response": "chat1 codex"}
    assert acceptance.normal_provider_smoke_evidence([row], "codex", "chat1", "mcp",
                                                       detail, messages, saved) is None
    for rows in ([], [row, row], [{**row, "tool": "vault_search"}],
                 [{**row, "surface": "cli"}], [row, {**row, "status": "error"}],
                 [row, {**row, "chat_id": "other", "surface": "mcp"}]):
        with pytest.raises(ValueError):
            acceptance.normal_provider_smoke_evidence(rows, "codex", "chat1", "mcp",
                                                       detail, messages, saved)
    for changed in ({**saved, "last_response_status": "error"},
                    {**saved, "last_response": "other codex"},
                    {**saved, "session_id": "different"}, {**saved, "user_turn_count": 2}):
        with pytest.raises(ValueError):
            acceptance.normal_provider_smoke_evidence([row], "codex", "chat1", "mcp",
                                                       detail, messages, changed)
    with pytest.raises(ValueError):
        acceptance.normal_provider_smoke_evidence([row], "codex", "chat1", "mcp",
            detail, [messages[0], {**messages[1], "is_error": True}, *messages[2:]], saved)
    with pytest.raises(ValueError):
        acceptance.normal_provider_smoke_evidence([row], "codex", "chat1", "cli",
                                                   detail, messages, saved)
    chosen = "opencode/big-pickle"
    with_model = {**detail, "model": chosen}
    saved_model = {**saved, "model": chosen}
    reported = smoke_events("codex", effective_model=chosen)
    acceptance.normal_provider_smoke_evidence([row], "codex", "chat1", "mcp",
                                               with_model, reported, saved_model, model=chosen)
    with pytest.raises(ValueError):
        acceptance.normal_provider_smoke_evidence([row], "codex", "chat1", "mcp",
                    {**with_model, "model": "wrong"}, reported, saved_model, model=chosen)
    with pytest.raises(ValueError):
        acceptance.normal_provider_smoke_evidence([row], "codex", "chat1", "mcp",
                    with_model, reported, {**saved_model, "model": "wrong"}, model=chosen)
    with pytest.raises(ValueError):
        acceptance.normal_provider_smoke_evidence([row], "codex", "chat1", "mcp",
                    with_model, smoke_events("codex", effective_model="wrong"),
                    saved_model, model=chosen)
    acceptance.normal_provider_smoke_evidence([row], "codex", "chat1", "mcp",
                                               with_model, messages, saved_model, model=chosen)


def test_normal_smoke_command_uses_normal_supervisor(tmp_path, monkeypatch):
    monkeypatch.setattr(acceptance, "validate_scratch_root", lambda path: path)
    calls = []
    monkeypatch.setattr(acceptance, "normal_probe", lambda *args, **kwargs: calls.append((args, kwargs)))
    monkeypatch.setattr(sys, "argv", ["harness", "normal-smoke", "--root", str(tmp_path / "scratch"),
        "--app", str(tmp_path / "app"), "--port", "1234", "--candidate-sha", "a" * 40,
        "--provider", "codex", "--expect-surface", "mcp", "--provider-path", str(tmp_path),
        "--codex-home", str(tmp_path), "--model", "opencode/big-pickle"])
    assert acceptance.main() == 0
    assert calls[0][1]["smoke"]["provider"] == "codex"
    assert calls[0][1]["smoke"]["expect_surface"] == "mcp"
    assert calls[0][1]["smoke"]["model"] == "opencode/big-pickle"


def test_normal_smoke_accepts_explicit_opencode_data_home_without_db(tmp_path, monkeypatch):
    monkeypatch.setattr(acceptance, "validate_scratch_root", lambda path: path)
    calls = []
    monkeypatch.setattr(acceptance, "normal_probe", lambda *a, **kw: calls.append(kw))
    monkeypatch.setattr(sys, "argv", ["harness", "normal-smoke", "--root", str(tmp_path / "scratch"),
        "--app", str(tmp_path / "app"), "--port", "1234", "--candidate-sha", "a" * 40,
        "--provider", "opencode", "--expect-surface", "mcp", "--provider-path", str(tmp_path),
        "--opencode-data-home", str(tmp_path)])
    assert acceptance.main() == 0
    assert calls[0]["smoke"]["opencode_data_home"] == str(tmp_path)
    assert calls[0]["smoke"]["opencode_db"] is None


@pytest.mark.parametrize("provider,surface,expire,model,bad_model", [
    ("codex", "mcp", False, None, False), ("claude", "mcp", False, None, False),
    ("opencode", "mcp", False, "opencode/big-pickle", False),
    ("opencode", "mcp", True, "opencode/big-pickle", False),
    ("opencode", "mcp", False, "opencode/big-pickle", True)])
def test_synthetic_normal_smoke_sends_one_turn_and_checks_signed_readback(
        tmp_path, monkeypatch, provider, surface, expire, model, bad_model):
    (tmp_path / "workspace/.runtime").mkdir(parents=True)
    token = tmp_path / "workspace/.env"
    token.write_text("PWA_AUTH_TOKEN=scratch-token\n")
    token.chmod(0o600)
    state = tmp_path / "state"
    state.mkdir()
    frame = {"pid": 42, "startup_id": "generation", "tls_port": 12345,
             "tls_cert_sha256": "a" * 64}
    record = {"schema": 1, "pid": 42, "port": 1234, "startup_id": "generation",
              "tls_port": 12345, "bootstrap": False,
              "workspace": str((tmp_path / "workspace").resolve())}
    (state / "ready.json").write_text(json.dumps(record))
    (state / "ready.json").chmod(0o600)
    phase = {"sent": False}
    clock = [1.0]
    calls = []
    initial = {"provider": provider, "session_id": "", "user_turn_count": 0,
               "turn_owner": "", "last_response_status": "", "last_error": ""}
    saved = {"provider": provider, "session_id": "session1", "user_turn_count": 1,
             "turn_owner": "", "last_response_status": "success", "last_error": "",
             "last_response": f"chat1 {provider}"}
    initial_detail = {"chat_id": "chat1", "project_id": "project1", "provider": provider,
                      "user_turn_count": 0, "session_id": "", "last_error": "", "actions": []}
    detail = {**initial_detail, "user_turn_count": 1, "session_id": "session1"}
    if model:
        initial["model"] = saved["model"] = initial_detail["model"] = detail["model"] = model
    row = {"surface": surface, "tool": "context_get", "status": "ok", "error_code": "",
           "provider": provider, "chat_id": "chat1", "token_id": "token-id"}
    monkeypatch.setattr(acceptance, "process_exited", lambda child: False)
    monkeypatch.setattr(acceptance.time, "monotonic", lambda: clock[0])
    def scratch_state(path):
        if expire and not phase["sent"]:
            clock[0] = 10.0
        return {"chats": {"chat1": saved if phase["sent"] else initial}}
    monkeypatch.setattr(acceptance, "normal_scratch_json", scratch_state)
    monkeypatch.setattr(acceptance, "normal_smoke_telemetry",
                        lambda path, missing_ok=False: [dict(row)] if phase["sent"] else [])
    def request(port, pin, method, path, body=b"", cookie=None, before_send=None, deadline=None):
        assert (port, pin) == (12345, "a" * 64)
        assert deadline == 10.0
        before_send()
        calls.append((method, path, body))
        if path == "/api/startup-status":
            return {"pid": 42, "startup_id": "generation"}, []
        if path == "/api/auth":
            return {"ok": True}, ["ciao_session=signed; Path=/; Secure; HttpOnly"]
        if path == "/api/auth/check":
            return {"ok": True}, []
        if path == "/api/projects":
            return {"project_id": "project1"}, []
        if path == "/api/projects/project1/chats":
            assert json.loads(body)["provider"] == provider
            assert json.loads(body).get("model") == model
            return {"chat_id": "chat1", "model": "other" if bad_model else model}, []
        if path == "/api/chats/chat1/prompt":
            assert not phase["sent"] and json.loads(body) == {"prompt": acceptance.normal_smoke_prompt(provider, surface)}
            phase["sent"] = True
            return {"ok": True, "chat_id": "chat1"}, []
        if path == "/api/chats/chat1/messages":
            return (smoke_events(provider) if phase["sent"] else phase.get("prior", [])), []
        if path == "/api/chats/chat1":
            return (detail if phase["sent"] else initial_detail), []
        pytest.fail("unexpected route")
    monkeypatch.setattr(acceptance, "normal_pinned_request", request)
    if expire or bad_model:
        with pytest.raises(ValueError):
            acceptance.normal_auth_check(tmp_path, state, types.SimpleNamespace(pid=42), frame, 1234,
                    smoke={"provider": provider, "expect_surface": surface, "model": model}, deadline=10.0)
        assert not phase["sent"]
        assert all(not path.endswith("/prompt") for _, path, _ in calls)
        return
    phase["prior"] = [{"type": "RUN_STARTED", "threadId": "chat1", "runId": "prior"}]
    with pytest.raises(ValueError, match="earlier messages"):
        acceptance.normal_auth_check(tmp_path, state, types.SimpleNamespace(pid=42), frame, 1234,
            smoke={"provider": provider, "expect_surface": surface, "model": model}, deadline=10.0)
    assert not phase["sent"]
    del phase["prior"]
    after_cleanup = acceptance.normal_auth_check(tmp_path, state, types.SimpleNamespace(pid=42), frame, 1234,
                                 smoke={"provider": provider, "expect_surface": surface, "model": model},
                                 deadline=10.0)
    after_cleanup()
    assert sum(path.endswith("/prompt") for _, path, _ in calls) == 1
    assert all(b"scratch-token" not in body for _, path, body in calls if path != "/api/auth")
    if model:
        assert all(model.encode() not in body for _, path, body in calls
                   if path != "/api/projects/project1/chats")
    row["status"] = "error"
    with pytest.raises(ValueError, match="shutdown"):
        after_cleanup()
    row["status"] = "ok"
    phase["sent"] = False
    with pytest.raises(ValueError, match="shutdown"):
        after_cleanup()


@pytest.mark.parametrize("reason,stage", [
    ("Authentication required PRIVATE-ACCOUNT", "authentication reported"),
    ("Insufficient credits PRIVATE-ACCOUNT", "credits or quota reported"),
    ("unrecognized PRIVATE-ACCOUNT", "provider turn failed"),
])
def test_normal_provider_error_classification_never_exposes_details(reason, stage):
    assert acceptance.normal_provider_error_stage(reason) == stage
    assert "PRIVATE-ACCOUNT" not in acceptance.normal_provider_error_stage(reason)


def test_normal_smoke_reports_fixed_classified_stage_without_account_details(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(acceptance, "validate_scratch_root", lambda path: path)
    def blocked(*args, **kwargs):
        raise acceptance.NormalSmokeBlocked(acceptance.normal_provider_error_stage(
            "Authentication required PRIVATE-ACCOUNT"))
    monkeypatch.setattr(acceptance, "normal_probe", blocked)
    monkeypatch.setattr(sys, "argv", ["harness", "normal-smoke", "--root", str(tmp_path / "scratch"),
        "--app", str(tmp_path / "app"), "--port", "1234", "--candidate-sha", "a" * 40,
        "--provider", "codex", "--expect-surface", "mcp", "--provider-path", str(tmp_path),
        "--codex-home", str(tmp_path)])
    assert acceptance.main() == 2
    result = capsys.readouterr()
    assert result.err == "Normal provider smoke blocked: authentication reported.\n"
    assert "PRIVATE-ACCOUNT" not in result.out + result.err


@pytest.mark.parametrize("error", [ValueError("PRIVATE-CONTENT"),
    UnicodeDecodeError("utf8", b"PRIVATE-CONTENT\xff", 15, 16, "PRIVATE-CONTENT")])
def test_normal_smoke_diagnostics_never_print_private_exception(tmp_path, monkeypatch, capsys, error):
    monkeypatch.setattr(acceptance, "validate_scratch_root", lambda path: path)
    monkeypatch.setattr(acceptance, "normal_probe", lambda *args, **kwargs: (_ for _ in ()).throw(error))
    monkeypatch.setattr(sys, "argv", ["harness", "normal-smoke", "--root", str(tmp_path / "scratch"),
        "--app", str(tmp_path / "app"), "--port", "1234", "--candidate-sha", "a" * 40,
        "--provider", "codex", "--expect-surface", "mcp", "--provider-path", str(tmp_path),
        "--codex-home", str(tmp_path)])
    assert acceptance.main() == 2
    output = capsys.readouterr()
    assert "PRIVATE-CONTENT" not in output.out + output.err
    assert "Normal provider smoke blocked" in output.err


def test_normal_smoke_preflight_diagnostic_is_fixed(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(acceptance, "validate_scratch_root", lambda path: path)
    def bad_routing(*args, **kwargs):
        raise ValueError("PRIVATE-CONTENT")
    monkeypatch.setattr(acceptance, "normal_provider_environment", bad_routing)
    monkeypatch.setattr(sys, "argv", ["harness", "normal-smoke", "--root", str(tmp_path / "scratch"),
        "--app", str(tmp_path / "app"), "--port", "1234", "--candidate-sha", "a" * 40,
        "--provider", "codex", "--expect-surface", "mcp", "--provider-path", str(tmp_path),
        "--codex-home", str(tmp_path)])
    assert acceptance.main() == 2
    output = capsys.readouterr()
    assert output.err == "Normal provider smoke blocked: preflight.\n"
    assert "PRIVATE-CONTENT" not in output.out


def test_normal_smoke_does_not_launch_if_setup_exhausted_lifetime(tmp_path, monkeypatch):
    clock = [1.0]
    monkeypatch.setattr(acceptance.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(acceptance, "validate_scratch_root", lambda root: root)
    monkeypatch.setattr(acceptance, "verify_normal_package", lambda *args: (tmp_path / "engine", "ad-hoc"))
    def prepare(root, *args):
        (root / "workspace/.runtime").mkdir(parents=True)
        clock[0] = 11.0
        return {}
    monkeypatch.setattr(acceptance, "prepare", prepare)
    monkeypatch.setattr(acceptance, "normal_provider_environment", lambda env, *a, **kw: env)
    monkeypatch.setattr(acceptance, "launch_normal", lambda *a: pytest.fail("engine must not launch"))
    with pytest.raises(ValueError, match="deadline"):
        acceptance.normal_probe(tmp_path / "scratch", tmp_path / "app", 1234, 10, "a" * 40,
                                smoke={"provider": "opencode", "provider_path": ["/bin"]})


def test_normal_identity_requires_pipe_record_and_probe_agreement(tmp_path):
    frame = {"pid": 42, "startup_id": "generation", "tls_port": 12345,
             "tls_cert_sha256": "a" * 64}
    record = {"schema": 1, "pid": 42, "startup_id": "generation",
              "tls_port": 12345, "port": 1234, "bootstrap": False,
              "workspace": str(tmp_path.resolve())}
    status = {"pid": 42, "startup_id": "generation"}
    acceptance.verify_normal_identity(frame, record, status, 42, 1234, tmp_path)
    for changed in ({**frame, "pid": 43}, {**frame, "tls_cert_sha256": "bad"},
                    {**frame, "startup_id": "other"}):
        with pytest.raises(ValueError):
            acceptance.verify_normal_identity(changed, record, status, 42, 1234, tmp_path)
    with pytest.raises(ValueError):
        acceptance.verify_normal_identity(frame, record, {**status, "pid": 43}, 42, 1234, tmp_path)
    with pytest.raises(ValueError):
        acceptance.verify_normal_identity(frame, {**record, "tls_port": 12346}, status, 42, 1234, tmp_path)


def test_normal_package_checks_seal_engine_and_commit(tmp_path, monkeypatch):
    import json
    app = tmp_path / "Ciaobot.app"
    engine = app / "Contents/Resources/engine"
    engine.mkdir(parents=True)
    commit = "a" * 40
    (engine / "provenance.json").write_text(json.dumps({"source": {"commit": commit}}))
    calls = []
    def run(argv, **kwargs):
        calls.append(argv)
        return types.SimpleNamespace(stdout="", stderr="Signature=adhoc\n")
    monkeypatch.setattr(acceptance.subprocess, "run", run)
    assert acceptance.verify_normal_package(app, commit) == (engine, "ad-hoc")
    assert calls[0] == ["/usr/bin/codesign", "--verify", "--deep", "--strict", str(app)]
    assert calls[1][-2:] == ["check", str(engine)]
    with pytest.raises(ValueError, match="commit mismatch"):
        acceptance.verify_normal_package(app, "b" * 40)


def test_normal_probe_pin_mismatch_sends_no_http(monkeypatch):
    class Connection:
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def settimeout(self, timeout): pass
        def getpeercert(self, binary_form): return b"wrong certificate"
        def sendall(self, data): pytest.fail("must not send request on pin mismatch")
    class Context:
        def wrap_socket(self, sock, server_hostname): return Connection()
    monkeypatch.setattr(acceptance.ssl, "_create_unverified_context", lambda: Context())
    monkeypatch.setattr(acceptance.socket, "create_connection", lambda *args, **kwargs: Connection())
    with pytest.raises(ValueError, match="pin"):
        acceptance.normal_pinned_status(12345, "a" * 64)
    with pytest.raises(ValueError, match="pin"):
        acceptance.normal_pinned_request(12345, "a" * 64, "POST", "/api/auth",
                                         body=b'{"token":"secret"}')
    with pytest.raises(ValueError, match="pin"):
        acceptance.normal_pinned_request(12345, "a" * 64, "GET", "/api/auth/check",
                                         cookie="ciao_session=secret")


def test_normal_pinned_request_checks_budget_after_handshake_before_secret(monkeypatch):
    import hashlib
    clock = [1.0]
    class Connection:
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def settimeout(self, timeout): assert 0 < timeout <= 2
        def getpeercert(self, binary_form): return b"certificate"
        def sendall(self, data): pytest.fail("expired request transmitted a secret")
    class Context:
        def wrap_socket(self, sock, server_hostname): return Connection()
    monkeypatch.setattr(acceptance.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(acceptance.ssl, "_create_unverified_context", lambda: Context())
    def connect(address, timeout):
        assert timeout == 2
        return Connection()
    monkeypatch.setattr(acceptance.socket, "create_connection", connect)
    def expire():
        clock[0] = 3.0
    with pytest.raises(ValueError, match="deadline"):
        acceptance.normal_pinned_request(12345, hashlib.sha256(b"certificate").hexdigest(),
            "POST", "/api/auth", body=b'{"token":"secret"}', before_send=expire, deadline=3.0)


def test_normal_auth_refuses_changed_generation_before_sending_secret(tmp_path, monkeypatch):
    import json
    (tmp_path / "workspace").mkdir()
    token = tmp_path / "workspace/.env"
    token.write_text("PWA_AUTH_TOKEN=private-token\n")
    token.chmod(0o600)
    state = tmp_path / "state"
    state.mkdir()
    frame = {"pid": 42, "startup_id": "generation", "tls_port": 12345,
             "tls_cert_sha256": "a" * 64}
    (state / "ready.json").write_text(json.dumps({
        "schema": 1, "pid": 42, "port": 1234, "startup_id": "other",
        "tls_port": 12345, "bootstrap": False, "workspace": str((tmp_path / "workspace").resolve())}))
    (state / "ready.json").chmod(0o600)
    monkeypatch.setattr(acceptance, "process_exited", lambda child: False)
    monkeypatch.setattr(acceptance, "normal_pinned_request",
                        lambda *args, **kwargs: pytest.fail("must not send secret"))
    with pytest.raises(ValueError):
        acceptance.normal_auth_check(tmp_path, state, types.SimpleNamespace(pid=42), frame, 1234)


def test_normal_token_requires_private_owned_regular_file(tmp_path):
    (tmp_path / "workspace").mkdir()
    path = tmp_path / "workspace/.env"
    path.write_text("PWA_AUTH_TOKEN=secret\n")
    path.chmod(0o600)
    assert acceptance.normal_private_token(tmp_path) == "secret"
    path.chmod(0o644)
    with pytest.raises(ValueError):
        acceptance.normal_private_token(tmp_path)
    path.unlink()
    path.symlink_to(tmp_path / "elsewhere")
    with pytest.raises((ValueError, OSError)):
        acceptance.normal_private_token(tmp_path)


def test_normal_transport_refuses_redirect_and_never_uses_proxy(monkeypatch):
    import hashlib
    class Connection:
        sent = b""
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def getpeercert(self, binary_form): return b"certificate"
        def settimeout(self, timeout): pass
        def sendall(self, data): self.sent += data
        def recv(self, size):
            data, self.data = self.data, b""
            return data
    conn = Connection()
    conn.data = b"HTTP/1.1 302 Found\r\nLocation: https://elsewhere/\r\nContent-Length: 0\r\n\r\n"
    class Context:
        def wrap_socket(self, sock, server_hostname): return conn
    monkeypatch.setattr(acceptance.ssl, "_create_unverified_context", lambda: Context())
    def connect(address, timeout):
        assert address == ("127.0.0.1", 12345)
        return conn
    monkeypatch.setattr(acceptance.socket, "create_connection", connect)
    with pytest.raises(ValueError, match="refused"):
        acceptance.normal_pinned_request(12345, hashlib.sha256(b"certificate").hexdigest(),
                                         "GET", "/api/auth/check", cookie="ciao_session=secret")
    assert b"Origin: https://127.0.0.1:12345\r\n" in conn.sent
    assert b"Cookie: ciao_session=secret\r\n" in conn.sent


def test_normal_transport_allows_exact_prompt_and_messages_only(monkeypatch):
    import hashlib
    class Connection:
        sent = b""
        data = b'HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{"ok":true}'
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def getpeercert(self, binary_form): return b"certificate"
        def settimeout(self, timeout): pass
        def sendall(self, data): self.sent += data
        def recv(self, size):
            data, self.data = self.data, b""
            return data
    conn = Connection()
    class Context:
        def wrap_socket(self, sock, server_hostname): return conn
    monkeypatch.setattr(acceptance.ssl, "_create_unverified_context", lambda: Context())
    monkeypatch.setattr(acceptance.socket, "create_connection", lambda *args, **kwargs: conn)
    pin = hashlib.sha256(b"certificate").hexdigest()
    result, _ = acceptance.normal_pinned_request(12345, pin, "POST", "/api/chats/chat1/prompt",
                                                   body=b"{}", cookie="ciao_session=secret")
    assert result == {"ok": True}
    assert conn.sent.startswith(b"POST /api/chats/chat1/prompt HTTP/1.1\r\n")
    with pytest.raises(ValueError, match="unsupported"):
        acceptance.normal_pinned_request(12345, pin, "POST", "/api/chats/../prompt",
                                         body=b"{}", cookie="ciao_session=secret")


def test_normal_auth_checks_each_checkpoint_without_disclosing_token(tmp_path, monkeypatch, capsys):
    import json
    (tmp_path / "workspace").mkdir()
    token = tmp_path / "workspace/.env"
    token.write_text("PWA_AUTH_TOKEN=private-token\n")
    token.chmod(0o600)
    state = tmp_path / "state"
    state.mkdir()
    frame = {"pid": 42, "startup_id": "generation", "tls_port": 12345,
             "tls_cert_sha256": "a" * 64}
    record = {"schema": 1, "pid": 42, "port": 1234, "startup_id": "generation",
              "tls_port": 12345, "bootstrap": False, "workspace": str((tmp_path / "workspace").resolve())}
    (state / "ready.json").write_text(json.dumps(record))
    (state / "ready.json").chmod(0o600)
    monkeypatch.setattr(acceptance, "process_exited", lambda child: False)
    calls = []
    def request(port, pin, method, path, body=b"", cookie=None, before_send=None):
        if before_send:
            before_send()
        calls.append((method, path, body, cookie))
        if path == "/api/startup-status":
            return {"pid": 42, "startup_id": "generation"}, []
        if path == "/api/auth":
            return {"ok": True}, ["ciao_session=signed-private; Path=/; Secure; HttpOnly; SameSite=lax"]
        if path == "/api/projects":
            return {"project_id": "project1"}, []
        if path == "/api/projects/project1/chats":
            return {"chat_id": "chat1"}, []
        if path == "/api/chats/chat1":
            return {"chat_id": "chat1", "project_id": "project1", "provider": "codex",
                    "user_turn_count": 0, "session_id": None, "actions": []}, []
        return {"ok": True}, []
    monkeypatch.setattr(acceptance, "normal_pinned_request", request)
    acceptance.normal_auth_check(tmp_path, state, types.SimpleNamespace(pid=42), frame, 1234)
    assert [call[1] for call in calls] == [
        "/api/startup-status", "/api/auth", "/api/startup-status", "/api/auth/check",
        "/api/startup-status", "/api/projects",
        "/api/startup-status", "/api/projects/project1/chats",
        "/api/startup-status", "/api/chats/chat1"]
    assert calls[3][3] == "ciao_session=signed-private"
    assert "private-token" not in capsys.readouterr().out


def test_normal_auth_refuses_cookie_after_generation_changes(tmp_path, monkeypatch):
    import json
    (tmp_path / "workspace").mkdir()
    token = tmp_path / "workspace/.env"
    token.write_text("PWA_AUTH_TOKEN=private-token\n")
    token.chmod(0o600)
    state = tmp_path / "state"
    state.mkdir()
    record = {"schema": 1, "pid": 42, "port": 1234, "startup_id": "generation",
              "tls_port": 12345, "bootstrap": False, "workspace": str((tmp_path / "workspace").resolve())}
    path = state / "ready.json"
    path.write_text(json.dumps(record))
    path.chmod(0o600)
    frame = {"pid": 42, "startup_id": "generation", "tls_port": 12345,
             "tls_cert_sha256": "a" * 64}
    monkeypatch.setattr(acceptance, "process_exited", lambda child: False)
    calls = []
    def request(port, pin, method, route, body=b"", cookie=None, before_send=None):
        before_send()
        calls.append(route)
        assert cookie is None
        if route == "/api/startup-status":
            return {"pid": 42, "startup_id": "generation"}, []
        path.write_text(json.dumps({**record, "startup_id": "new-generation"}))
        return {"ok": True}, ["ciao_session=signed; Path=/; Secure; HttpOnly"]
    monkeypatch.setattr(acceptance, "normal_pinned_request", request)
    with pytest.raises(ValueError, match="generation"):
        acceptance.normal_auth_check(tmp_path, state, types.SimpleNamespace(pid=42), frame, 1234)
    assert calls == ["/api/startup-status", "/api/auth"]


def test_normal_launch_uses_exact_entry_and_inherited_pipe(tmp_path, monkeypatch):
    (tmp_path / "home").mkdir()
    calls = []
    class Child:
        pid = 42
    def popen(cmd, **kwargs):
        calls.append((cmd, kwargs))
        return Child()
    monkeypatch.setattr(acceptance.subprocess, "Popen", popen)
    monkeypatch.setattr(acceptance, "group_has_live_members", lambda pgid: pgid == acceptance.os.getpgrp())
    child, read_fd = acceptance.launch_normal(tmp_path, tmp_path / "engine", 1234, {"HOME": "scratch"})
    try:
        cmd, kwargs = calls[0]
        assert cmd == ["/usr/bin/sandbox-exec", "-p", acceptance.NORMAL_ENGINE_PROFILE,
                       str(tmp_path / "engine/bin/ciao"), "run", "--app-engine",
                       "--app-engine-ready-fd", str(kwargs["pass_fds"][0])]
        assert not kwargs.get("shell")
        assert kwargs["env"] == {"HOME": "scratch"}
        assert kwargs["cwd"] == tmp_path / "home"
        assert kwargs["start_new_session"] is True
        assert child.pid == 42
    finally:
        acceptance.os.close(read_fd)


@pytest.mark.parametrize("failure", [FileNotFoundError, PermissionError])
def test_normal_launch_never_retries_without_sandbox(tmp_path, monkeypatch, failure):
    calls = []
    def deny(cmd, **kwargs):
        calls.append(cmd[0])
        raise failure()
    monkeypatch.setattr(acceptance.subprocess, "Popen", deny)
    monkeypatch.setattr(acceptance, "group_has_live_members", lambda _: True)
    with pytest.raises(failure):
        acceptance.launch_normal(tmp_path, tmp_path / "engine", 1234, {})
    assert calls == ["/usr/bin/sandbox-exec"]


def test_normal_launch_requires_supervisor_process_inspection(tmp_path, monkeypatch):
    def deny(pgid):
        raise PermissionError()
    monkeypatch.setattr(acceptance, "group_has_live_members", deny)
    monkeypatch.setattr(acceptance.subprocess, "Popen", lambda *a, **kw: pytest.fail("unexpected launch"))
    with pytest.raises(PermissionError):
        acceptance.launch_normal(tmp_path, tmp_path / "engine", 1234, {})


def _denied_exec_hangs(program) -> bool:
    """Whether this Mac blocks a sandboxed exec without ever returning the refusal.

    Seen on macOS 27.0.1: a denied ``execv`` from Python never returns.
    """
    command = ["/usr/bin/sandbox-exec", "-p", acceptance.NORMAL_ENGINE_PROFILE, sys.executable, "-I", "-c",
               "import os, sys; os.execv(sys.argv[1], sys.argv[1:])", str(program)]
    try:
        probe = subprocess.run(command, capture_output=True, text=True, timeout=5)
    except subprocess.TimeoutExpired:
        return True
    assert "PermissionError" in probe.stderr, "the sandbox ran a denied program"
    return False


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS sandbox and process inspection")
def test_normal_engine_sandbox_inherits_pipe_and_denies_descendant_tailscale(tmp_path):
    import os
    import select
    import shutil
    import signal

    home = tmp_path / "home"
    home.mkdir()
    fake = home / "tailscale"
    shutil.copy("/usr/bin/true", fake)
    subprocess.run([fake], check=True)
    # CI must always prove the sandbox, so a runner with this hang fails there.
    if not os.environ.get("CI") and _denied_exec_hangs(fake):
        pytest.skip("this macOS never returns from a denied exec")
    entry = tmp_path / "engine/bin/ciao"
    entry.parent.mkdir(parents=True)
    entry.write_text(f"#!{sys.executable} -I\n" + '''
import json, os, signal, subprocess, sys
def denied():
    try:
        open("tailscale", "rb").close()
    except PermissionError:
        return True
    return False
descendant = """
import subprocess
try:
    subprocess.run(["./tailscale"], check=True)
except PermissionError:
    raise SystemExit(0)
raise SystemExit(1)
"""
subprocess.run([sys.executable, "-I", "-c", descendant], check=True)
os.write(int(sys.argv[-1]), json.dumps([os.getpid(), os.getpgrp(), os.getsid(0), denied()]).encode())
signal.pause()
''')
    entry.chmod(0o700)
    child, reader = acceptance.launch_normal(tmp_path, tmp_path / "engine", 1234, {"HOME": str(home)})
    try:
        assert select.select([reader], [], [], 10)[0]
        assert json.loads(os.read(reader, 512)) == [child.pid, child.pid, child.pid, True]
        assert acceptance.group_has_live_members(child.pid)
    finally:
        os.close(reader)
        acceptance.terminate_owned_group(child)
    assert child.returncode == -signal.SIGTERM
    assert not acceptance.group_has_live_members(child.pid)


def test_normal_pointer_targets_only_disposable_workspace(tmp_path):
    import json
    (tmp_path / "workspace/.runtime").mkdir(parents=True)
    state = acceptance.normal_pointer(tmp_path)
    pointer = state / "workspace.json"
    assert pointer.stat().st_mode & 0o777 == 0o600
    assert json.loads(pointer.read_text()) == {
        "schema": 1, "workspace": str((tmp_path / "workspace").resolve()),
        "runtime_root": str((tmp_path / "workspace/.runtime").resolve()),
    }


def test_normal_probe_cleans_owned_group_on_bad_readiness(tmp_path, monkeypatch):
    root = tmp_path / "scratch"
    engine = tmp_path / "engine"
    class Child:
        pid = 42
    child = Child()
    cleaned = []
    monkeypatch.setattr(acceptance, "validate_scratch_root", lambda path: path)
    monkeypatch.setattr(acceptance, "verify_normal_package", lambda *args: (engine, "ad-hoc"))
    def prepare(root, *args):
        (root / "workspace/.runtime").mkdir(parents=True)
        return {"HOME": str(root / "home")}
    monkeypatch.setattr(acceptance, "prepare", prepare)
    def launch(*args):
        reader, writer = acceptance.os.pipe()
        acceptance.os.write(writer, b"{}\n")
        acceptance.os.close(writer)
        return child, reader
    monkeypatch.setattr(acceptance, "launch_normal", launch)
    monkeypatch.setattr(acceptance, "process_exited", lambda child: False)
    monkeypatch.setattr(acceptance, "terminate_owned_group", lambda child: cleaned.append(child.pid))
    monkeypatch.setattr(acceptance, "normal_pinned_status", lambda *args: pytest.fail("no request"))
    with pytest.raises((ValueError, OSError)):
        acceptance.normal_probe(root, tmp_path / "app", 1234, 10, "a" * 40)
    assert cleaned == [42]


@pytest.mark.parametrize("provider_smoke", [False, True])
def test_normal_probe_cleans_owned_group_on_authenticated_check_failure(tmp_path, monkeypatch, provider_smoke):
    import json
    root = tmp_path / "scratch"
    engine = tmp_path / "engine"
    class Child:
        pid = 42
    cleaned = []
    monkeypatch.setattr(acceptance, "validate_scratch_root", lambda path: path)
    monkeypatch.setattr(acceptance, "verify_normal_package", lambda *args: (engine, "ad-hoc"))
    def prepare(root, *args):
        (root / "workspace/.runtime").mkdir(parents=True)
        return {}
    monkeypatch.setattr(acceptance, "prepare", prepare)
    monkeypatch.setattr(acceptance, "normal_provider_environment", lambda env, *a, **kw: env)
    def launch(*args):
        state = root / "home/Library/Application Support/Ciaobot/engine"
        frame = {"pid": 42, "startup_id": "generation", "tls_port": 12345,
                 "tls_cert_sha256": "a" * 64}
        (state / "ready.json").write_text(json.dumps({
            "schema": 1, "pid": 42, "port": 1234, "startup_id": "generation",
            "tls_port": 12345, "bootstrap": False,
            "workspace": str((root / "workspace").resolve())}))
        reader, writer = acceptance.os.pipe()
        acceptance.os.write(writer, json.dumps(frame).encode() + b"\n")
        acceptance.os.close(writer)
        return Child(), reader
    monkeypatch.setattr(acceptance, "launch_normal", launch)
    monkeypatch.setattr(acceptance, "process_exited", lambda child: False)
    monkeypatch.setattr(acceptance, "normal_pinned_status",
                        lambda *args, **kwargs: {"pid": 42, "startup_id": "generation"})
    def fail(*args):
        raise ValueError("authentication blocked")
    monkeypatch.setattr(acceptance, "normal_auth_check", fail)
    monkeypatch.setattr(acceptance, "terminate_owned_group", lambda child: cleaned.append(child.pid))
    with pytest.raises(ValueError, match="authentication blocked"):
        acceptance.normal_probe(root, tmp_path / "app", 1234, 10, "a" * 40, authenticated=True,
                                smoke=({"provider": "codex", "provider_path": ["/bin"],
                                        "expect_surface": "mcp"} if provider_smoke else None))
    assert cleaned == [42]


@pytest.mark.parametrize("when", ["launch", "waiting"])
def test_normal_probe_term_cleans_group_even_during_launch_and_teardown(tmp_path, when):
    import os
    import signal
    marker = tmp_path / "child-pid"
    script = r'''
import importlib.util, os, pathlib, signal, subprocess, sys, time
spec = importlib.util.spec_from_file_location("acceptance", sys.argv[1])
a = importlib.util.module_from_spec(spec); spec.loader.exec_module(a)
root, marker, when = pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3]), sys.argv[4]
a.validate_scratch_root = lambda p: p
a.verify_normal_package = lambda *args: (root / "engine", "ad-hoc")
def prepare(root, *args):
    (root / "workspace/.runtime").mkdir(parents=True)
    return {}
a.prepare = prepare
def launch(*args):
    reader, writer = os.pipe()
    child = a.spawn_owned_group([sys.executable, "-c", "import time; time.sleep(60)"], pass_fds=(writer,))
    os.close(writer)
    temporary = marker.with_suffix(".tmp")
    temporary.write_text(str(child.pid))
    temporary.replace(marker)
    if when == "launch":
        os.kill(os.getpid(), signal.SIGTERM)
    return child, reader
a.launch_normal = launch
exited = a.process_exited
def observed(child):
    (marker.parent / "waiting").touch()
    # The fixture leader sleeps beyond the probe deadline. Exercise real
    # signal handling and group cleanup on Linux without macOS-only kqueue.
    return exited(child) if sys.platform == "darwin" else False
a.process_exited = observed
cleanup = a.terminate_owned_group
def terminate(child):
    os.kill(os.getpid(), signal.SIGTERM)
    cleanup(child)
a.terminate_owned_group = terminate
try:
    a.normal_probe(root, root / "app", 1234, 10, "a" * 40)
except ValueError:
    sys.exit(0)
sys.exit(4)
'''
    worker = subprocess.Popen([sys.executable, "-c", script, str(SCRIPT),
                               str(tmp_path / "scratch"), str(marker), when],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    pid = None
    try:
        deadline = time.monotonic() + 10
        while not marker.exists() and worker.poll() is None and time.monotonic() < deadline:
            time.sleep(0.01)
        assert marker.exists()
        pid = int(marker.read_text())
        if when == "waiting":
            while not (tmp_path / "waiting").exists() and worker.poll() is None and time.monotonic() < deadline:
                time.sleep(0.01)
            assert (tmp_path / "waiting").exists()
            os.kill(worker.pid, signal.SIGTERM)
        _, stderr = worker.communicate(timeout=15)
        assert worker.returncode == 0, stderr.decode()
        assert not acceptance.group_has_live_members(pid)
        pid = None
    finally:
        if worker.poll() is None:
            worker.kill()
            worker.wait()
        if pid is not None and acceptance.group_has_live_members(pid):
            os.killpg(pid, signal.SIGKILL)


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


@pytest.mark.parametrize("fail_at", [1, 2])
def test_inspection_refusal_cleans_only_owned_group_and_still_fails(monkeypatch, fail_at):
    import os
    import signal
    calls = []
    inspections = []
    child = types.SimpleNamespace(pid=900001, returncode=None)
    def spawn(*args, **kwargs):
        assert kwargs["start_new_session"] is True
        return child
    def inspect(pgid):
        inspections.append(pgid)
        if len(inspections) >= fail_at:
            raise PermissionError("inspection refused")
        return True
    def wait(timeout):
        calls.append("wait")
        child.returncode = -signal.SIGKILL
    child.wait = wait
    monkeypatch.setattr(subprocess, "Popen", spawn)
    monkeypatch.setattr(acceptance, "group_has_live_members", inspect)
    monkeypatch.setattr(os, "killpg", lambda pid, sig: calls.append((pid, sig)))
    monkeypatch.setattr(time, "sleep", lambda seconds: None)
    launched = acceptance.spawn_owned_group(["synthetic"])
    with pytest.raises(PermissionError, match="inspection refused"):
        acceptance.terminate_owned_group(launched)
    assert calls == [(900001, signal.SIGTERM), (900001, signal.SIGKILL), "wait"]
    with pytest.raises(RuntimeError):
        acceptance.terminate_owned_group(launched)
    assert calls[-1] == "wait"


def test_inspection_failure_rechecks_ownership_before_escalation(monkeypatch):
    import os
    import signal
    child = types.SimpleNamespace(pid=900001, returncode=None)
    signals = []
    def denied(_):
        raise PermissionError("inspection refused")
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **kw: child)
    monkeypatch.setattr(acceptance, "group_has_live_members", denied)
    monkeypatch.setattr(os, "killpg", lambda pid, sig: signals.append((pid, sig)))
    monkeypatch.setattr(time, "sleep", lambda _: setattr(child, "returncode", 0))
    launched = acceptance.spawn_owned_group(["synthetic"])
    with pytest.raises(RuntimeError, match="invalid owned"):
        acceptance.terminate_owned_group(launched)
    assert signals == [(900001, signal.SIGTERM)]


@pytest.mark.parametrize("invalid", ["caller", "reaped", "changed", "unowned", "other_parent", "reserved"])
def test_failed_inspection_never_signals_unowned_groups(monkeypatch, invalid):
    import os
    child = types.SimpleNamespace(pid=900001, returncode=None)
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **kw: child)
    monkeypatch.setattr(os, "killpg", lambda *args: pytest.fail("unexpected signal"))
    def denied(_):
        raise PermissionError("inspection refused")
    monkeypatch.setattr(acceptance, "group_has_live_members", denied)
    if invalid == "caller":
        child.pid = os.getpgrp()
    elif invalid == "reserved":
        child.pid = 1
    if invalid != "unowned":
        acceptance.spawn_owned_group(["synthetic"])
    if invalid == "reaped":
        child.returncode = 0
    elif invalid == "changed":
        child.pid += 1
    elif invalid == "other_parent":
        monkeypatch.setattr(os, "getpid", lambda: 900002)
    with pytest.raises((RuntimeError, PermissionError)):
        acceptance.terminate_owned_group(child)


@pytest.mark.skipif(sys.platform != "darwin", reason="real Mac supervisor uses kqueue process notifications")
def test_real_group_cleanup_after_leader_exit(tmp_path):
    marker = tmp_path / "spawned"
    code = ("import subprocess,sys; "
            "subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); "
            "open(sys.argv[1], 'w').close()")
    child = acceptance.spawn_owned_group([sys.executable, "-c", code, str(marker)])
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
    assert calls == [{}]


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
