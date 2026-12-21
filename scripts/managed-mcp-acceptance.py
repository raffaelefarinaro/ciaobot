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


def normal_provider_environment(base, provider, paths, *, codex_home=None,
                                claude_config_dir=None, opencode_db=None, opencode_config=None,
                                opencode_data_home=None):
    """Construct explicit provider routing without opening or copying account files."""
    if provider not in ("codex", "claude", "opencode") or not paths:
        raise ValueError("one provider and at least one trusted provider PATH directory are required")
    validate_provider_paths(paths)
    if ((provider != "codex" and codex_home is not None)
            or (provider != "claude" and claude_config_dir is not None)
            or (provider != "opencode" and (opencode_db is not None or opencode_config is not None
                                             or opencode_data_home is not None))
            or (provider == "codex" and codex_home is None)
            or (provider == "opencode" and opencode_db is None and opencode_data_home is None)):
        raise ValueError("provider routing options do not match selected provider")
    env = dict(base)
    env["PATH"] = os.pathsep.join(paths + ["/usr/bin", "/bin", "/usr/sbin", "/sbin"])
    def checked(value, *, directory):
        path = Path(value)
        if (not path.is_absolute() or os.pathsep in value or path.is_symlink()
                or (not path.is_dir() if directory else not path.is_file())):
            raise ValueError("provider routing must use an existing absolute path")
        return str(path)
    if provider == "codex":
        env["CODEX_HOME"] = checked(codex_home, directory=True)
    elif provider == "claude":
        username = pwd.getpwuid(os.getuid()).pw_name
        if not username:
            raise ValueError("current account user unavailable")
        env["USER"] = username
        if claude_config_dir is not None:
            env["CLAUDE_CONFIG_DIR"] = checked(claude_config_dir, directory=True)
    else:
        if opencode_db is not None:
            env["OPENCODE_DB"] = checked(opencode_db, directory=False)
        if opencode_data_home is not None:
            env["XDG_DATA_HOME"] = checked(opencode_data_home, directory=True)
        if opencode_config is not None:
            env["OPENCODE_CONFIG_DIR"] = checked(opencode_config, directory=True)
    return env


NORMAL_SMOKE_PROMPTS = {
    "mcp": ("Call the managed Ciaobot MCP context tool with action=get exactly once. Do not run the ciao CLI "
            "or use any other tool. Reply with only the chat_id and provider returned, separated by a space."),
}
OPENCODE_DISCOVERY = 'return search({namespace:"ciaobot",query:"context"})'
OPENCODE_GET = 'return await tools.ciaobot.context({action:"get"})'


def normal_smoke_prompt(provider, surface):
    if provider == "opencode" and surface == "mcp":
        return (
            "Use Code Mode. Copy each required line exactly into a separate execute call.\n"
            "Only if discovery is needed, run this line once first:\n"
            f"{OPENCODE_DISCOVERY}\n"
            "Call the managed Ciaobot MCP context tool exactly once with this line:\n"
            f"{OPENCODE_GET}\n"
            "No filtering, serialization, variables, extra code, CLI or other tools. "
            "Read the actual tool result and reply with only its chat_id and provider, separated by one space."
        )
    return NORMAL_SMOKE_PROMPTS[surface]


NORMAL_SMOKE_STAGES = frozenset({"authentication reported", "credits or quota reported",
                                 "provider turn failed", "operation evidence unavailable",
                                 "model verification failed"})


class NormalSmokeBlocked(ValueError):
    def __init__(self, stage):
        self.stage = stage if stage in NORMAL_SMOKE_STAGES else "provider turn failed"
        super().__init__("normal smoke blocked")


def normal_provider_error_stage(reason):
    """Coarse hints only; provider text and account details are never reported."""
    text = reason.casefold() if isinstance(reason, str) else ""
    if "authentication required" in text or "not authenticated" in text:
        return "authentication reported"
    if any(phrase in text for phrase in ("insufficient credits", "out of credits",
                                         "credit balance", "quota exceeded")):
        return "credits or quota reported"
    return "provider turn failed"


def validate_smoke_model(model):
    if model is not None and (not isinstance(model, str)
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/#-]{0,199}", model)):
        raise ValueError("invalid model selection")


_CONTEXT_DISPLAYS = frozenset({
    "context", "context_get", "ciaobot_context", "ciaobot/context",
    "tool: ciaobot/context", "mcp__ciaobot__context", "ciaobot.context",
})


def unique_tool_arguments(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("duplicate tool argument")
    return fields


def normal_smoke_tool_display(name, args, provider=None):
    """Reject conflicting display facts. Only engine telemetry proves the operation."""
    if not isinstance(name, str) or not isinstance(args, str):
        return None
    name = name.strip().casefold()
    try:
        fields = json.loads(args, object_pairs_hook=unique_tool_arguments)
    except (ValueError, RecursionError):
        return None
    if name not in _CONTEXT_DISPLAYS and name not in ("tool", "other", "execute"):
        return None
    # ACP can announce a placeholder, then send the action as a one-line
    # summary (wrapped by Conversation._arguments) or a structured object.
    if fields == {}:
        return "placeholder"
    if name == "execute" and provider == "opencode":
        if fields == {"input": OPENCODE_DISCOVERY}:
            return "discovery"
        return "get" if fields == {"input": OPENCODE_GET} else None
    if fields in ({"action": "get"}, {"input": "get"}):
        return "get"
    if name == "tool: ciaobot/context" and fields == {"input": "ciaobot"}:
        return "get"
    return None


def smoke_argument_matches(summary, delta):
    """Mirror conversation_events._arguments, allowing history's JSON reserialization."""
    if not isinstance(summary, str) or not isinstance(delta, str):
        return False
    try:
        parsed = json.loads(summary, object_pairs_hook=unique_tool_arguments)
    except json.JSONDecodeError:
        parsed = None
    except (ValueError, RecursionError):
        return False
    if isinstance(parsed, dict):
        return delta == summary or delta == json.dumps(parsed, ensure_ascii=False)
    return delta == json.dumps({"input": summary} if summary else {}, ensure_ascii=False)


def normal_smoke_exchange(events, chat, prompt, session, model, provider=None, tool_uses=None):
    """Consume the broker's chronological AG-UI run, never migrated history or partial runs."""
    def require(condition):
        if not condition:
            raise ValueError("invalid synthetic conversation evidence")

    def identifier(value):
        require(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,256}", value))
        return value

    validate_smoke_model(model)
    require(isinstance(events, list) and len(events) >= 6 and all(isinstance(e, dict) for e in events))
    pending = list(events)
    while pending:
        item = pending.pop()
        if isinstance(item, dict):
            require(item.get("is_error", False) is False)
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)

    start, echo, *body, finish = events
    run = identifier(start.get("runId"))
    require(start.get("type") == "RUN_STARTED" and start.get("threadId") == chat
            and start.get("protocolVersion") == "1.0")
    require(finish.get("type") == "RUN_FINISHED" and finish.get("threadId") == chat
            and finish.get("runId") == run and finish.get("outcome") == {"type": "success"})
    value = echo.get("value")
    require(echo.get("type") == "CUSTOM" and echo.get("name") == "ciao.user_echo"
            and isinstance(value, dict) and value.get("text") == prompt
            and type(value.get("turn_index")) is int and value["turn_index"] == 0)
    result = finish.get("result")
    require(isinstance(result, dict) and result.get("stopped", False) is False
            and result.get("recovered_with_pending", False) is False
            and result.get("session_id", "") in ("", session)
            and type(result.get("turn_index", 0)) is int and result.get("turn_index", 0) == 0
            and isinstance(result.get("text"), str))
    usage = finish.get("usage", [])
    require(isinstance(usage, list) and all(isinstance(u, dict) for u in usage))
    reported = [result.get("effective_model"), *(u.get("model") for u in usage)]
    require(all(m is None or isinstance(m, str) for m in reported))
    if len({m for m in [model, *reported] if m}) > 1:
        raise NormalSmokeBlocked("model verification failed")

    # Usage can be published between deltas. No nested speaker, second run,
    # denial, cancellation, snapshot or unknown control belongs to this case.
    stream = []
    for event in events:
        kind = event.get("type")
        meta = event.get("ciao", {})
        require("subagentRunId" not in event and "parentRunId" not in event
                and "parentSubagentRunId" not in event and "parentToolCallId" not in event
                and ("role" not in event or kind in ("TEXT_MESSAGE_START", "REASONING_MESSAGE_START",
                                                     "TOOL_CALL_RESULT"))
                and ("result" not in event or event is finish)
                and ("outcome" not in event or event is finish)
                and event.get("threadId", chat) == chat and event.get("runId", run) == run
                and isinstance(meta, dict)
                and not meta.keys() & {"workflow_tool_use_id", "parent_tool_use_id", "subagent_status",
                                       "file_touch", "file_touches", "shell_id", "shell_pid", "exit_code",
                                       "output_tail", "output_path", "schedule"}
                and all(meta.get(flag, False) is False for flag in ("shell", "shell_background", "background")))
        if "tool_name" in meta and meta["tool_name"] != "":
            require(normal_smoke_tool_display(meta["tool_name"], "{}"))
    for event in body:
        if event.get("type") == "CUSTOM":
            require(event.get("name") == "ciao.token_usage" and isinstance(event.get("value"), dict))
        else:
            stream.append(event)

    index = 0

    def at(kind):
        return index < len(stream) and stream[index].get("type") == kind

    def take(kind, **fields):
        nonlocal index
        require(at(kind) and all(stream[index].get(k) == v for k, v in fields.items()))
        index += 1
        return stream[index - 1]

    seen = set()

    def new_message(event):
        mid = identifier(event.get("messageId"))
        require(mid not in seen)
        seen.add(mid)
        return mid

    def deltas(kind, mid):
        parts = []
        while at(kind):
            part = take(kind, messageId=mid).get("delta")
            require(isinstance(part, str) and part)
            parts.append(part)
        require(parts)
        return "".join(parts)

    exhausted = object()
    journal = iter(tool_uses) if tool_uses is not None else None

    def take_display(call):
        start = take("TOOL_CALL_START", toolCallId=call)
        name = start.get("toolCallName")
        args = take("TOOL_CALL_ARGS", toolCallId=call).get("delta")
        take("TOOL_CALL_END", toolCallId=call)
        require(isinstance(start.get("ciao"), dict))
        meta = start["ciao"]
        if journal is not None:
            # The signed history projection removes tool_input. Match the
            # original ACP facts one-for-one, including empty announcements.
            source = next(journal, None)
            require(isinstance(source, dict) and source.get("type") == "tool_use"
                    and source.get("tool_use_id") == call and source.get("tool_name") == name
                    and not source.get("shell") and not source.get("is_error"))
            summary = source.get("tool_input", "")
            require(meta.get("tool_input", summary) == summary)
        else:
            summary = meta.get("tool_input", "")
        require(smoke_argument_matches(summary, args))
        display = normal_smoke_tool_display(name, args, provider)
        require(display is not None)
        return name, display

    # Tool display is optional; only the independent managed receipt proves dispatch.
    discovery = None
    get_seen = False
    while at("REASONING_START") or at("TOOL_CALL_START"):
        if at("REASONING_START"):
            mid = new_message(take("REASONING_START"))
            take("REASONING_MESSAGE_START", messageId=mid, role="reasoning")
            deltas("REASONING_MESSAGE_CONTENT", mid)
            take("REASONING_MESSAGE_END", messageId=mid)
            take("REASONING_END", messageId=mid)
        else:
            require(not get_seen)
            call = identifier(stream[index].get("toolCallId"))
            require(call != discovery)
            # A call may have one empty announcement followed by the
            # concrete display under the same ID. Each has one result.
            initial_name, display = take_display(call)
            if display == "placeholder":
                name, display = take_display(call)
                require(initial_name in (name, "tool", "other"))
            reply = take("TOOL_CALL_RESULT", toolCallId=call, role="tool")
            new_message(reply)
            require(isinstance(reply.get("content"), str))
            if display == "discovery":
                require(discovery is None and reply.get("ciao", {}).get("tool_name", "") in ("", "execute"))
                discovery = call
            else:
                require(display == "get")
                get_seen = True

    require(discovery is None or get_seen)
    require(journal is None or next(journal, exhausted) is exhausted)
    mid = new_message(take("TEXT_MESSAGE_START", role="assistant"))
    content = deltas("TEXT_MESSAGE_CONTENT", mid)
    take("TEXT_MESSAGE_END", messageId=mid)
    require(index == len(stream) and content.strip() == result["text"].strip())
    return content.strip()


def normal_provider_smoke_evidence(rows, provider, chat, expected_surface, detail, messages, saved,
                                   model=None, tool_uses=None):
    """Evaluate only the isolated fresh-chat, single-turn context_get smoke."""
    if provider not in ("claude", "codex", "opencode") or expected_surface != "mcp":
        raise ValueError("invalid smoke selection")
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise ValueError("invalid smoke telemetry")
    selected = [row for row in rows if row.get("chat_id") == chat]
    if any(row.get("surface") == "cli" for row in rows):
        raise ValueError("unexpected CLI dispatch in MCP smoke")
    if (len(rows) != 1 or len(selected) != 1 or selected[0].get("provider") != provider
            or selected[0].get("surface") != expected_surface
            or selected[0].get("tool") != "context_get"
            or selected[0].get("status") != "ok" or selected[0].get("error_code") != ""
            or not isinstance(selected[0].get("token_id"), str) or not selected[0]["token_id"]):
        raise ValueError("expected exactly one successful context_get receipt")
    if not all(isinstance(item, dict) for item in (detail, saved)) or not isinstance(messages, list):
        raise ValueError("smoke readback unavailable")
    session = detail.get("session_id")
    if (detail.get("chat_id") != chat or detail.get("provider") != provider
            or type(detail.get("user_turn_count")) is not int or detail["user_turn_count"] != 1
            or not isinstance(session, str) or not session or detail.get("last_error") != ""
            or detail.get("actions") != [] or saved.get("provider") != provider
            or saved.get("session_id") != session or type(saved.get("user_turn_count")) is not int
            or saved["user_turn_count"] != 1 or saved.get("turn_owner") != ""
            or saved.get("last_response_status") != "success" or saved.get("last_error") != ""):
        raise ValueError("smoke turn or session did not complete successfully")
    content = normal_smoke_exchange(messages, chat, normal_smoke_prompt(provider, expected_surface), session,
                                    model, provider, tool_uses)
    if (not isinstance(saved.get("last_response"), str) or content != f"{chat} {provider}"
            or saved["last_response"].strip() != content):
        raise ValueError("smoke persisted response does not contain the expected chat and provider")
    if model is not None and (detail.get("model") != model or saved.get("model") != model):
        raise NormalSmokeBlocked("model verification failed")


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
    if address != ("127.0.0.1", kwargs.get("port")) or socket_type != socket.SOCK_STREAM:
        raise RuntimeError("candidate listener must be loopback")
    # The engine itself always binds every interface; this harness serves on
    # its own reserved loopback socket instead.
    kwargs["host"] = "127.0.0.1"
    kwargs["fd"] = {listener_fd}
    return kwargs
candidate._uvicorn_config_kwargs = listener_kwargs
candidate._bind_or_fail = lambda *args, **kwargs: None
"""
    return code + "sys.argv=['ciao','run']\nfrom ciao.main import main\nmain()\n"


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


# The configured engine can automatically start a foreground Tailscale Serve
# session. Apply these additional restrictions only to its process tree:
# macOS can refuse the supervisor's setuid /bin/ps under sandbox-exec.
NORMAL_ENGINE_PROFILE = r"""(version 1)
(allow default)
(deny process-exec
    (regex #"/[Tt]ailscale([^/]*)$")
    (subpath "/Applications/Tailscale.app"))
(deny file-read-data
    (regex #"/[Tt]ailscale([^/]*)$")
    (subpath "/Applications/Tailscale.app"))
"""


def spawn_owned_group(argv, **kwargs):
    """Only this supervisor may reap the session leader, after the last signal."""
    if signal.getsignal(signal.SIGCHLD) != signal.SIG_DFL:
        raise RuntimeError("cannot reserve child process group")
    child = subprocess.Popen(argv, start_new_session=True, **kwargs)
    child._ciao_owner = (os.getpid(), child.pid)
    return child


def launch_normal(root, engine, port, env):
    if not group_has_live_members(os.getpgrp()):
        raise RuntimeError("cannot verify supervisor process group")
    reader, writer = os.pipe()
    try:
        with (root / "engine.log").open("w", encoding="utf-8") as log:
            # sandbox-exec replaces itself with the launcher. Keep the session
            # leader PID and readiness fd; never retry without the profile.
            child = spawn_owned_group(
                ["/usr/bin/sandbox-exec", "-p", NORMAL_ENGINE_PROFILE,
                 str(engine / "bin/ciao"), "run", "--app-engine",
                 "--app-engine-ready-fd", str(writer)],
                cwd=root / "home", env=env, stdout=log, stderr=subprocess.STDOUT,
                pass_fds=(writer,))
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


def normal_pinned_status(port, pin, deadline=None):
    """Check the leaf before sending even the unauthenticated probe."""
    if deadline is not None:
        result, _ = normal_pinned_request(port, pin, "GET", "/api/startup-status", deadline=deadline)
        return result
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


def normal_pinned_request(port, pin, method, path, body=b"", cookie=None, before_send=None, deadline=None):
    """Fixed loopback requests, no redirects or proxy; check the leaf before sending."""
    fixed = {("GET", "/api/startup-status"), ("POST", "/api/auth"),
             ("GET", "/api/auth/check"), ("POST", "/api/projects")}
    create_chat = method == "POST" and re.fullmatch(r"/api/projects/[A-Za-z0-9_-]{1,128}/chats", path)
    dynamic = (create_chat
               or (method == "POST" and re.fullmatch(r"/api/chats/[A-Za-z0-9_-]{1,128}/prompt", path))
               or (method == "GET" and re.fullmatch(r"/api/chats/[A-Za-z0-9_-]{1,128}(?:/messages)?", path)))
    if (method, path) not in fixed and not dynamic:
        raise ValueError("unsupported normal QA request")
    if cookie is not None and not re.fullmatch(r"ciao_session=[A-Za-z0-9._-]{1,4096}", cookie):
        raise ValueError("invalid session cookie")
    request_deadline = time.monotonic() + 5
    if deadline is not None:
        request_deadline = min(request_deadline, deadline)
    def remaining():
        seconds = request_deadline - time.monotonic()
        if seconds <= 0:
            raise ValueError("normal QA deadline expired")
        return seconds
    context = ssl._create_unverified_context()
    with socket.create_connection(("127.0.0.1", port), timeout=min(3, remaining())) as raw:
        raw.settimeout(remaining())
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
            conn.settimeout(remaining())
            conn.sendall(("\r\n".join(headers) + "\r\n\r\n").encode("ascii") + body)
            chunks = []
            size = 0
            while True:
                conn.settimeout(remaining())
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
    expected_status = 201 if path == "/api/projects" or create_chat else 200
    if response.status != expected_status:
        raise ValueError("normal QA request refused")
    data = response.read(1024 * 1024 + 1)
    if len(data) > 1024 * 1024:
        raise ValueError("normal QA response too large")
    return json.loads(data), response.headers.get_all("Set-Cookie", [])


def normal_auth_check(root, state, child, frame, port, interrupted=None, smoke=None, deadline=None):
    """Synthetic scratch project/chat checkpoint, optionally with one provider turn."""
    if smoke and deadline is None:
        raise ValueError("smoke deadline unavailable")
    def check_deadline():
        if deadline is not None and time.monotonic() >= deadline:
            raise ValueError("normal QA deadline expired")
    check_deadline()
    token = normal_private_token(root)
    expected = hashlib.sha256(token.encode()).digest()
    def check_record():
        check_deadline()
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
                                           "GET", "/api/startup-status", before_send=check_record,
                                           **({"deadline": deadline} if deadline is not None else {}))
        record = normal_ready_record(state)
        verify_normal_identity(frame, record, status, child.pid, port, root / "workspace")
        check_record()
    checkpoint()
    result, cookies = normal_pinned_request(
        frame["tls_port"], frame["tls_cert_sha256"], "POST", "/api/auth",
        json.dumps({"token": token}).encode(), before_send=check_record,
        **({"deadline": deadline} if deadline is not None else {}))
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
                                      before_send=check_record,
                                      **({"deadline": deadline} if deadline is not None else {}))
    if result != {"ok": True}:
        raise ValueError("scratch session check failed")
    def authenticated_request(method, path, body=b""):
        checkpoint()
        result, _ = normal_pinned_request(frame["tls_port"], frame["tls_cert_sha256"],
                                          method, path, body=body, cookie=cookie,
                                          before_send=check_record,
                                          **({"deadline": deadline} if deadline is not None else {}))
        check_record()
        return result
    project = authenticated_request("POST", "/api/projects",
                                    b'{"name":"Synthetic acceptance QA"}')
    project_id = project.get("project_id") if isinstance(project, dict) else None
    if not isinstance(project_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", project_id):
        raise ValueError("synthetic project unavailable")
    provider = smoke["provider"] if smoke else "codex"
    model = smoke.get("model") if smoke else None
    validate_smoke_model(model)
    chat_request = {"title": "Synthetic acceptance QA", "provider": provider}
    if model is not None:
        chat_request["model"] = model
    chat = authenticated_request("POST", f"/api/projects/{project_id}/chats",
                                 json.dumps(chat_request).encode())
    chat_id = chat.get("chat_id") if isinstance(chat, dict) else None
    if not isinstance(chat_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", chat_id):
        raise ValueError("synthetic chat unavailable")
    if model is not None and chat.get("model") != model:
        raise NormalSmokeBlocked("model verification failed")
    readback = authenticated_request("GET", f"/api/chats/{chat_id}")
    if not isinstance(readback, dict) or readback.get("project_id") != project_id:
        raise ValueError("synthetic project mismatch")
    if model is not None and readback.get("model") != model:
        raise NormalSmokeBlocked("model verification failed")
    checkpoint_data = capture_checkpoint(readback, provider, chat_id, None, 0)
    if checkpoint_data["session_id"] is not None or readback["actions"]:
        raise ValueError("synthetic chat is not empty")
    if smoke:
        runtime = root / "workspace/.runtime"
        telemetry = runtime / "mcp_tool_calls.jsonl"
        before = normal_smoke_telemetry(telemetry, missing_ok=True)
        if any(row.get("chat_id") == chat_id for row in before):
            raise ValueError("synthetic chat already has managed telemetry")
        messages = authenticated_request("GET", f"/api/chats/{chat_id}/messages")
        if messages != []:
            raise ValueError("synthetic chat has earlier messages")
        initial = normal_saved_chat(runtime, chat_id)
        if (not isinstance(initial, dict) or initial.get("provider") != provider
                or type(initial.get("user_turn_count")) is not int or initial["user_turn_count"] != 0
                or initial.get("session_id") or initial.get("turn_owner")
                or initial.get("last_response_status") or initial.get("last_error")):
            raise ValueError("synthetic chat has prior persisted state")
        if model is not None and initial.get("model") != model:
            raise NormalSmokeBlocked("model verification failed")
        check_deadline()
        prompt = normal_smoke_prompt(provider, smoke["expect_surface"])
        response = authenticated_request("POST", f"/api/chats/{chat_id}/prompt",
                                         json.dumps({"prompt": prompt}).encode())
        if response != {"ok": True, "chat_id": chat_id}:
            raise ValueError("synthetic turn was not admitted")
        while time.monotonic() < deadline:
            detail = authenticated_request("GET", f"/api/chats/{chat_id}")
            saved = normal_saved_chat(runtime, chat_id)
            if isinstance(saved, dict) and saved.get("last_response_status") in ("success", "error", "empty"):
                break
            time.sleep(min(0.25, max(0, deadline - time.monotonic())))
        else:
            raise ValueError("synthetic provider turn timed out")
        if saved.get("last_response_status") == "error":
            raise NormalSmokeBlocked(normal_provider_error_stage(saved.get("last_error")))
        if saved.get("last_response_status") == "empty":
            raise NormalSmokeBlocked("provider turn failed")
        messages = authenticated_request("GET", f"/api/chats/{chat_id}/messages")
        check_record()
        try:
            after = normal_smoke_telemetry(telemetry)
        except (OSError, ValueError):
            raise NormalSmokeBlocked("operation evidence unavailable") from None
        if after[:len(before)] != before:
            raise NormalSmokeBlocked("operation evidence unavailable")

        def read_tool_uses():
            if isinstance(messages, list) and any(isinstance(e, dict) and e.get("type") == "TOOL_CALL_START"
                                                   for e in messages):
                return normal_smoke_tool_uses(runtime, provider, saved.get("session_id"))
            return None

        try:
            tool_uses = read_tool_uses()
            normal_provider_smoke_evidence(after[len(before):], provider, chat_id,
                                           smoke["expect_surface"], detail, messages, saved, model=model,
                                           tool_uses=tool_uses)
        except NormalSmokeBlocked:
            raise
        except (OSError, ValueError):
            raise NormalSmokeBlocked("operation evidence unavailable") from None
        final = authenticated_request("GET", f"/api/chats/{chat_id}")
        if final != detail:
            raise ValueError("synthetic chat changed during evidence collection")
        if (normal_saved_chat(runtime, chat_id) != saved
                or normal_smoke_telemetry(telemetry) != after or read_tool_uses() != tool_uses):
            raise ValueError("synthetic evidence changed during collection")
        def check_after_cleanup():
            if (normal_saved_chat(runtime, chat_id) != saved
                    or normal_smoke_telemetry(telemetry) != after or read_tool_uses() != tool_uses):
                raise ValueError("synthetic evidence changed during shutdown")
        return check_after_cleanup


def normal_smoke_tool_uses(runtime, provider, session):
    """Only the disposable session's ACP journal (providers/acp/session.py:journal_file)."""
    if provider not in ("opencode", "claude", "codex") or not isinstance(session, str) or not session:
        raise ValueError("invalid scratch provider session")
    directory = runtime / "acp-journal" / provider
    if directory.resolve() != directory:
        raise ValueError("invalid scratch journal directory")
    digest = hashlib.sha256(session.encode("utf-8")).hexdigest()[:32]
    rows = normal_smoke_telemetry(directory / f"{digest}.jsonl")
    return [row for row in rows if row.get("type") == "tool_use"]


def normal_smoke_telemetry(path, missing_ok=False):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        if missing_ok:
            return []
        raise
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_size > 16 * 1024 * 1024:
            raise ValueError("scratch telemetry unavailable")
        data = stream.read(16 * 1024 * 1024 + 1)
    if len(data) > 16 * 1024 * 1024 or (data and not data.endswith(b"\n")):
        raise ValueError("scratch telemetry incomplete")
    rows = [json.loads(line) for line in data.splitlines()]
    if not all(isinstance(row, dict) for row in rows):
        raise ValueError("invalid scratch telemetry")
    return rows


def normal_scratch_json(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_size > 16 * 1024 * 1024:
            raise ValueError("scratch state unavailable")
        data = stream.read(16 * 1024 * 1024 + 1)
    if len(data) > 16 * 1024 * 1024:
        raise ValueError("scratch state too large")
    return json.loads(data)


def normal_saved_chat(runtime, chat_id):
    state = normal_scratch_json(runtime / "web_projects.json")
    chats = state.get("chats") if isinstance(state, dict) else None
    if not isinstance(chats, dict) or not isinstance(chats.get(chat_id), dict):
        raise ValueError("synthetic persisted chat unavailable")
    return chats[chat_id]


def normal_probe(root, app, port, lifetime, candidate_sha, authenticated=False, smoke=None):
    """Provider-free readiness only; no authenticated requests or acceptance claim."""
    validate_limits(port, lifetime)
    if port < 1024:
        raise ValueError("app engine port must be at least 1024")
    expiry = time.monotonic() + lifetime if smoke else None
    root = validate_scratch_root(root)
    engine, tier = verify_normal_package(app, candidate_sha)
    env = prepare(root, engine, port, lifetime)
    if smoke:
        env = normal_provider_environment(env, smoke["provider"], smoke["provider_path"],
                codex_home=smoke.get("codex_home"), claude_config_dir=smoke.get("claude_config_dir"),
                opencode_db=smoke.get("opencode_db"), opencode_config=smoke.get("opencode_config"),
                opencode_data_home=smoke.get("opencode_data_home"))
    state = normal_pointer(root)
    if expiry is not None and time.monotonic() >= expiry:
        raise ValueError("normal smoke deadline expired before launch")
    with defer_normal_signals() as interrupted:
        if interrupted:
            raise ValueError("normal probe interrupted")
        child, reader = launch_normal(root, engine, port, env)
        post_cleanup = None
        try:
            if expiry is None:
                expiry = time.monotonic() + lifetime
            deadline = min(expiry, time.monotonic() + 90)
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
                        status = normal_pinned_status(frame["tls_port"], frame["tls_cert_sha256"],
                                                      **({"deadline": expiry} if smoke else {}))
                        verify_normal_identity(frame, record, status, child.pid, port, root / "workspace")
                        if process_exited(child):
                            raise ValueError("engine exited")
                        ready = True
                        break
            if interrupted or not ready:
                raise ValueError("normal engine readiness unavailable or interrupted")
            if authenticated or smoke:
                if smoke:
                    post_cleanup = normal_auth_check(root, state, child, frame, port, interrupted, smoke,
                                                     expiry)
                else:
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
        if smoke:
            if not callable(post_cleanup):
                raise ValueError("synthetic shutdown evidence unavailable")
            post_cleanup()
        print(json.dumps({"result": ("bounded-provider-smoke" if smoke else
                                      "synthetic-chat-checkpoint" if authenticated else "readiness-only"),
                          "candidate_sha": candidate_sha,
                          "signing_tier": tier, "signature_attested": False,
                          "provider_acceptance": "not certified",
                          **({"provider": smoke["provider"], "surface": smoke["expect_surface"]}
                             if smoke else {})}))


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
    pgid = child.pid
    last_signal = None

    def require_owner():
        if (pgid <= 1 or pgid in (os.getpid(), os.getpgrp()) or child.pid != pgid
                or getattr(child, "_ciao_owner", None) != (os.getpid(), pgid)
                or child.returncode is not None):
            raise RuntimeError("invalid owned process group")

    def send(sig):
        nonlocal last_signal
        require_owner()
        try:
            os.killpg(pgid, sig)
        except ProcessLookupError:
            pass
        last_signal = sig

    def live():
        require_owner()
        try:
            return group_has_live_members(pgid)
        except (OSError, subprocess.SubprocessError, ValueError, RuntimeError):
            # Inspection failed. Do not poll/wait between signals: on macOS
            # even an exited leader must stay unreaped to pin the group ID.
            # Never promote best-effort cleanup to verified shutdown.
            if last_signal is None:
                send(signal.SIGTERM)
            if last_signal != signal.SIGKILL:
                time.sleep(1)
                send(signal.SIGKILL)
            child.wait(timeout=5)
            raise

    for sig, wait in ((signal.SIGTERM, 10), (signal.SIGKILL, 5)):
        if live():
            send(sig)
        deadline = time.monotonic() + wait
        while live() and time.monotonic() < deadline:
            time.sleep(0.1)
        if not live():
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
        child = spawn_owned_group(cmd, cwd=root / "workspace", env=env, stdout=log,
                                  stderr=subprocess.STDOUT, pass_fds=(listener.fileno(),))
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
    p = sub.add_parser("normal-smoke", help="bounded provider context_get smoke")
    p.add_argument("--root", type=Path, required=True)
    p.add_argument("--app", type=Path, required=True)
    p.add_argument("--port", type=int, required=True)
    p.add_argument("--candidate-sha", required=True)
    p.add_argument("--lifetime", type=int, default=300)
    p.add_argument("--provider", choices=("claude", "codex", "opencode"), required=True)
    p.add_argument("--expect-surface", choices=("mcp",), required=True)
    p.add_argument("--model", help="optional model for the synthetic scratch chat only")
    p.add_argument("--provider-path", action="append", required=True, metavar="ABS_DIR")
    p.add_argument("--codex-home")
    p.add_argument("--claude-config-dir")
    p.add_argument("--opencode-db")
    p.add_argument("--opencode-config-dir")
    p.add_argument("--opencode-data-home", help="existing OpenCode XDG data home (explicit opt-in)")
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
    if args.command == "normal-smoke":
        try:
            validate_limits(args.port, args.lifetime)
            validate_scratch_root(args.root)
            if args.port < 1024 or not re.fullmatch(r"[0-9a-f]{40}", args.candidate_sha):
                raise ValueError("invalid normal smoke arguments")
            validate_smoke_model(args.model)
            normal_provider_environment(scratch_environment(args.root, os.environ), args.provider,
                                        args.provider_path, codex_home=args.codex_home,
                                        claude_config_dir=args.claude_config_dir,
                                        opencode_db=args.opencode_db,
                                        opencode_config=args.opencode_config_dir,
                                        opencode_data_home=args.opencode_data_home)
        except (OSError, ValueError, TypeError, KeyError):
            print("Normal provider smoke blocked: preflight.", file=sys.stderr)
            return 2
        smoke = {"provider": args.provider, "expect_surface": args.expect_surface,
                 "provider_path": args.provider_path, "codex_home": args.codex_home,
                 "claude_config_dir": args.claude_config_dir, "opencode_db": args.opencode_db,
                 "opencode_config": args.opencode_config_dir, "opencode_data_home": args.opencode_data_home,
                 "model": args.model}
        try:
            normal_probe(args.root, args.app, args.port, args.lifetime, args.candidate_sha, smoke=smoke)
            return 0
        except NormalSmokeBlocked as exc:
            stage = exc.stage if exc.stage in NORMAL_SMOKE_STAGES else "provider turn failed"
            print(f"Normal provider smoke blocked: {stage}.", file=sys.stderr)
            return 2
        except (OSError, ValueError, KeyError, TypeError, RuntimeError,
                subprocess.SubprocessError, http.client.HTTPException, http.cookies.CookieError):
            print("Normal provider smoke blocked: launch, request, evidence, or cleanup.", file=sys.stderr)
            return 2
    if args.command == "normal-probe":
        try:
            normal_probe(args.root, args.app, args.port, args.lifetime, args.candidate_sha,
                         authenticated=args.authenticated_check)
            return 0
        except (OSError, ValueError, KeyError, TypeError, RuntimeError, http.client.HTTPException,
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
