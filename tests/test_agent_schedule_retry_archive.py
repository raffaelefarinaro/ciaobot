"""Exercise scheduled retry delivery with only the model responses scripted."""

import asyncio
import json
from datetime import UTC, datetime
from pathlib import Path

import pytest

from ciao.models import ResultEvent
from ciao.provider_service import ProviderService
from ciao.schedules import ScheduleManager, ScheduleStore
from tests.test_chat_retry import _make_manager
from tests.test_pre_agent_network_retry import _network_failure


@pytest.mark.parametrize(("reply", "needs_user", "background_reply"), [
    ("All backups verified successfully.", False, False),
    ("Backup storage is full. Which snapshot should I delete?", True, False),
    ("All backups verified successfully.", False, True),
], ids=["routine", "actionable", "new-background-reply"])
async def test_schedule_retry_classifies_recovered_answer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, reply: str, needs_user: bool, background_reply: bool,
) -> None:
    store = ScheduleStore(tmp_path / ".runtime")
    pcm = _make_manager(tmp_path, schedule_store=store)
    project = pcm.create_project("Maintenance", workspace="personal")
    entry = store.create(
        daily_time_utc="08:00", timezone_name="UTC", prompt="Check the backups.",
        model="opus", provider="claude", chat_id=0, frequency="daily",
        web_project_id=project.project_id, workspace="personal", archive_policy="auto",
    )
    entry.created_at = "2026-09-01T00:00:00Z"
    store.replace(entry)
    prompts: list[str] = []
    classified: list[str] = []
    pending_during_classification = []

    async def agent(self, request):
        prompts.append(request.prompt)
        if len(prompts) == 1:
            yield _network_failure(request.model)
        else:
            yield ResultEvent(type="result", result=reply, is_error=False, effective_model=request.model)

    async def helper(prompt, **kwargs):
        if "<run-output>" in prompt:
            classified.append(prompt)
            pending_during_classification.append((
                pcm.result_pending(chat.chat_id),
                any(e["type"] == "chat_result_pending" and not e["pending"] for e in events),
            ))
            if background_reply:
                # A background drain can finish before the classifier returns.
                chat.archive_drain_generation += 1
            return json.dumps({"needs_user": needs_user, "reason": reply})
        return ""

    async def dispatch(row, model, mode, provider, *, target_chat_id=None):
        return await pcm.dispatch_schedule(
            row, row.prompt, model, mode, provider, target_chat_id=target_chat_id,
        )

    monkeypatch.setattr(ProviderService, "execute_streaming", agent)
    monkeypatch.setattr("ciao.providers.oneshot.run_oneshot", helper)
    scheduler = ScheduleManager(
        store=store, prepare_chat=pcm.prepare_schedule_chat, dispatch_to_web=dispatch,
    )
    await scheduler.tick(now=datetime(2026, 9, 2, 8, tzinfo=UTC))
    await asyncio.wait_for(asyncio.gather(*scheduler._run_tasks), timeout=10)
    running = store.get(entry.schedule_id)
    assert running.last_status == "retrying"
    chat = pcm.get_chat(running.last_run_chat_id)
    assert chat.retry_status == "pending" and not chat.archived
    assert not classified

    events = []
    monkeypatch.setattr(pcm._events, "publish", events.append)
    pushes = []
    pcm._push_delay_seconds = 0
    pcm.notify_result_cb = lambda *args: pushes.append(args)
    stream = pcm.try_chat_retry_now(chat.chat_id)
    assert stream is not None
    # Subscribers finish before the driver classifies and archives the answer.
    driver = pcm._streaming.drive_task(chat.chat_id, stream)
    assert driver is not None
    await asyncio.wait_for(driver, timeout=10)
    await asyncio.sleep(0)
    expected = [chat.chat_id] if needs_user or background_reply else []
    assert [e["chat_id"] for e in events if e["type"] == "chat_result_ready"] == expected
    assert [p[0] for p in pushes] == expected
    assert not pcm.result_pending(chat.chat_id)
    assert len(prompts) == 2 and all(p.endswith(entry.prompt) for p in prompts)
    settled = store.get(entry.schedule_id)
    assert settled.last_dispatch_id == running.last_dispatch_id
    assert settled.last_run_chat_id == chat.chat_id
    assert settled.last_status == "ok"
    assert settled.last_completed_on == "2026-09-02"
    assert len(classified) == 1 and reply in classified[0]
    assert pending_during_classification == [(True, False)]
    saved = _make_manager(tmp_path, schedule_store=store).get_chat(chat.chat_id)
    assert not saved.retry_status
    if needs_user or background_reply:
        assert not saved.archived and not saved.archive_path
        assert saved.last_response == reply
    else:
        assert saved.archived and saved.archive_path
        assert reply in (tmp_path / saved.archive_path).read_text()
