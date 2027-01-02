"""Schedules never dispatch into a dead chat, and failures are observable.

Issue #407: a chat-bound schedule whose target chat was archived resumed the
reclaimed provider session and failed instantly with `stream error` — recorded
only in the job log, invisible everywhere a user looks, and repeated forever.
Two fixes are covered here:

1. `prepare_schedule_chat` re-homes a fixed-chat entry whose target is
   archived or deleted (any cadence, not just interval): the archived
   transcript is forked, or a fresh chat opens in the entry's project, and
   `web_chat_id` is re-pointed on the entry (which the tick paths persist).
2. A failed dispatch stamps `last_status: "error"` on the stored row, which
   the PWA sidebar reads as needs-attention.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.schedules import ScheduleEntry, ScheduleStore
from ciao.sessions import StateStore
from ciao.transcripts import TranscriptStore
from ciao.web.project_chats import ProjectChatManager


def _make_manager(tmp_path: Path) -> ProjectChatManager:
    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    config = CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=tmp_path,
        state_path=runtime / "state.json",
        media_root=runtime / "media",
        workspaces={
            name: WorkspaceConfig(name=name, vault_root=f"memory-vault/{name}")
            for name in ("personal",)
        },
    )
    state = StateStore(config.state_path, tmp_path, config.media_root)
    transcripts = TranscriptStore(runtime, tmp_path / "transcripts")
    return ProjectChatManager(
        config,
        state_store=state,
        transcript_store=transcripts,
        path=runtime / "web_projects.json",
    )


def _entry(*, web_chat_id: str | None, frequency: str = "daily") -> ScheduleEntry:
    return ScheduleEntry(
        schedule_id="sched-deadtarget",
        daily_time_utc="08:00" if frequency != "interval" else "",
        prompt="Morning briefing.",
        chat_id=0,
        created_at="2026-09-01T00:00:00Z",
        frequency=frequency,
        web_chat_id=web_chat_id,
        workspace="personal",
        title="Morning briefing",
    )


def _archived_transcript(tmp_path: Path, chat_id: str) -> str:
    rel = f"memory-vault/personal/Logs/Chats/{chat_id}/claude/2026-06-10T12-00-00Z-sess.md"
    path = tmp_path / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "---\n"
        "provider: claude\n"
        "context: Archived Briefing\n"
        "active_model: sonnet\n"
        "session_id: sess1\n"
        "started: 2026-06-10T12:00:00Z\n"
        "ended: 2026-06-10T13:00:00Z\n"
        "---\n\n"
        "## Turn 1\n\n"
        "- Time: 2026-06-10T12:00:00Z\n"
        "### User\n\n"
        "```text\n"
        "What is the capital of Italy?\n"
        "```\n\n"
        "### Assistant\n\n"
        "```text\n"
        "Rome.\n"
        "```\n",
        encoding="utf-8",
    )
    return rel


def test_archived_target_forks_a_replacement_for_a_wall_clock_entry(
    tmp_path: Path,
) -> None:
    """The issue's repro: daily schedule, target chat archived afterwards.

    Before the fix the next run resumed the dead provider session and failed
    in ~100ms with an invisible `stream error`, every run, forever. Now the
    archived transcript is forked into a fresh chat and the entry re-points.
    """
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    target = pcm.create_chat(project.project_id, title="Daily brief", model="opus")
    target.archived = True
    target.archive_path = _archived_transcript(tmp_path, target.chat_id)
    pcm._save()

    entry = _entry(web_chat_id=target.chat_id)
    chat_id = pcm.prepare_schedule_chat(entry, entry.prompt, "opus", "auto", "claude")

    assert chat_id is not None
    assert chat_id != target.chat_id
    replacement = pcm.get_chat(chat_id)
    assert replacement is not None
    assert replacement.archived is False
    assert replacement.handover_context_pending is True
    assert pcm.get_chat(target.chat_id).archived is True
    # The re-point lands on the entry so the next run does not fork again.
    assert entry.web_chat_id == chat_id


def test_missing_target_opens_a_fresh_chat_for_a_wall_clock_entry(
    tmp_path: Path,
) -> None:
    pcm = _make_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    target = pcm.create_chat(project.project_id, title="Daily brief", model="opus")
    del pcm._chats[target.chat_id]

    entry = _entry(web_chat_id=target.chat_id)
    # Real write paths stamp the chat's project as the re-home fallback while
    # the chat exists (see stamp_fallback_project); mirror that here.
    entry.fallback_project_id = project.project_id
    chat_id = pcm.prepare_schedule_chat(entry, entry.prompt, "opus", "auto", "claude")

    assert chat_id is not None
    assert chat_id != target.chat_id
    replacement = pcm.get_chat(chat_id)
    assert replacement is not None
    assert replacement.project_id == project.project_id
    assert entry.web_chat_id == chat_id


def test_missing_target_without_a_fallback_rehomes_into_general(
    tmp_path: Path,
) -> None:
    """A weaker claim than the stamped fallback, but still better than
    failing every run: the workspace's General project hosts the run."""
    pcm = _make_manager(tmp_path)
    pcm.create_project("Holder", workspace="personal")
    entry = _entry(web_chat_id="chat-gone")
    chat_id = pcm.prepare_schedule_chat(entry, entry.prompt, "opus", "auto", "claude")

    assert chat_id is not None
    replacement = pcm.get_chat(chat_id)
    assert replacement is not None
    general = next(
        p for p in pcm.list_projects("personal") if p.name == "General"
    )
    assert replacement.project_id == general.project_id
    assert entry.web_chat_id == chat_id


def test_unrecoverable_target_still_returns_none(tmp_path: Path) -> None:
    """No archived transcript to fork and no project/workspace we know about:
    the caller disables the entry rather than erroring every run."""
    pcm = _make_manager(tmp_path)
    entry = _entry(web_chat_id="chat-gone")
    entry.workspace = "no-such-workspace"

    assert pcm.prepare_schedule_chat(entry, entry.prompt, "opus", "auto", "claude") is None


def _dispatch_manager(tmp_path: Path):
    """A real manager wired to a store, with `start_stream` stubbed per-test."""
    pcm = _make_manager(tmp_path)
    runtime = tmp_path / ".runtime"
    store = ScheduleStore(runtime)
    pcm.schedule_store = store
    return pcm, store


def _stream_stub(events: list[dict]):
    """Replace `start_stream` with one that replays `events` then ends."""

    def _fake_start_stream(chat_id, prompt, *args, **kwargs):
        from ciao.web.chat_broker import ChatStream

        stream = ChatStream(prompt_text=prompt)
        for event in events:
            stream.publish(event)
        stream.finish()
        return stream

    return _fake_start_stream


def test_failed_dispatch_stamps_last_status_on_the_row(tmp_path: Path) -> None:
    """An endless string of invisible `stream error` job records is not an
    observable failure. The stored row must say so where the sidebar reads."""
    import asyncio

    pcm, store = _dispatch_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Daily brief", model="opus")
    entry = store.create(
        daily_time_utc="08:00",
        prompt="brief",
        model="opus",
        chat_id=0,
        frequency="daily",
        web_chat_id=chat.chat_id,
        workspace="personal",
    )
    pcm.start_stream = _stream_stub([{"type": "error"}])  # type: ignore[method-assign]

    result = asyncio.run(
        pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude")
    )

    assert result["status"] == "error"
    stored = store.get(entry.schedule_id)
    assert stored is not None
    assert stored.last_status == "error"


def test_later_clean_run_clears_the_error_stamp(tmp_path: Path) -> None:
    """A one-off failure must not brand the entry unhealthy forever.

    Interval entries self-heal through _run_interval's write-back; a
    wall-clock entry has no such write-back, so the dispatch stamps "ok" on
    a completed run and the sidebar warning disappears with it.
    """
    import asyncio

    pcm, store = _dispatch_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Daily brief", model="opus")
    entry = store.create(
        daily_time_utc="08:00",
        prompt="brief",
        model="opus",
        chat_id=0,
        frequency="daily",
        web_chat_id=chat.chat_id,
        workspace="personal",
    )
    entry.last_status = "error"
    store.replace(entry)
    pcm.start_stream = _stream_stub(
        [{"type": "result", "text": "done", "is_error": False}]
    )  # type: ignore[method-assign]

    result = asyncio.run(
        pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude")
    )

    assert result["status"] == "ok"
    assert store.get(entry.schedule_id).last_status == "ok"


def test_successful_dispatch_does_not_stamp_last_status(tmp_path: Path) -> None:
    import asyncio

    pcm, store = _dispatch_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Daily brief", model="opus")
    entry = store.create(
        daily_time_utc="08:00",
        prompt="brief",
        model="opus",
        chat_id=0,
        frequency="daily",
        web_chat_id=chat.chat_id,
        workspace="personal",
    )
    pcm.start_stream = _stream_stub(
        [{"type": "result", "text": "done", "is_error": False}]
    )  # type: ignore[method-assign]

    result = asyncio.run(
        pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude")
    )

    assert result["status"] == "ok"
    stored = store.get(entry.schedule_id)
    assert stored is not None
    # A completed run records its own health ("ok"), which is what clears a
    # stale error stamp from an earlier failed run.
    assert stored.last_status == "ok"


def test_skipped_dispatch_stamps_last_status_on_the_row(tmp_path: Path) -> None:
    """A wall-clock run stopped for a permission request or question is
    classified "skipped", and unlike an interval run there is no later
    write-back: the row must carry it or the SchedulePanel's "last run needs
    you" branch can never appear."""
    import asyncio

    pcm, store = _dispatch_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Daily brief", model="opus")
    entry = store.create(
        daily_time_utc="08:00",
        prompt="brief",
        model="opus",
        chat_id=0,
        frequency="daily",
        web_chat_id=chat.chat_id,
        workspace="personal",
    )
    pcm.start_stream = _stream_stub(
        [
            {"type": "permission_request"},
            {"type": "result", "text": "Waiting for approval", "is_error": False},
        ]
    )  # type: ignore[method-assign]

    result = asyncio.run(
        pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude")
    )

    assert result["status"] == "skipped"
    stored = store.get(entry.schedule_id)
    assert stored is not None
    assert stored.last_status == "skipped"


def _retry_dispatch(tmp_path: Path, kind: str) -> tuple[dict, object]:
    import asyncio

    pcm, store = _dispatch_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Daily brief", model="opus")
    entry = store.create(
        daily_time_utc="08:00", prompt="brief", model="opus",
        chat_id=0, frequency="daily", web_chat_id=chat.chat_id, workspace="personal",
    )
    chat.retry_status = "pending"
    chat.retry_kind = kind
    chat.retry_prompt = "brief"
    pcm.start_stream = _stream_stub(
        [{"type": "result", "text": "network looks down", "is_error": False}]
    )  # type: ignore[method-assign]
    result = asyncio.run(
        pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude")
    )
    return result, store.get(entry.schedule_id)


def test_network_retry_stamps_retrying_not_skipped(tmp_path: Path) -> None:
    result, stored = _retry_dispatch(tmp_path, "network")

    assert result["status"] == "retrying"
    assert stored is not None
    assert stored.last_status == "retrying"
    assert stored.last_completed_on == ""


def test_quota_retry_still_stamps_skipped(tmp_path: Path) -> None:
    result, stored = _retry_dispatch(tmp_path, "quota")

    assert result["status"] == "skipped"
    assert stored is not None
    assert stored.last_status == "skipped"


def _retrying_row(pcm, store, dispatch_id: str = "2026-06-15#abc"):
    project = pcm.create_project("Holder", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Daily brief", model="opus")
    entry = store.create(
        daily_time_utc="08:00", prompt="brief", model="opus",
        chat_id=0, frequency="daily", web_chat_id=chat.chat_id, workspace="personal",
    )
    entry.last_status = "retrying"
    entry.last_run_chat_id = chat.chat_id
    entry.last_dispatch_id = dispatch_id
    store.replace(entry)
    return chat, entry


def test_retry_turn_end_settles_the_retrying_row(tmp_path: Path) -> None:
    pcm, store = _dispatch_manager(tmp_path)
    chat, entry = _retrying_row(pcm, store)
    chat.retry_status = "pending"

    pcm._settle_schedule_retry(chat.chat_id, succeeded=True)
    assert store.get(entry.schedule_id).last_status == "retrying"

    chat.retry_status = ""
    pcm._settle_schedule_retry(chat.chat_id, succeeded=True)
    stored = store.get(entry.schedule_id)
    assert stored.last_status == "ok"
    assert stored.last_completed_on == "2026-06-15"

    chat2, entry2 = _retrying_row(pcm, store)
    pcm._settle_schedule_retry(chat2.chat_id, succeeded=False)
    assert store.get(entry2.schedule_id).last_status == "error"


def test_stopping_a_network_retry_fails_the_run(tmp_path: Path) -> None:
    import asyncio

    pcm, store = _dispatch_manager(tmp_path)

    async def _go():
        chat, entry = _retrying_row(pcm, store)
        assert pcm.arm_network_retry(chat.chat_id, "brief") == "armed"
        pcm.stop_chat_retry(chat.chat_id)
        return entry

    entry = asyncio.run(_go())

    assert store.get(entry.schedule_id).last_status == "error"


def test_network_retry_cap_fails_the_run(tmp_path: Path) -> None:
    import asyncio

    pcm, store = _dispatch_manager(tmp_path)

    async def _go():
        chat, entry = _retrying_row(pcm, store)
        chat.retry_status = "pending"
        chat.retry_kind = "network"
        chat.retry_prompt = "brief"
        chat.retry_attempts = 3
        assert pcm.try_chat_retry_now(chat.chat_id) is None
        return chat, entry

    chat, entry = asyncio.run(_go())

    assert store.get(entry.schedule_id).last_status == "error"
    assert chat.retry_status == "stopped"


async def _switched_kind_turn(tmp_path: Path, *, error: bool) -> tuple[object, object]:
    from ciao.models import ResultEvent

    pcm, store = _dispatch_manager(tmp_path)
    chat, entry = _retrying_row(pcm, store)
    chat.retry_status = "pending"
    chat.retry_kind = "connection"
    chat.retry_prompt = "brief"

    async def fake_stream_chat(chat_id, prompt, images=None, **_kwargs):
        if error:
            from ciao.web.project_chats import _MAX_CONNECTION_DROP_RETRIES

            chat.retry_attempts = _MAX_CONNECTION_DROP_RETRIES
        yield ResultEvent(
            type="result", result="API Error: Connection closed mid-response." if error else "done", session_id="s",
            is_error=error, effective_model=chat.model, usage={}, quota={},
            cost_usd=0.0,
        )

    pcm.stream_chat = fake_stream_chat  # type: ignore[assignment]
    stream = pcm.try_chat_retry_now(chat.chat_id)
    assert stream is not None
    async for _ in stream.subscribe():
        pass
    return store, entry


def test_switched_kind_retry_turn_settles_the_retrying_row(tmp_path: Path) -> None:
    import asyncio

    store, entry = asyncio.run(_switched_kind_turn(tmp_path, error=False))

    assert store.get(entry.schedule_id).last_status == "ok"


def test_switched_kind_retry_turn_that_errors_after_cap_fails_the_row(
    tmp_path: Path,
) -> None:
    import asyncio

    store, entry = asyncio.run(_switched_kind_turn(tmp_path, error=True))

    assert store.get(entry.schedule_id).last_status == "error"


def test_deleting_the_run_chat_fails_a_retrying_run(tmp_path: Path) -> None:
    import asyncio

    pcm, store = _dispatch_manager(tmp_path)

    async def _go():
        chat, entry = _retrying_row(pcm, store)
        assert pcm.delete_chat(chat.chat_id) is True
        return entry

    entry = asyncio.run(_go())

    assert store.get(entry.schedule_id).last_status == "error"


@pytest.mark.parametrize("verdict", ["archive", "notify", "read", "archive_failed", "new_turn", "retry"])
async def test_result_push_waits_for_auto_archive_decision(tmp_path: Path, verdict: str, monkeypatch) -> None:
    import asyncio
    import json
    from types import SimpleNamespace

    from ciao.models import ResultEvent
    from ciao.web.routes_api import menubar_chats_endpoint

    pcm, store = _dispatch_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    entry = store.create(
        daily_time_utc="08:00", prompt="brief", model="opus", chat_id=0,
        frequency="daily", web_project_id=project.project_id, workspace="personal", archive_policy="auto",
    )
    cid = pcm.prepare_schedule_chat(entry, entry.prompt, "opus", "auto", "claude")
    assert cid
    entry.last_run_chat_id = cid
    entry.last_dispatch_id = "2026-06-15#first"
    entry.last_status = "running"
    store.replace(entry)
    pushes = []
    events = []
    monkeypatch.setattr(pcm._events, "publish", events.append)
    if verdict == "archive_failed":
        async def refuse(*args, **kwargs):
            raise RuntimeError("archive unavailable")

        monkeypatch.setattr(pcm, "archive_chat", refuse)

    def ready():
        return [event for event in events if event["type"] == "chat_result_ready"]

    async def attention():
        app = SimpleNamespace(state=SimpleNamespace(project_chat_manager=pcm))
        response = await menubar_chats_endpoint(SimpleNamespace(app=app, query_params={"widget": "1"}))
        return json.loads(response.body)["attention_count"]

    pcm._push_delay_seconds = 0
    pcm.notify_result_cb = lambda *args: pushes.append(args)

    async def succeed(chat_id, prompt, **kwargs):
        yield ResultEvent(type="result", result="Nothing new." if prompt == "brief" else "New answer.", is_error=False)

    decisions = []

    async def decide(*args, **kwargs):
        # Run the push timer to expiry before returning the archive decision.
        await asyncio.sleep(0)
        decisions.append((len(pushes), len(ready()), await attention()))
        if verdict == "read":
            pcm.mark_read(cid)
        elif verdict == "new_turn":
            stream = pcm.start_stream(cid, "A new question")
            async for _ in stream.subscribe():
                pass
        elif verdict == "retry":
            pcm.get_chat(cid).retry_status = "pending"
            pcm.get_chat(cid).retry_kind = "network"
        return verdict in ("notify", "read")

    pcm.stream_chat = succeed
    pcm._schedule_run_needs_user = decide
    await pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude", target_chat_id=cid)
    await asyncio.sleep(0)
    assert decisions == [(0, 0, 0)]
    assert not pcm.result_pending(cid)
    assert pcm.get_chat(cid).archived == (verdict == "archive")
    expected = [cid] if verdict in ("notify", "archive_failed", "new_turn") else []
    if verdict == "new_turn":
        assert [e["snippet"] for e in ready()] == ["New answer."]
    if verdict != "retry":
        assert await attention() == len(expected)
    assert [event["chat_id"] for event in ready()] == expected
    assert [call[0] for call in pushes] == expected


@pytest.mark.parametrize("reason", ["failure", "question", "permission"])
async def test_auto_archive_does_not_hide_attention(tmp_path: Path, reason: str, monkeypatch) -> None:
    pcm, _ = _dispatch_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Report")
    events = []
    monkeypatch.setattr(pcm._events, "publish", events.append)
    decision = pcm._begin_archive_decision(chat.chat_id)
    chat.last_response_status = "success"
    if reason == "failure":
        chat.last_error = "Failed"
        chat.last_response_status = "error"
    elif reason == "question":
        chat.pending_question = "Which file?"
    else:
        chat.pending_permission = "Approve?"
    pcm._announce_result_ready(chat.chat_id, chat.project_id, chat.title, reason)
    assert not pcm.result_pending(chat.chat_id)
    assert [e["snippet"] for e in events if e["type"] == "chat_result_ready"] == [reason]
    pcm._end_archive_decision(chat.chat_id, decision)
    assert len([e for e in events if e["type"] == "chat_result_ready"]) == 1


@pytest.mark.parametrize("replay", [True, False])
async def test_archived_run_credits_only_a_successful_retry_not_a_follow_up(tmp_path: Path, replay: bool) -> None:
    from ciao.models import ResultEvent

    pcm, store = _dispatch_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    entry = store.create(
        daily_time_utc="08:00", prompt="brief", model="opus", chat_id=0,
        frequency="daily", web_project_id=project.project_id, workspace="personal",
    )
    cid = pcm.prepare_schedule_chat(entry, entry.prompt, "opus", "auto", "claude")
    assert cid
    entry.last_run_chat_id = cid
    entry.last_dispatch_id = "2026-06-15#first"
    entry.last_status = "running"
    store.replace(entry)

    async def fail(chat_id, prompt, **kwargs):
        yield ResultEvent(type="result", result="Provider authentication failed.", is_error=True)

    async def succeed(chat_id, prompt, **kwargs):
        yield ResultEvent(type="result", result="done", is_error=False)

    pcm.stream_chat = fail
    await pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude", target_chat_id=cid)
    assert store.get(entry.schedule_id).last_status == "error"
    pcm.stream_chat = succeed
    chat = pcm.get_chat(cid)
    if replay:
        stream = pcm.resend_failed_turn(cid, chat.failure_id, confirm_replay=True)
    else:
        stream = pcm.start_stream(cid, "What time is it?")
    assert stream is not None
    async for _ in stream.subscribe():
        pass
    assert chat.last_response_status == "success"
    assert store.get(entry.schedule_id).last_status == ("ok" if replay else "error")
    await pcm.archive_chat(cid)
    assert chat.archived
    saved = store.get(entry.schedule_id)
    assert saved.last_status == ("ok" if replay else "error")
    assert saved.last_completed_on == ("2026-06-15" if replay else "")


async def test_run_now_after_deleting_failed_project_chat_preserves_daily_slot(tmp_path: Path) -> None:
    import asyncio
    from datetime import UTC, datetime

    from ciao.schedules import ScheduleManager, compute_next_run

    pcm, store = _dispatch_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    entry = store.create(
        daily_time_utc="08:00", timezone_name="UTC", prompt="brief", model="opus", chat_id=0,
        frequency="daily", web_project_id=project.project_id, workspace="personal",
    )
    cid = pcm.prepare_schedule_chat(entry, entry.prompt, "opus", "auto", "claude")
    assert cid
    entry.last_run_chat_id = cid
    entry.last_triggered_on = "2026-06-15"
    entry.last_dispatch_id = "2026-06-15#first"
    entry.last_status = "error"
    store.replace(entry)
    assert pcm.delete_chat(cid)

    async def dispatch(row, model, mode, provider, *, target_chat_id):
        return await pcm.dispatch_schedule(row, row.prompt, model, mode, provider, target_chat_id=target_chat_id)

    pcm.start_stream = _stream_stub([{"type": "result", "text": "done", "is_error": False}])
    mgr = ScheduleManager(store=store, prepare_chat=pcm.prepare_schedule_chat, dispatch_to_web=dispatch)
    now = datetime(2026, 6, 16, 7, tzinfo=UTC)
    result = await mgr.dispatch_now(entry.schedule_id, now=now)
    await asyncio.gather(*mgr._run_tasks)
    assert result["chat_id"] != cid
    assert pcm.get_chat(result["chat_id"]).project_id == project.project_id
    saved = store.get(entry.schedule_id)
    assert saved.last_status == "ok"
    assert saved.last_run_chat_id == result["chat_id"]
    assert saved.web_project_id == project.project_id and not saved.web_chat_id
    assert saved.last_triggered_on == "2026-06-15"
    assert compute_next_run(saved, now) == datetime(2026, 6, 16, 8, tzinfo=UTC)


def test_health_stamp_publishes_schedules_changed(tmp_path: Path) -> None:
    """An open sidebar or Automations page refetches only on the
    schedules_changed event; the health write must publish it or the new
    status stays invisible until an unrelated reload."""
    import asyncio

    pcm, store = _dispatch_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Daily brief", model="opus")
    entry = store.create(
        daily_time_utc="08:00",
        prompt="brief",
        model="opus",
        chat_id=0,
        frequency="daily",
        web_chat_id=chat.chat_id,
        workspace="personal",
    )
    pcm.start_stream = _stream_stub([{"type": "error"}])  # type: ignore[method-assign]

    published: list[dict] = []
    original_publish = pcm.events.publish
    pcm.events.publish = lambda event: published.append(event)  # type: ignore[method-assign]

    try:
        asyncio.run(
            pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude")
        )
    finally:
        pcm.events.publish = original_publish  # type: ignore[method-assign]

    stored = store.get(entry.schedule_id)
    assert stored is not None
    assert stored.last_status == "error"
    assert {"type": "schedules_changed"} in published


def test_rehomed_wall_clock_replacement_keeps_the_dispatch_provider(
    tmp_path: Path,
) -> None:
    """A wall-clock entry whose chat vanished and whose workspace default
    provider differs from the dispatch's resolved provider must not have its
    replacement chat silently defaulted to that workspace engine: dispatch
    runs the replacement chat's provider, and would feed it a model picked
    for a different one."""
    import asyncio

    pcm, store = _dispatch_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Daily brief", model="opus")
    entry = store.create(
        daily_time_utc="08:00",
        prompt="brief",
        model="opus",
        chat_id=0,
        frequency="daily",
        web_chat_id=chat.chat_id,
        workspace="personal",
    )
    # The dispatch resolves a provider that differs from the workspace default
    # create_chat would otherwise give the replacement.
    resolved_provider = "opencode"
    assert pcm._config.default_provider_for_workspace("personal") == "claude"

    del pcm._chats[chat.chat_id]  # target chat gone -> re-home creates a fresh one
    pcm.start_stream = _stream_stub(
        [{"type": "result", "text": "done", "is_error": False}]
    )  # type: ignore[method-assign]

    result = asyncio.run(
        pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", resolved_provider)
    )

    replacement = pcm.get_chat(result["chat_id"])
    assert replacement is not None
    assert replacement.model == "opus"
    assert replacement.mode == "auto"
    assert replacement.provider == "opencode"


def test_a_superseded_run_does_not_restamp_the_current_dispatch(
    tmp_path: Path,
) -> None:
    """Issue #490, at the seam where the outcome is actually written.

    The run's entry snapshot names the dispatch it belongs to. When the stored
    row has moved on to a newer dispatch (an overlapping "Run now", or the cron
    slot arriving while a manual run streams), the health field describes that
    newer run and this one has no business writing it.
    """
    import asyncio

    pcm, store = _dispatch_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Daily brief", model="opus")
    entry = store.create(
        daily_time_utc="08:00",
        prompt="brief",
        model="opus",
        chat_id=0,
        frequency="daily",
        web_chat_id=chat.chat_id,
        workspace="personal",
    )
    # This run started under one dispatch...
    entry.last_dispatch_id = "2026-06-15#aaaaaaaaaaaa"
    # ...and a newer one has since taken the row over and is still streaming.
    superseding = store.get(entry.schedule_id)
    superseding.last_dispatch_id = "2026-06-15#bbbbbbbbbbbb"
    superseding.last_status = "running"
    store.replace(superseding)
    pcm.start_stream = _stream_stub([{"type": "error"}])  # type: ignore[method-assign]

    result = asyncio.run(
        pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude")
    )

    # The run's own result is still reported (and recorded in the job log)...
    assert result["status"] == "error"
    stored = store.get(entry.schedule_id)
    # ...but the entry keeps describing the run that is actually its latest.
    assert stored.last_status == "running"
    assert stored.last_dispatch_id == "2026-06-15#bbbbbbbbbbbb"


def test_a_superseded_run_still_credits_the_slot_it_completed(
    tmp_path: Path,
) -> None:
    """The other half of the rule. Completion belongs to the occurrence the run
    was dispatched for, not to whichever dispatch the row names now — otherwise
    a slot whose work is done is replayed because a later run for it failed.
    """
    import asyncio

    pcm, store = _dispatch_manager(tmp_path)
    project = pcm.create_project("Holder", workspace="personal")
    chat = pcm.create_chat(project.project_id, title="Daily brief", model="opus")
    entry = store.create(
        daily_time_utc="08:00",
        prompt="brief",
        model="opus",
        chat_id=0,
        frequency="daily",
        web_chat_id=chat.chat_id,
        workspace="personal",
    )
    entry.last_dispatch_id = "2026-06-15#aaaaaaaaaaaa"
    superseding = store.get(entry.schedule_id)
    superseding.last_dispatch_id = "2026-06-15#bbbbbbbbbbbb"
    superseding.last_status = "running"
    store.replace(superseding)
    pcm.start_stream = _stream_stub(
        [{"type": "result", "text": "done", "is_error": False}]
    )  # type: ignore[method-assign]

    result = asyncio.run(
        pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude")
    )

    assert result["status"] == "ok"
    stored = store.get(entry.schedule_id)
    assert stored.last_completed_on == "2026-06-15"
    assert stored.last_status == "running"
