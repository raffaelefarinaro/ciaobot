"""The linked repository still reaches an agent request, with no filesystem scope."""

from __future__ import annotations

import asyncio
import dataclasses
import json
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from ciao.config import CiaoConfig
from ciao.models import AgentRequest, ResultEvent
from ciao.sessions import StateStore
from ciao.transcripts import TranscriptStore
from ciao.web.project_chats import ProjectChatManager
from ciao.web import commands
from ciao.providers.acp.agents import OpencodeAcpProvider, ClaudeAcpProvider

from tests.conftest import attach_stub_mcp
from tests.legacy_memory import legacy_memory_project
from tests.test_chat_stop_force_close import _RealPathProviderService


def _make_manager(tmp_path: Path) -> ProjectChatManager:
    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    config = CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=tmp_path,
        state_path=runtime / "state.json",
        media_root=runtime / "media",
    )
    return attach_stub_mcp(ProjectChatManager(
        config,
        state_store=StateStore(config.state_path, tmp_path, config.media_root),
        transcript_store=TranscriptStore(runtime, tmp_path / "transcripts"),
        path=runtime / "web_projects.json",
    ))


def _linked_repo_manager(tmp_path: Path, *, repo: Path):
    manager = _make_manager(tmp_path)
    project = manager.create_project("linked", workspace="personal")
    project.repo_path = str(repo)
    chat = manager.create_chat(project.project_id, provider="claude")
    return manager, chat


def _skill(repo: Path, name: str, body: str) -> Path:
    path = repo / "skills" / name / "SKILL.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"---\nname: {name}\ndescription: Run {name}\n---\n{body}")
    return path


def _capture(manager, chat, *, fail=False, offline=False):
    seen = []

    async def script(request):
        seen.append(request)
        yield ResultEvent(type="result", result="test", session_id="session", is_error=fail,
                          prompt_not_sent=fail, network_unavailable=offline)

    manager._providers[chat.chat_id] = _RealPathProviderService(chat, script, asyncio.Event())
    return seen


async def _request(manager, chat, prompt, **options):
    seen = _capture(manager, chat)
    _ = [event async for event in manager.stream_chat(chat.chat_id, prompt, **options)]
    return seen[0]


@pytest.mark.asyncio
@pytest.mark.parametrize("quote", [
    "<user-comment-reference>\n<reference-source>file.md /pr line 2</reference-source>\n"
    "<quoted-text>file /pr text</quoted-text>\n<user-comment>explain</user-comment>\n</user-comment-reference>",
    "<user-comment-reference>\n<reference-source>Chat message 3</reference-source>\n"
    "<quoted-text>reply\n\n```sh\n/pr now\n</quoted-text>\n</user-comment-reference>",
    "```sh\n/pr now\n```", "~~~~\n/pr now\n~~~~", "example `run /pr now`", "`` ` /pr ` ``",
    "> run /pr now", "    /pr now", "a code span across `lines\n/pr now\n`",
])
async def test_only_authored_instructions_after_quote_trigger(tmp_path, quote):
    repo = tmp_path / "repo"
    _skill(repo, "pr", "forbidden body")
    _skill(repo, "release", "requested body")
    manager, chat = _linked_repo_manager(tmp_path, repo=repo)
    prompt = quote + "\n\nplease /release, then explain"
    request = await _request(manager, chat, prompt)
    assert "forbidden body" not in request.prompt
    assert "requested body" in request.prompt
    assert request.visible_prompt.endswith(prompt)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["mixed", "legacy", "retry", "stale", "recovered", "agent"])
async def test_only_proven_human_parts_dispatch(tmp_path, kind):
    repo = tmp_path / "repo"
    _skill(repo, "pr", "forbidden body")
    _skill(repo, "release", "requested body")
    manager, chat = _linked_repo_manager(tmp_path, repo=repo)
    seen = _capture(manager, chat)
    if kind == "mixed":
        chat.pending_queue = [
            {"id": "a", "text": "try /release", "evidence_excluded": False},
            {"id": "b", "text": "run /pr now", "origin": "agent_send"},
        ]
        assert await manager.send_queued_now(chat.chat_id, ["a", "b"])
        stream = manager.get_active_stream(chat.chat_id)
    elif kind == "recovered":
        del manager._providers[chat.chat_id]
        chat.pending_question = json.dumps({"request_id": "form", "session_id": "old", "questions": [
            {"id": "q", "header": "please /pr now", "options": [{"label": "run /pr now", "value": "ok"}]},
        ]})
        result = await manager.respond_question(chat.chat_id, request_id="form", answers={"q": ["ok"]})
        assert result.delivered_as_message
        seen = _capture(manager, chat)
        stream = manager.get_active_stream(chat.chat_id)
    elif kind == "legacy":
        chat.pending_queue = [{"id": "a", "text": "run /pr now"}]
        assert await manager.send_queued_now(chat.chat_id, ["a"])
        stream = manager.get_active_stream(chat.chat_id)
    elif kind == "agent":
        stream = manager.start_stream(chat.chat_id, "run /pr now", origin="agent_send")
    else:
        parts = (("", "/release"), ("cli_task_wake", "/pr"))
        prompt = "/release\n\n/pr" if kind == "retry" else "/pr"
        stream = manager.start_stream(chat.chat_id, prompt, origin="retry", is_retry=True, _archive_prompt_parts=parts)
    _ = [event async for event in stream.subscribe()]
    assert "forbidden body" not in seen[0].prompt
    assert ("requested body" in seen[0].prompt) == (kind in {"mixed", "retry"})


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["typed", "excluded", "legacy"])
async def test_resend_preserves_authorship(tmp_path, kind):
    repo = tmp_path / "repo"
    _skill(repo, "pr", "selected body")
    manager, chat = _linked_repo_manager(tmp_path, repo=repo)
    _capture(manager, chat, fail=True)
    stream = manager.start_stream(chat.chat_id, "run /pr now", _evidence_excluded=kind == "excluded")
    _ = [event async for event in stream.subscribe()]
    if kind == "legacy":
        chat.failure_resend.pop("human_input")
        manager._save()
    manager = _make_manager(tmp_path)
    chat = manager.get_chat(chat.chat_id)
    seen = _capture(manager, chat)
    stream = manager.resend_failed_turn(chat.chat_id, chat.failure_id)
    _ = [event async for event in stream.subscribe()]
    assert ("selected body" in seen[0].prompt) == (kind == "typed")


@pytest.mark.asyncio
@pytest.mark.parametrize("offline", [False, True])
async def test_resend_keeps_indented_code_out_of_skill_dispatch(tmp_path, offline):
    repo = tmp_path / "repo"
    _skill(repo, "release", "forbidden body")
    _skill(repo, "review", "requested body")
    manager, chat = _linked_repo_manager(tmp_path, repo=repo)
    prompt = "    /release\n\nplease /review\n"
    first = _capture(manager, chat, fail=True, offline=offline)
    stream = manager.start_stream(chat.chat_id, prompt)
    _ = [event async for event in stream.subscribe()]
    manager = _make_manager(tmp_path)
    chat = manager.get_chat(chat.chat_id)
    retry = _capture(manager, chat)
    stream = (manager.try_chat_retry_now(chat.chat_id) if offline
              else manager.resend_failed_turn(chat.chat_id, chat.failure_id))
    _ = [event async for event in stream.subscribe()]
    for request in (first[0], retry[0]):
        assert "forbidden body" not in request.prompt
        assert "requested body" in request.prompt
    assert retry[0].archive_prompt_parts == (("", prompt),)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["first", "queued", "retry"])
async def test_relink_parks_admitted_prompt_without_native_session_scope(tmp_path, monkeypatch, kind):
    repo = tmp_path / "repo"
    _skill(repo, "pr", "stale instructions")
    manager, chat = _linked_repo_manager(tmp_path, repo=repo)
    if kind == "retry":
        _capture(manager, chat, fail=True)
        stream = manager.start_stream(chat.chat_id, "/pr")
        _ = [event async for event in stream.subscribe()]
    count = chat.user_turn_count
    seen = _capture(manager, chat)
    loop = asyncio.get_running_loop()
    real = commands.read_vault_file

    def relink(*args, **kwargs):
        loop.call_soon_threadsafe(setattr, manager.get_project(chat.project_id), "repo_path", "")
        return real(*args, **kwargs)

    monkeypatch.setattr(commands, "read_vault_file", relink)
    if kind == "retry":
        stream = manager.resend_failed_turn(chat.chat_id, chat.failure_id)
    elif kind == "queued":
        chat.pending_queue = [{"id": "a", "text": "/pr", "send_id": "s", "evidence_excluded": False}]
        assert await manager.send_queued_now(chat.chat_id, ["a"])
        stream = manager.get_active_stream(chat.chat_id)
    else:
        stream = manager.start_stream(chat.chat_id, "/pr", send_id="s")
    assert stream.followup_scope is None
    assert chat.user_turn_count == count + 1
    _ = [event async for event in stream.subscribe()]
    assert not seen
    saved = _make_manager(tmp_path).get_chat(chat.chat_id)
    assert saved.user_turn_count == count
    assert str(count) not in saved.user_turn_ids
    entry, = saved.pending_queue
    assert entry["text"] == "/pr" and "background_batch" not in entry
    if kind == "retry":
        assert entry["origin"] == "retry"
        assert entry["prompt_parts"] == [["", "/pr"]]
    else:
        assert entry["send_ids"] == ["s"]


@pytest.mark.asyncio
async def test_relink_then_send_now_keeps_indented_skill_as_code(tmp_path, monkeypatch):
    repo, other = tmp_path / "repo", tmp_path / "other"
    _skill(repo, "review", "old instructions")
    _skill(other, "release", "forbidden body")
    _skill(other, "review", "requested body")
    manager, chat = _linked_repo_manager(tmp_path, repo=repo)
    seen = _capture(manager, chat)
    loop = asyncio.get_running_loop()
    real = commands.read_vault_file

    def relink(*args, **kwargs):
        loop.call_soon_threadsafe(setattr, manager.get_project(chat.project_id), "repo_path", str(other))
        return real(*args, **kwargs)

    prompt = "    /release\n\nplease /review  \n"
    with monkeypatch.context() as patch:
        patch.setattr(commands, "read_vault_file", relink)
        stream = manager.start_stream(chat.chat_id, prompt)
        _ = [event async for event in stream.subscribe()]
    assert not seen and chat.user_turn_count == 0
    entry, = chat.pending_queue
    assert entry["text"] == prompt
    assert await manager.send_queued_now(chat.chat_id, [entry["id"]])
    stream = manager.get_active_stream(chat.chat_id)
    _ = [event async for event in stream.subscribe()]
    request, = seen
    assert request.visible_prompt.endswith(prompt)
    assert "forbidden body" not in request.prompt
    assert "requested body" in request.prompt


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["live", "api", "adopted_retry", "mixed", "background"])
async def test_queued_skill_dispatch_preserves_authored_markdown(tmp_path, kind):
    repo = tmp_path / "repo"
    _skill(repo, "release", "forbidden body")
    _skill(repo, "review", "requested body")
    manager, chat = _linked_repo_manager(tmp_path, repo=repo)
    seen = _capture(manager, chat)
    prompt = "    /release\n\nplease /review  \n"
    entry = {"id": "a", "text": prompt, "evidence_excluded": False}
    if kind == "background":
        chat.session_id = "session"
        manager._defer_background_followups(chat, [entry])
        manager._resume_background_followups(chat.chat_id)
    elif kind == "mixed":
        chat.pending_queue = [entry, {"id": "b", "text": "/release", "origin": "agent_send"}]
        assert await manager.send_queued_now(chat.chat_id, ["a", "b"])
        prompt += "\n\n/release"
    else:
        manager.start_stream(chat.chat_id, "first")
        if kind == "live":
            assert manager.queue_message(chat.chat_id, prompt)
        elif kind == "api":
            from starlette.requests import Request
            from ciao.web.routes_api import chat_prompt

            async def receive():
                return {"type": "http.request", "body": json.dumps({"prompt": prompt}).encode()}

            response = await chat_prompt(Request({
                "type": "http", "app": SimpleNamespace(state=SimpleNamespace(project_chat_manager=manager)),
                "path_params": {"chat_id": chat.chat_id},
            }, receive=receive))
            assert response.status_code == 200
        else:
            chat.pending_queue = [{**entry, "origin": "retry", "prompt_parts": [["", prompt]]}]
            assert await manager.send_queued_now(chat.chat_id, ["a"])
    stream = manager.get_active_stream(chat.chat_id)
    _ = [event async for event in stream.subscribe()]
    assert seen[-1].visible_prompt.endswith(prompt)
    assert "forbidden body" not in seen[-1].prompt
    assert "requested body" in seen[-1].prompt


@pytest.mark.asyncio
async def test_off_loop_read_rechecks_repository_before_dispatch(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    _skill(repo, "pr", "stale instructions")
    manager, chat = _linked_repo_manager(tmp_path, repo=repo)
    seen = _capture(manager, chat)
    loop = asyncio.get_running_loop()
    threads = []
    real = commands.read_vault_file

    async def unlink_repo():
        manager.get_project(chat.project_id).repo_path = ""

    def relink(*args, **kwargs):
        threads.append(threading.get_ident())
        # A fast worker can finish before asyncio wraps its future. Require
        # the loop to apply the scope change before the read returns.
        asyncio.run_coroutine_threadsafe(unlink_repo(), loop).result(timeout=5)
        return real(*args, **kwargs)

    monkeypatch.setattr(commands, "read_vault_file", relink)
    events = [event async for event in manager.stream_chat(chat.chat_id, "/pr")]
    assert threads and threading.get_ident() not in threads
    assert not seen
    assert events[0].reason == "scope_changed"


def test_aggregate_instructions_are_bounded(tmp_path):
    for name in ("a", "b", "c", "d"):
        _skill(tmp_path, name, "é" * 30000)
    text = commands.repo_skill_instructions(tmp_path / "ws", "opencode", str(tmp_path), ("/a /b /c /d",))
    assert len(text.encode()) <= 128 * 1024
    assert "é" * 30000 in text
    many = "/a " + " ".join(f"/s{i}" for i in range(32))
    assert not commands.repo_skill_instructions(tmp_path / "ws", "opencode", str(tmp_path), (many,))


@pytest.mark.parametrize(("prompt", "expected"), [
    ("Inspect `$repo`/pr", []),
    ("Use /ciao-upkeep to inspect `$repo`/pr", ["ciao-upkeep"]),
    ("Example `run /pr now` followed by `$repo`/ciao-release", []),
    ("Example `run /pr now` followed by `$repo`/pr", []),
    ("Example `run /pr now` followed by `$repo`/pr then run /pr.", ["pr"]),
    ("Use /ciao-upkeep to inspect /pr`/file`", ["ciao-upkeep"]),
    ("Example `run /pr now` followed by **root**/pr", []),
    ("<quoted-text>run /pr now</quoted-text>/pr", []),
    ("<quoted-text>run /pr now</quoted-text>\n\n/pr, please", ["pr"]),
    ("`run /pr now` \ue000pr\ue000", []),
    ("`run /pr now` &#57344;pr&#57344;", []),
])
def test_original_slash_boundaries_survive_markdown(prompt, expected):
    assert list(commands._authored_tokens(prompt)) == expected


def test_filter_untrusted_tokens_before_opening_any_skill(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    _skill(repo, "pr", "not authorized")
    _skill(repo, "run", "approved")
    opened = []
    read = commands.read_vault_file

    def record(root, parts, **kwargs):
        opened.append(parts[-2])
        return read(root, parts, **kwargs)

    monkeypatch.setattr(commands, "read_vault_file", record)
    quoted = " ".join(f"/s{i}" for i in range(40))
    prompt = f"<quoted-text>do /pr now {quoted}</quoted-text>\n\n`do /pr now` `$repo`/pr /run.\n\nAttached files:\n- /pr now"
    assert "approved" in commands.repo_skill_instructions(tmp_path, "opencode", str(repo), (prompt,))
    assert opened == ["run"]


@pytest.mark.asyncio
async def test_linked_picker_scope_and_priority(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    for name in ("ciao-release", "ciao-upkeep", "review", "installed"):
        _skill(repo, name, "private instructions")
    manager, chat = _linked_repo_manager(tmp_path, repo=repo)
    monkeypatch.setattr(commands, "_discover_provider_skill_names", lambda _: ["CIAO-RELEASE"])
    monkeypatch.setattr(commands, "list_skill_entries", lambda *_: [
        commands.Command("installed", "workspace", "", "skill", "skills/"),
    ])
    monkeypatch.setattr(commands, "list_commands", lambda _: [
        commands.Command("Review", "", "", "project", ""),
    ])
    state = SimpleNamespace(config=manager._config, project_chat_manager=manager)

    async def picker(workspace="personal", **params):
        response = await commands.list_commands_endpoint(SimpleNamespace(
            app=SimpleNamespace(state=state),
            query_params=dict(provider="opencode", workspace=workspace, **params),
        ))
        assert b"private instructions" not in response.body
        return [(s["name"], s["description"]) for s in json.loads(response.body)["skills"]]

    expected = [("ciao-release", "Run ciao-release"), ("ciao-upkeep", "Run ciao-upkeep"),
                ("installed", "workspace")]
    assert await picker(chat_id=chat.chat_id) == expected
    assert await picker(project_id=chat.project_id) == expected
    for kwargs in ({"chat_id": "missing"}, {"chat_id": chat.chat_id, "workspace": "work"},
                   {"repo_path": str(repo)}, {}):
        assert not any(name == "ciao-upkeep" for name, _ in await picker(**kwargs))
    assert "private instructions" not in (await _request(manager, chat, "/installed /review")).prompt
    manager.get_project(chat.project_id).repo_path = ""
    assert not any(name == "ciao-upkeep" for name, _ in await picker(chat_id=chat.chat_id))


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", [OpencodeAcpProvider, ClaudeAcpProvider])
@pytest.mark.parametrize("prompt", ["/ciao-release patch", "please run /ciao-release patch"])
async def test_linked_skill_on_wire_only(tmp_path, provider, prompt):
    repo = tmp_path / "repo"
    _skill(repo, "ciao-release", "follow the actual release instructions")
    manager, chat = _linked_repo_manager(tmp_path, repo=repo)
    chat.provider = "opencode" if provider is OpencodeAcpProvider else "claude"
    request = await _request(manager, chat, prompt)
    blocks = provider(tmp_path)._blocks(SimpleNamespace(agent_capabilities={}), request)
    assert "follow the actual release instructions" in blocks[0]["text"]
    assert prompt in blocks[0]["text"]
    assert request.display_prompt == request.injected_context_prefix + prompt
    for other in ("dir/ciao-release", "/ciao-release/file", "/ciao-release-more", "/ciao-release.md"):
        assert "actual release" not in (await _request(manager, chat, other)).prompt
    assert "actual release" not in (await _request(manager, chat, prompt, unattended=True)).prompt
    assert "actual release" not in (await _request(manager, chat, prompt, origin="agent_send")).prompt
    assert "actual release" not in (await _request(manager, chat, prompt, compact=True)).prompt
    other_repo = tmp_path / "other"
    _skill(other_repo, "ciao-release", "different procedure")
    manager.get_project(chat.project_id).repo_path = str(other_repo)
    assert "different procedure" in (await _request(manager, chat, prompt)).prompt


@pytest.mark.asyncio
@pytest.mark.parametrize("part", [".", "skills", "skills/test", "skills/test/SKILL.md"])
async def test_linked_skill_rejects_symlinks(tmp_path, part):
    repo = tmp_path / "repo"
    _skill(tmp_path / "outside", "test", "escaped instructions")
    link = repo / part
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(tmp_path / "outside" / part)
    manager, chat = _linked_repo_manager(tmp_path, repo=repo)
    assert not list(commands._repo_skills(str(repo)))
    assert "escaped instructions" not in (await _request(manager, chat, "/test")).prompt


@pytest.mark.asyncio
async def test_repo_skill_invocation_flag_controls_picker_and_dispatch(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    for name, flag in {
        "internal": "false # internal only",
        "quoted": "'false' # internal only",
        "invalid": "maybe",
        "duplicate": "false\nuser-invocable: true",
        "broken": "[",
        "allowed": "true # public",
    }.items():
        _skill(repo, name, "").write_text(f"---\nuser-invocable: {flag}\n---\n{name} instructions")
    monkeypatch.setattr(commands, "_discover_provider_skill_names", lambda _: [])
    manager, chat = _linked_repo_manager(tmp_path, repo=repo)
    _, skills = commands.list_picker_entries(tmp_path, chat.provider, str(repo))
    assert [row.name for row in skills] == ["allowed"]
    request = await _request(manager, chat, "/internal /quoted /invalid /duplicate /broken /allowed")
    assert "allowed instructions" in request.prompt
    for name in ("internal", "quoted", "invalid", "duplicate", "broken"):
        assert f"{name} instructions" not in request.prompt


@pytest.mark.asyncio
async def test_repo_skill_reads_are_bounded_and_only_explicit_tokens_expand(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    _skill(repo, "too-big", "x" * 65536)
    _skill(repo, "invalid", "x").write_bytes(b"\xff")
    _skill(repo, "alias", "x").write_text("---\nname: other\n---\nwrong name")
    _skill(repo, "hidden", "x").write_text("---\nuser-invocable: false\n---\nhidden")
    _skill(repo, "release", "selected once")
    _skill(repo, "extra", "never selected")
    assert [row.name for row, _ in commands._repo_skills(str(repo))] == ["extra", "release"]
    manager, chat = _linked_repo_manager(tmp_path, repo=repo)
    monkeypatch.setattr(manager, "expand_file_refs", lambda *_: "/extra")
    request = await _request(manager, chat, "/release and /release")
    assert request.prompt.count("selected once") == 1
    assert "never selected" not in request.prompt
    assert request.visible_prompt.endswith("/release and /release")


def test_agent_request_has_no_scope_fields() -> None:
    names = {field.name for field in dataclasses.fields(AgentRequest)}
    assert names.isdisjoint({
        "agent_fs_scope",
        "agent_roots",
        "agent_read_only",
        "agent_denied",
        "agent_denied_except",
        "memory_pass",
    })


def test_a_linked_repo_is_on_the_request(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    manager, chat = _linked_repo_manager(tmp_path, repo=repo)

    request = manager.build_agent_request(chat, prompt="hi")

    assert request.linked_repo == str(repo.resolve())


def test_a_missing_linked_repo_is_not_granted(tmp_path: Path) -> None:
    manager, chat = _linked_repo_manager(tmp_path, repo=tmp_path / "gone")

    request = manager.build_agent_request(chat, prompt="hi")

    assert request.linked_repo == ""


def test_a_memory_pass_chat_is_not_granted_the_linked_repo(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    manager, _chat = _linked_repo_manager(tmp_path, repo=repo)
    project = legacy_memory_project(manager, "personal")
    project.repo_path = str(repo)
    chat = manager.create_chat(
        project.project_id,
        provider="claude",
        helper={
            "kind": "memory_pass",
            "source_chat_id": "chat-1",
            "archive_policy": "when_clean",
        },
    )

    request = manager.build_agent_request(chat, prompt="hi")

    assert request.linked_repo == ""
