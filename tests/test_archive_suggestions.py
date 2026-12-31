"""Signed-session route handlers for advisory and inactive archive review."""

import asyncio
import json
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from starlette.requests import Request

from ciao.control_plane import CiaoControlPlane
from ciao.models import AgentRequest, ChatContext
from ciao.schedules import ScheduleStore
from ciao.task_board import TaskBoardStore
from ciao.web import chat_service, routes_api
from ciao.web.chat_broker import ChatStream
from tests.test_chat_teardown_refusal import _chat, _make_manager


def _ready(tmp_path, *, suggested=False):
    pcm = _make_manager(tmp_path)
    pcm.schedule_store = ScheduleStore(pcm._config.state_path.parent)
    _, chat = _chat(pcm)
    chat.user_turn_count = 1
    chat.user_turn_hops = {"0": 0}
    chat.user_turn_unattended = {"0": False}
    chat.last_activity_at = chat_service._activity_iso() if suggested else "2020-01-01T00:00:00Z"
    chat.archive_suggested_at = chat.last_activity_at if suggested else ""
    chat.last_response_status = "success"
    pcm._save()
    return pcm, chat


def _record_turn(pcm, chat):
    ctx = ChatContext.for_web(chat.chat_id)
    pcm._transcripts.record_turn(
        AgentRequest(prompt="Work", model="sonnet", mode="auto", resume_session=None, images=[]),
        ctx=ctx, response_text="Done", effective_model="sonnet", session_id="session",
        usage={}, quota={}, input_kind="text", provider=chat.provider,
    )
    return ctx


async def _call(pcm, chat, method="GET", body=None):
    raw = json.dumps(body).encode() if body is not None else b""

    async def receive():
        return {"type": "http.request", "body": raw}

    request = Request({
        "type": "http", "headers": [], "method": method, "query_string": b"active_only=1",
        "path_params": {"chat_id": chat.chat_id}, "app": SimpleNamespace(state=SimpleNamespace(
            project_chat_manager=pcm,
        )),
    }, receive)
    route = {"LIST": routes_api.list_all_chats, "POST": routes_api.chat_archive}.get(method, routes_api.chat_detail)
    response = await route(request)
    return response.status_code, json.loads(response.body)


@pytest.mark.parametrize("suggested", [True, False])
async def test_temporary_defer_survives_reload_until_new_activity(tmp_path, suggested):
    pcm, chat = _ready(tmp_path, suggested=suggested)
    body = {"archive_suggestion_dismissed": True, "temporary": True}
    for invalid in ({"temporary": True}, {**body, "temporary": 1}, {**body, "title": "ignored"}):
        assert (await _call(pcm, chat, "PATCH", invalid))[0] == 400
    assert (await _call(pcm, chat, "PATCH", body))[0] == 200
    pcm = _make_manager(tmp_path)
    pcm.schedule_store = ScheduleStore(pcm._config.state_path.parent)
    chat = pcm.get_chat(chat.chat_id)
    _, row = await _call(pcm, chat)
    assert not row["archive_suggestion_dismissed"] and not row["archive_eligible"]
    chat.last_activity_at = chat.archive_suggested_at = "2021-01-01T00:00:00Z"
    assert (await _call(pcm, chat))[1]["archive_suggested"]


@pytest.mark.parametrize("suggested", [True, False])
async def test_keep_chatting_is_permanent_for_both_surfaces(tmp_path, suggested):
    pcm, chat = _ready(tmp_path, suggested=suggested)
    for method in ("GET", "LIST"):
        status, data = await _call(pcm, chat, method)
        row = data[0] if method == "LIST" else data
        assert status == 200 and row["archive_eligible"] and row["archive_suggested"] is suggested
    for value in (False, 1, None):
        assert (await _call(pcm, chat, "PATCH", {"archive_suggestion_dismissed": value}))[0] == 400
    for _ in range(2):
        status, data = await _call(pcm, chat, "PATCH", {"archive_suggestion_dismissed": True})
        assert status == 200 and data["archive_suggestion_dismissed"]
    pcm = _make_manager(tmp_path)
    chat = pcm.get_chat(chat.chat_id)
    chat.last_activity_at = "2021-01-01T00:00:00Z"
    chat.user_turn_count += 1
    _, row = await _call(pcm, chat)
    assert row["archive_suggestion_dismissed"] and not row["archive_eligible"] and not row["archive_suggested"]
    assert (await _call(pcm, chat, "POST", {"archive_if_unchanged": chat.last_activity_at}))[0] == 409
    assert not chat.archived
    assert (await _call(pcm, chat, "POST"))[0] == 200
    assert chat.archived


@pytest.mark.parametrize(("key", "value"), [
    ("pending_queue", [{"id": "1"}]), ("pending_question", "q"), ("pending_permission", "p"),
    ("user_turn_images", {"0": ["image.png"]}), ("user_turn_hops", {"0": 1}),
    ("user_turn_unattended", {"0": True}), ("user_turn_origin", {"0": "webhook"}),
    ("schedule_id", "automation"), ("pinned_file_path", "/file"), ("last_error", "failed"),
    ("retry_status", "pending"), ("turn_owner", "running"), ("last_activity_at", "invalid"),
    ("last_activity_at", "2000-01-01"), ("last_activity_at", None), ("last_activity_at", "recent"),
])
async def test_ineligible_skips_task_board(tmp_path, monkeypatch, key, value):
    pcm, chat = _ready(tmp_path)
    setattr(chat, key, chat_service._activity_iso() if value == "recent" else value)
    monkeypatch.setattr(pcm, "archive_exclusions", lambda *_: pytest.fail("unexpected board scan"))
    _, row = await _call(pcm, chat)
    assert not row["archive_eligible"] and not row["archive_suggested"]


@pytest.mark.parametrize(("key", "value"), [
    ("pinned_file_path", "/proposal.md"), ("unsure_discussion", True), ("unsure_finding_key", "finding"),
])
async def test_context_chats_require_current_offer_for_archive_review(tmp_path, monkeypatch, key, value):
    pcm, chat = _ready(tmp_path)
    _record_turn(pcm, chat)
    setattr(chat, key, value)
    chat.archive_suggested_at = "2019-01-01T00:00:00Z"
    body = {"archive_if_unchanged": chat.last_activity_at}
    assert not (await _call(pcm, chat))[1]["archive_eligible"]
    assert (await _call(pcm, chat, "POST", body))[0] == 409
    chat.archive_suggested_at = chat.last_activity_at
    pcm._save()
    pcm = _make_manager(tmp_path)
    pcm.schedule_store = ScheduleStore(pcm._config.state_path.parent)
    monkeypatch.setattr(pcm, "run_archive_postprocess", AsyncMock())
    chat = pcm.get_chat(chat.chat_id)
    for method in ("GET", "LIST"):
        status, data = await _call(pcm, chat, method)
        row = data[0] if method == "LIST" else data
        assert status == 200 and row["archive_eligible"] and row["archive_suggested"]
    assert (await _call(pcm, chat, "POST", body))[0] == 200
    assert chat.archived


async def test_linked_work_blocks_review_and_confirmation(tmp_path):
    pcm, chat = _ready(tmp_path)
    plane = CiaoControlPlane(pcm._config, project_chat_manager=pcm, schedule_manager=None)
    store = plane._task_store("personal")
    task = store.create(title="Work to finish")
    store.set_linked_chats(task.record.id, expected_revision=task.revision, add=chat.chat_id)
    assert not (await _call(pcm, chat))[1]["archive_eligible"]
    assert (await _call(pcm, chat, "POST", {"archive_if_unchanged": chat.last_activity_at}))[0] == 409
    assert not chat.archived


@pytest.mark.parametrize("case", ["action", "agent", "shell", "loop", "schedule"])
async def test_pending_work_hides_suggestion(tmp_path, case):
    pcm, chat = _ready(tmp_path, suggested=True)
    if case == "action":
        chat.actions = [SimpleNamespace(state="open")]
    elif case in {"agent", "shell"}:
        pcm._providers[chat.chat_id] = SimpleNamespace(
            running_agents=int(case == "agent"), running_shells=int(case == "shell"),
        )
    else:
        field = "owner_chat_id" if case == "loop" else "web_chat_id"
        pcm.schedule_store.path.write_text(json.dumps({"schedules": [{field: chat.chat_id}]}))
    assert not pcm.archive_candidate(chat) or chat.chat_id in await pcm.archive_exclusions("personal")
    assert (await _call(pcm, chat, "POST", {"archive_if_unchanged": chat.last_activity_at}))[0] == 409


@pytest.mark.parametrize("raw", [None, "{", "[]", "{}", '{"schedules":[null]}',
                                 '{"schedules":[{"web_chat_id":42}]}'])
async def test_unavailable_schedule_ownership_blocks_review(tmp_path, raw):
    pcm, chat = _ready(tmp_path, suggested=True)
    if raw is None:
        pcm.schedule_store = None
    else:
        pcm.schedule_store.path.write_text(raw)
    assert not (await _call(pcm, chat))[1]["archive_eligible"]
    assert (await _call(pcm, chat, "POST", {"archive_if_unchanged": chat.last_activity_at}))[0] == 409
    assert not chat.archived


@pytest.mark.parametrize("case", ["task", "schedule", "new_turn"])
async def test_change_during_final_ownership_scan_refuses_commit(tmp_path, monkeypatch, case):
    pcm, chat = _ready(tmp_path, suggested=True)
    ctx = _record_turn(pcm, chat)
    plane = CiaoControlPlane(pcm._config, project_chat_manager=pcm, schedule_manager=None)
    store = plane._task_store("personal")
    task = store.create(title="New work")
    owner = threading.get_ident()
    read_board = TaskBoardStore.list
    scans = []
    loop = asyncio.get_running_loop()
    scanning = asyncio.Event()
    resume = threading.Event()

    def read(board):
        scans.append(threading.get_ident())
        assert owner != scans[-1]
        result = read_board(board)
        if len(scans) == 2:
            loop.call_soon_threadsafe(scanning.set)
            assert resume.wait(5)
        return result

    monkeypatch.setattr(TaskBoardStore, "list", read)
    pending = asyncio.create_task(_call(pcm, chat, "POST", {"archive_if_unchanged": chat.last_activity_at}))
    try:
        await asyncio.wait_for(scanning.wait(), 5)
        if case == "task":
            store.set_linked_chats(task.record.id, expected_revision=task.revision, add=chat.chat_id)
        elif case == "schedule":
            pcm.schedule_store.path.write_text("{")
        else:
            chat.archive_activity_generation += 1
    finally:
        resume.set()
    assert (await pending)[0] == 409
    assert not chat.archived and pcm._transcripts.has_current(ctx, chat.provider)


@pytest.mark.parametrize("case", ["suggested", "inactive", "dismiss", "new_activity", "background"])
async def test_archive_confirmation_rechecks_after_render(tmp_path, monkeypatch, case):
    pcm, chat = _ready(tmp_path, suggested=case == "suggested")
    monkeypatch.setattr(pcm._config.workspace("personal"), "_lifetime_persisted", True)
    ctx = _record_turn(pcm, chat)
    postprocess = AsyncMock()
    monkeypatch.setattr(pcm, "run_archive_postprocess", postprocess)
    for value in (True, None, ""):
        assert (await _call(pcm, chat, "POST", {"archive_if_unchanged": value}))[0] == 400
    assert (await _call(pcm, chat, "POST", {"archive_if_unchanged": "2020-01-02T00:00:00Z"}))[0] == 409
    read = pcm._read_archive_inputs
    loop = asyncio.get_running_loop()
    changed = threading.Event()

    def change():
        if case == "dismiss":
            pcm.dismiss_archive_suggestion(chat)
        elif case == "new_activity":
            chat.last_activity_at = chat_service._activity_iso()
        elif case == "background":
            pcm._shell_finished_pending[chat.chat_id] = [object()]
        changed.set()

    def render(*args, **kwargs):
        outcome = read(*args, **kwargs)
        loop.call_soon_threadsafe(change)
        assert changed.wait(5)
        return outcome

    monkeypatch.setattr(pcm, "_read_archive_inputs", render)
    status, data = await _call(pcm, chat, "POST", {"archive_if_unchanged": chat.last_activity_at})
    if case in {"suggested", "inactive"}:
        assert status == 200 and data["archived_to"] and chat.archived
        assert chat.interactions["events"][-1][2] == ("accepted" if case == "suggested" else "age_review")
        postprocess.assert_awaited_once()
    else:
        assert status == 409 and not chat.archived and pcm._transcripts.has_current(ctx, chat.provider)
        assert not any(e[2] in {"accepted", "manual", "age_review"} for e in chat.interactions.get("events", []))
        postprocess.assert_not_awaited()


@pytest.mark.parametrize(("key", "value"), [
    ("user_turn_origin", {"0": "loop"}), ("user_turn_unattended", {"0": True}), ("user_turn_hops", {"0": 1}),
    ("user_turn_images", {"0": ["a.png"]}), ("schedule_id", "automation"),
])
async def test_a_chat_that_can_never_be_offered_is_told_so_once(tmp_path, key, value):
    """The reminder asked for a call the engine then refused, on every later turn."""
    pcm, chat = _ready(tmp_path)
    stream = ChatStream(prompt_text="Next")
    pcm._broker.register(chat.chat_id, stream)
    assert "Before replying: if the user" in pcm._build_prompt_prefix(chat)
    setattr(chat, key, value)
    prefix = pcm._build_prompt_prefix(chat)
    assert "Before replying: if the user" not in prefix
    assert "Archive suggestions are unavailable in this chat" in prefix
    assert not pcm.archive_candidate(chat, during_turn=True)


@pytest.mark.parametrize(("key", "value"), [
    ("user_turn_origin", "loop"), ("user_turn_origin", "background_run"),
    ("user_turn_unattended", True), ("user_turn_hops", 1),
])
async def test_an_automated_turn_blocks_offers_only_until_a_person_writes_again(tmp_path, key, value):
    pcm, chat = _ready(tmp_path)
    chat.user_turn_count = 2
    getattr(chat, key)["1"] = value
    assert not pcm.archive_candidate(chat) and not pcm.archive_candidate(chat, during_turn=True)
    assert not (await _call(pcm, chat))[1]["archive_eligible"]

    chat.user_turn_count = 3
    assert pcm.archive_candidate(chat, during_turn=True)
    assert (await _call(pcm, chat))[1]["archive_eligible"]
    stream = ChatStream(prompt_text="Next")
    pcm._broker.register(chat.chat_id, stream)
    assert "Before replying: if the user" in pcm._build_prompt_prefix(chat)

    # Work still running keeps blocking, whoever wrote last.
    pcm._providers[chat.chat_id] = SimpleNamespace(running_agents=1, running_shells=0)
    assert not pcm.archive_candidate(chat, during_turn=True)


async def test_a_new_turn_drops_the_sender_markers_a_reset_left_behind(tmp_path):
    pcm, chat = _ready(tmp_path)
    for index in (0, 1):
        chat.record_turn_source(index, unattended=True, origin="loop", hops=2)
    pcm.new_session(chat.chat_id)
    for index in (0, 1):
        chat.record_turn_source(index, unattended=False, origin="", hops=0)
        chat.user_turn_count = index + 1
        chat.last_activity_at = "2020-01-01T00:00:00Z"
        assert pcm.archive_candidate(chat, during_turn=True)
