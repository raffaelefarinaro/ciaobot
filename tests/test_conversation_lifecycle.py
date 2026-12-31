"""Real registry, transcript and replay lifecycle; no provider subprocess."""

import asyncio
import errno
import json
import os
import threading
import uuid
from types import SimpleNamespace

import pytest

from ciao.models import ChatContext, PromptCancelledEvent, ResultEvent
from ciao.web import conversation_log
from tests.test_chat_handover import _make_manager, _record_turn
from tests.test_start_stream_enospc_repro import admission_case, storage_fault


@pytest.mark.asyncio
async def test_first_dispatch_waits_for_queued_migration(admission_case, monkeypatch):
    pcm, chat, _ = admission_case
    release = threading.Event()
    entered = asyncio.Event()
    prepare = conversation_log.prepare
    dispatched = []

    async def observe_prepare(manager, current):
        entered.set()
        await prepare(manager, current)

    async def provider(chat_id, prompt, **kwargs):
        entered.set()
        dispatched.append(prompt)
        _record_turn(pcm, chat_id, chat.provider, prompt, "answer")
        yield ResultEvent(type="result", result="answer")

    monkeypatch.setattr(pcm, "stream_chat", provider)
    monkeypatch.setattr(conversation_log, "prepare", observe_prepare)
    blocker = conversation_log._io.submit(release.wait, 5)
    try:
        stream = pcm.start_stream(chat.chat_id, "first")
        drive = pcm._streaming.drive_task(chat.chat_id, stream)
        await asyncio.wait_for(entered.wait(), 2)
        before_release = list(dispatched)
    finally:
        release.set()
        await asyncio.wrap_future(blocker)
    await asyncio.wait_for(drive, 5)
    rows, runs = await conversation_log.history(pcm, chat)
    assert before_release == []
    assert dispatched == ["first"]
    assert rows == []
    assert [e["value"]["text"] for run in runs for e in run
            if e.get("name") == "ciao.user_echo"] == ["first"]


@pytest.mark.asyncio
@pytest.mark.parametrize("stop_at", ["prepare_returns", "prepare_cancelled", "provider_cancelled"])
async def test_stop_restores_unsent_prompt_once(admission_case, monkeypatch, stop_at):
    pcm, chat, registry = admission_case
    entered = asyncio.Event()
    release = asyncio.Event()
    dispatched = []
    prepare = conversation_log.prepare

    async def delayed_prepare(manager, current):
        await prepare(manager, current)
        if stop_at != "provider_cancelled":
            entered.set()
            await release.wait()

    async def provider(chat_id, prompt, **kwargs):
        dispatched.append(prompt)
        yield PromptCancelledEvent(type="prompt_cancelled")
        entered.set()
        await release.wait()

    monkeypatch.setattr(conversation_log, "prepare", delayed_prepare)
    monkeypatch.setattr(pcm, "stream_chat", provider)
    stream = pcm.start_stream(chat.chat_id, "unsent", send_id="send-1")
    drive = pcm._streaming.drive_task(chat.chat_id, stream)
    await asyncio.wait_for(entered.wait(), 2)
    if stop_at == "prepare_returns":
        # A cached provider lets Stop wait for the preparation to return.
        monkeypatch.setitem(pcm._providers, chat.chat_id, SimpleNamespace(active_handle=release.set))
    assert await asyncio.wait_for(pcm.stop_chat(chat.chat_id), 5)
    await asyncio.wait_for(drive, 5)
    assert dispatched == (["unsent"] if stop_at == "provider_cancelled" else [])
    saved = json.loads(registry.read_text())["chats"][chat.chat_id]
    assert saved["user_turn_count"] == 0
    assert not saved.get("user_turn_timings")
    assert not saved.get("user_turn_ids")
    assert [entry["text"] for entry in saved["pending_queue"]] == ["unsent"]
    assert saved["pending_queue"][0]["send_ids"] == ["send-1"]
    _, runs = await conversation_log.history(pcm, chat)
    names = [event.get("name") for run in runs for event in run]
    assert names.count("ciao.prompt_cancelled") == 1


@pytest.mark.asyncio
async def test_failed_prepare_does_not_write_a_provider_turn(admission_case, monkeypatch):
    pcm, chat, _ = admission_case

    async def fail_prepare(manager, current):
        raise OSError("migration unavailable")

    monkeypatch.setattr(conversation_log, "prepare", fail_prepare)
    stream = pcm.start_stream(chat.chat_id, "first")
    await asyncio.wait_for(pcm._streaming.drive_task(chat.chat_id, stream), 5)
    assert chat.last_response_status == "error"
    assert pcm._transcripts.peek_turn_count(ChatContext.for_web(chat.chat_id), chat.provider) == 0


@pytest.mark.asyncio
async def test_reset_rotates_persisted_log_identity(admission_case, tmp_path):
    pcm, chat, registry = admission_case
    assert chat.conversation_generation == ""
    for _ in range(2):
        await conversation_log.history(pcm, chat)
        old = conversation_log._path(pcm, chat)
        assert old.exists()
        pcm.new_session(chat.chat_id)
        await conversation_log.flush()
        assert not old.exists()
        assert uuid.UUID(chat.conversation_generation).version == 4
        saved = json.loads(registry.read_text())["chats"][chat.chat_id]
        assert saved["conversation_generation"] == chat.conversation_generation
        assert saved["session_id"] == ""
        assert conversation_log._path(pcm, chat) != old
    restored = _make_manager(tmp_path).get_chat(chat.chat_id)
    assert restored.conversation_generation == chat.conversation_generation


@pytest.mark.asyncio
async def test_archive_retains_log_until_project_deletion(admission_case):
    pcm, chat, _ = admission_case
    active = pcm.create_chat(chat.project_id, title="active", provider="claude")
    _record_turn(pcm, chat.chat_id, chat.provider, "old", "answer")
    for item in (chat, active):
        await conversation_log.history(pcm, item)
    paths = [conversation_log._path(pcm, item) for item in (chat, active)]
    await pcm.archive_chat(chat.chat_id)
    await conversation_log.flush()
    assert chat.archived and all(path.exists() for path in paths)
    assert pcm.delete_project(chat.project_id, delete_vault=True)["deleted"]
    await conversation_log.flush()
    assert not any(path.exists() for path in paths)


@pytest.mark.asyncio
@pytest.mark.parametrize("migrated", [False, True])
async def test_handover_replays_one_display_marker(admission_case, migrated):
    pcm, chat, _ = admission_case
    _record_turn(pcm, chat.chat_id, chat.provider, "old", "answer")
    if migrated:
        await conversation_log.history(pcm, chat)
    pcm.handover_chat(chat.chat_id, provider="claude", model="haiku")
    marker = chat.handover_messages[-1]
    rows, runs = await conversation_log.history(pcm, chat)
    assert not any(row.get("origin") == "handover" for row in rows)
    assert [e for run in runs for e in run if e.get("name") == "ciao.handover"] == [{
        "type": "CUSTOM", "name": "ciao.handover",
        "value": {key: marker[key] for key in ("role", "content", "timestamp", "origin")},
    }]


@pytest.mark.asyncio
@pytest.mark.parametrize("fault, committed", [("audit", True), ("replace", False)])
async def test_handover_event_follows_registry_commit(admission_case, storage_fault, fault, committed):
    pcm, chat, registry = admission_case
    await conversation_log.history(pcm, chat)
    storage_fault(pcm, registry, fault)
    try:
        pcm.handover_chat(chat.chat_id, provider="claude", model="haiku")
    except OSError:
        assert not committed
    assert (json.loads(registry.read_text())["chats"][chat.chat_id]["model"] == "haiku") == committed
    _, runs = await conversation_log.history(pcm, chat)
    assert sum(e.get("name") == "ciao.handover" for run in runs for e in run) == int(committed)


def _texts(runs):
    return [e["delta"] for run in runs for e in run if e["type"] == "TEXT_MESSAGE_CONTENT"]


def _batch(chat_id, run, text):
    return [
        {"type": "RUN_STARTED", "threadId": chat_id, "runId": run},
        {"type": "TEXT_MESSAGE_START", "messageId": f"m-{run}", "role": "assistant"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": f"m-{run}", "delta": text},
        {"type": "TEXT_MESSAGE_END", "messageId": f"m-{run}"},
        {"type": "RUN_FINISHED", "threadId": chat_id, "runId": run},
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("partial", [False, True])
async def test_history_refused_by_a_full_disk_is_written_once_there_is_space(admission_case, monkeypatch, partial):
    pcm, chat, _ = admission_case
    conversation_log.bind(pcm)
    await conversation_log.history(pcm, chat)
    real, full = os.pwrite, [True]

    def pwrite(fd, data, offset):
        if not full[0]:
            return real(fd, data, offset)
        if partial and len(data) > 40:
            return real(fd, data[:40], offset)
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(conversation_log.os, "pwrite", pwrite)
    for run in ("one", "two"):
        conversation_log.append_events(chat.chat_id, _batch(chat.chat_id, run, run))
        await conversation_log.flush()
    with pytest.raises(OSError):
        await conversation_log.prepare(pcm, chat)

    full[0] = False
    await conversation_log.prepare(pcm, chat)
    conversation_log.append_events(chat.chat_id, _batch(chat.chat_id, "three", "three"))
    _, runs = await conversation_log.history(pcm, chat)
    assert _texts(runs) == ["one", "two", "three"]
    assert conversation_log._path(pcm, chat) not in conversation_log._failed


@pytest.mark.asyncio
async def test_a_page_read_right_after_a_retry_uses_the_written_file(admission_case, monkeypatch):
    pcm, chat, _ = admission_case
    conversation_log.bind(pcm)
    conversation_log.append_events(chat.chat_id, _batch(chat.chat_id, "zero", "zero"))

    async def page(offset=0):
        window = conversation_log.HistoryWindow(limit=2, offset=offset)
        _, runs = await conversation_log.history(pcm, chat, window)
        return _texts(runs), window.total_runs

    assert await page() == (["zero"], 1)
    real = os.pwrite

    def refuse(*_args):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(conversation_log.os, "pwrite", refuse)
    for run in ("one", "two"):
        conversation_log.append_events(chat.chat_id, _batch(chat.chat_id, run, run))
        await conversation_log.flush()
    monkeypatch.setattr(conversation_log.os, "pwrite", real)
    # The read itself writes the backlog, then answers from the index it just extended.
    assert await page() == (["one", "two"], 3)
    assert await page(offset=1) == (["zero", "one"], 3)
    conversation_log._indexes.clear()
    assert await page() == (["one", "two"], 3)


@pytest.mark.asyncio
async def test_unsafe_file_diagnostic_and_retry(admission_case, monkeypatch, caplog):
    pcm, chat, _ = admission_case
    conversation_log.bind(pcm)
    await conversation_log.history(pcm, chat)
    with monkeypatch.context() as patch:
        patch.setattr(conversation_log, "is_private_descriptor_strict", lambda fd: False)
        conversation_log.append_events(chat.chat_id, _batch(chat.chat_id, "one", "private-content"))
        await conversation_log.flush()
    assert "reason=unsafe_file errno=none history=retry_pending" in caplog.text
    assert "private-content" not in caplog.text
    assert str(conversation_log._path(pcm, chat)) not in caplog.text
    _, runs = await conversation_log.history(pcm, chat)
    assert _texts(runs) == ["private-content"]


@pytest.mark.asyncio
async def test_too_much_unsaved_history_is_reported_as_incomplete(admission_case, monkeypatch, caplog):
    pcm, chat, _ = admission_case
    conversation_log.bind(pcm)
    await conversation_log.history(pcm, chat)
    real = os.pwrite

    def refuse(*_args):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(conversation_log, "_MAX_UNSAVED_EVENTS", 6)
    monkeypatch.setattr(conversation_log.os, "pwrite", refuse)
    for run in ("one", "two"):
        conversation_log.append_events(chat.chat_id, _batch(chat.chat_id, run, run))
        await conversation_log.flush()
    monkeypatch.setattr(conversation_log.os, "pwrite", real)
    assert f"reason=os_error errno={errno.ENOSPC} history=retry_pending" in caplog.text
    assert "reason=backlog_limit errno=none history=incomplete" in caplog.text
    assert "No space left on device" not in caplog.text
    with pytest.raises(OSError, match="Incomplete conversation history"):
        await conversation_log.prepare(pcm, chat)
