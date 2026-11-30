from datetime import UTC, datetime, timedelta
from concurrent.futures import ThreadPoolExecutor

import pytest

from ciao.schedules import ScheduleDraftUnavailable, ScheduleEntry, ScheduleStore


NOW = datetime(2026, 1, 1, tzinfo=UTC)


def candidate():
    return ScheduleEntry(schedule_id="sched-test", daily_time_utc="09:00",
                         prompt="hello", chat_id=0, created_at=NOW.isoformat())


def test_draft_is_inert_and_commit_is_durable_and_idempotent(tmp_path):
    store = ScheduleStore(tmp_path)
    draft = store.create_draft(source_chat_id="chat", workspace="work",
                               fields={"title": "Draft"}, now=NOW)
    assert store.list_entries() == []
    assert ScheduleStore(tmp_path).get_draft(draft["draft_id"], now=NOW)["fields"] == {"title": "Draft"}
    entry, created = store.commit_draft(draft["draft_id"], prepare=lambda _: candidate(), now=NOW)
    assert created and entry.schedule_id == "sched-test"
    entry, created = ScheduleStore(tmp_path).commit_draft(
        draft["draft_id"], prepare=lambda _: pytest.fail("replay validated body"), now=NOW)
    assert not created and entry.schedule_id == "sched-test"
    assert len(store.list_entries()) == 1
    store.delete(entry.schedule_id)
    with pytest.raises(ScheduleDraftUnavailable):
        store.commit_draft(draft["draft_id"], prepare=lambda _: candidate(), now=NOW)


def test_expiry_capacity_and_failed_write_are_closed(tmp_path, monkeypatch):
    store = ScheduleStore(tmp_path)
    drafts = [store.create_draft(source_chat_id="chat", workspace="work", fields={}, now=NOW)
              for _ in range(24)]
    with pytest.raises(ValueError):
        store.create_draft(source_chat_id="chat", workspace="work", fields={}, now=NOW)
    with pytest.raises(ScheduleDraftUnavailable):
        store.get_draft(drafts[0]["draft_id"], now=NOW + timedelta(days=7))
    original = store._save
    def fail(_):
        raise OSError("write failed")
    monkeypatch.setattr(store, "_save", fail)
    with pytest.raises(OSError):
        store.commit_draft(drafts[0]["draft_id"], prepare=lambda _: candidate(), now=NOW)
    monkeypatch.setattr(store, "_save", original)
    assert store.list_entries() == []
    assert store.commit_draft(drafts[0]["draft_id"], prepare=lambda _: candidate(), now=NOW)[1]


def test_prepare_refusal_does_not_consume_draft(tmp_path):
    store = ScheduleStore(tmp_path)
    draft = store.create_draft(source_chat_id="chat", workspace="work", fields={}, now=NOW)
    def refuse(_):
        raise ValueError("source or target unavailable")
    with pytest.raises(ValueError):
        store.commit_draft(draft["draft_id"], prepare=refuse, now=NOW)
    assert store.list_entries() == []
    assert store.get_draft(draft["draft_id"], now=NOW)["state"] == "draft"


def test_concurrent_commit_and_receipt_expiry(tmp_path):
    store = ScheduleStore(tmp_path)
    draft = store.create_draft(source_chat_id="chat", workspace="work", fields={}, now=NOW)
    def commit():
        return ScheduleStore(tmp_path).commit_draft(
            draft["draft_id"], prepare=lambda _: candidate(), now=NOW + timedelta(days=1))
    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(lambda _: commit(), range(2)))
    assert sorted(created for _, created in results) == [False, True]
    assert len(store.list_entries()) == 1
    assert store.get_draft(draft["draft_id"], now=NOW + timedelta(days=7))["state"] == "created"
    with pytest.raises(ScheduleDraftUnavailable):
        store.get_draft(draft["draft_id"], now=NOW + timedelta(days=8))
