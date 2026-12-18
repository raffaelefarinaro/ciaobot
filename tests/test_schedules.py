"""Tests for schedule persistence, dispatch, and startup catch-up."""

from __future__ import annotations

import asyncio
import dataclasses
import json
import re
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from ciao.schedules import ScheduleManager, ScheduleStore, normalize_days_of_week


@pytest.fixture
def store(tmp_path: Path) -> ScheduleStore:
    return ScheduleStore(tmp_path)


async def _make_manager(store: ScheduleStore):
    dispatched: list[str] = []

    async def dispatch(entry, model, mode, provider, *, target_chat_id=None):
        dispatched.append(entry.schedule_id)

    mgr = ScheduleManager(
        store=store,
        dispatch_to_web=dispatch,
    )
    return mgr, dispatched


def _set_created_at(
    store: ScheduleStore,
    entry,
    created_at: str = "2026-01-01T00:00:00Z",
):
    """Give time-travel tests a deterministic creation floor."""
    entry.created_at = created_at
    store.replace(entry)
    return entry


def test_schedule_policy_fields_default_for_legacy_entries(tmp_path: Path) -> None:
    path = tmp_path / "schedules.json"
    path.write_text(
        (
            '{"schedules":[{'
            '"schedule_id":"sched-legacy",'
            '"daily_time_utc":"01:00",'
            '"prompt":"legacy",'
            '"chat_id":0,'
            '"created_at":"2026-06-06T00:00:00Z"'
            '}]}'
        ),
        encoding="utf-8",
    )
    store = ScheduleStore(tmp_path)
    entry = store.get("sched-legacy")
    assert entry is not None
    assert entry.archive_policy == "manual"


def test_schedule_policy_fields_round_trip(store: ScheduleStore) -> None:
    entry = store.create(
        daily_time_utc="01:00",
        prompt="curate",
        model="sonnet",
        chat_id=0,
        frequency="daily",
        archive_policy="auto",
    )
    reloaded = store.get(entry.schedule_id)
    assert reloaded is not None
    assert reloaded.archive_policy == "auto"


def test_system_schedules_load_from_stock_not_runtime(tmp_path: Path) -> None:
    (tmp_path / "schedules.json").write_text(
        json.dumps(
            {
                "schedules": [
                    {
                        "schedule_id": "sched-user",
                        "daily_time_utc": "08:00",
                        "prompt": "user routine",
                        "chat_id": 0,
                        "created_at": "2026-06-06T00:00:00Z",
                    },
                    {
                        "schedule_id": "system-old-copy",
                        "scope": "system",
                        "daily_time_utc": "09:00",
                        "prompt": "stale copied system routine",
                        "chat_id": 0,
                        "created_at": "2026-06-06T00:00:00Z",
                    },
                ]
            }
        ),
        encoding="utf-8",
    )
    store = ScheduleStore(tmp_path, include_system=True)

    schedules = store.list_entries()

    assert store.get("sched-user") is not None
    assert store.get("sched-user").prompt == "user routine"
    assert store.get("system-old-copy") is None
    assert any(item.schedule_id == "system-memory-curation" for item in schedules)


def test_system_schedule_state_persists_separately(tmp_path: Path) -> None:
    store = ScheduleStore(tmp_path, include_system=True)
    entry = store.get("system-memory-curation")
    assert entry is not None

    entry.last_triggered_on = "2026-07-05"
    entry.last_dispatched_at = "2026-07-05T01:00:00"
    entry.enabled = False
    entry.workspace = "work"
    store.replace(entry)

    runtime = json.loads((tmp_path / "schedules.json").read_text(encoding="utf-8")) if (tmp_path / "schedules.json").exists() else {"schedules": []}
    state = json.loads((tmp_path / "system_schedules_state.json").read_text(encoding="utf-8"))
    reloaded = ScheduleStore(tmp_path, include_system=True).get("system-memory-curation")

    assert runtime == {"schedules": []}
    assert state["schedules"]["system-memory-curation"]["last_triggered_on"] == "2026-07-05"
    assert state["schedules"]["system-memory-curation"]["workspace"] == "work"
    assert reloaded is not None
    assert reloaded.enabled is False
    assert reloaded.last_triggered_on == "2026-07-05"
    assert reloaded.workspace == "work"
    assert "references/memory-operations/guide.md" in reloaded.prompt
    assert "curation-pass-1-unsure.md" in reloaded.prompt


def test_upgraded_store_resolves_packaged_care_paths_and_keeps_saved_state(tmp_path: Path) -> None:
    from importlib import resources

    old_state = {
        "schedules": {
            "system-memory-curation": {
                "enabled": False,
                "last_triggered_on": "2026-11-20",
                "workspace": "work",
            }
        }
    }
    (tmp_path / "system_schedules_state.json").write_text(json.dumps(old_state), encoding="utf-8")
    (tmp_path / "schedules.json").write_text(json.dumps({"schedules": [{
        "schedule_id": "user-routine",
        "daily_time_utc": "08:00",
        "prompt": "user-authored prompt stays intact",
        "chat_id": 0,
        "created_at": "2026-01-01T00:00:00Z",
    }]}), encoding="utf-8")

    upgraded = ScheduleStore(tmp_path, include_system=True)
    care = upgraded.get("system-memory-curation")
    user_routine = upgraded.get("user-routine")
    guide = Path(str(resources.files("ciao.stock").joinpath(
        "skills/ciao-capabilities/references/memory-operations/guide.md"
    ))).resolve()
    procedures = guide.parent

    assert care is not None
    assert str(guide) in care.prompt
    assert str(procedures) in care.prompt
    assert re.search(r"(?<![\w./-])ciao-memory(?![\w./-])", care.prompt) is None
    assert "curation-pass-1-unsure.md" in care.prompt
    for retired in (
        "drain-legacy-queues.md", "curation-pass-4-learnings.md",
        "curation-pass-8-second-look.md", "curation-pass-9-closed-tasks.md", "chk memory learn",
    ):
        assert retired not in care.prompt
    assert care.enabled is False
    assert care.last_triggered_on == "2026-11-20"
    assert care.workspace == "work"
    assert user_routine is not None
    assert user_routine.prompt == "user-authored prompt stays intact"
    assert json.loads((tmp_path / "system_schedules_state.json").read_text(encoding="utf-8")) == old_state


async def test_catch_up_fires_past_due_schedule(store: ScheduleStore):
    # Monday 15:00 Zurich = 13:00 UTC (CET) / 14:00 UTC (CEST, summer).
    # Use a plain winter date so offset is well-defined: Monday 2026-01-19.
    entry = store.create(
        daily_time_utc="08:00",
        prompt="morning",
        model="sonnet",
        chat_id=0,
        frequency="weekly",
        days_of_week=["mon", "tue", "wed", "thu", "fri"],
    )
    _set_created_at(store, entry)
    mgr, dispatched = await _make_manager(store)
    # "Now" = Monday 2026-01-19 15:00 Zurich (= 14:00 UTC in winter)
    now_utc = datetime(2026, 1, 19, 14, 0, tzinfo=UTC)
    fired = await mgr.catch_up(now=now_utc)
    # Dispatch is fire-and-forget via create_task; let the task run.
    await asyncio.sleep(0.05)
    assert fired == [entry.schedule_id]
    assert dispatched == [entry.schedule_id]
    # Marked as triggered today
    reloaded = store.get(entry.schedule_id)
    assert reloaded.last_triggered_on == "2026-01-19"


async def test_catch_up_skips_new_schedule_before_first_run(store: ScheduleStore):
    entry = store.create(
        daily_time_utc="18:00",
        prompt="evening",
        model="sonnet",
        chat_id=0,
        frequency="daily",
    )
    _set_created_at(store, entry, "2026-01-19T05:00:00Z")
    mgr, dispatched = await _make_manager(store)
    # 15:00 Zurich (before 18:00) — should NOT fire
    now_utc = datetime(2026, 1, 19, 14, 0, tzinfo=UTC)
    fired = await mgr.catch_up(now=now_utc)
    assert fired == []
    assert dispatched == []
    assert store.get(entry.schedule_id).last_triggered_on == ""


async def test_catch_up_skips_already_triggered_today(store: ScheduleStore):
    entry = store.create(
        daily_time_utc="08:00",
        prompt="morning",
        model="sonnet",
        chat_id=0,
        frequency="daily",
    )
    _set_created_at(store, entry)
    entry.last_triggered_on = "2026-01-19"
    store.replace(entry)
    mgr, dispatched = await _make_manager(store)
    now_utc = datetime(2026, 1, 19, 14, 0, tzinfo=UTC)
    fired = await mgr.catch_up(now=now_utc)
    assert fired == []
    assert dispatched == []


async def test_catch_up_fires_latest_weekly_slot_from_previous_day(
    store: ScheduleStore,
):
    # Schedule only fires on Sundays; the server returns Monday.
    entry = store.create(
        daily_time_utc="08:00",
        prompt="sunday-only",
        model="sonnet",
        chat_id=0,
        frequency="weekly",
        days_of_week=["sun"],
    )
    _set_created_at(store, entry)
    mgr, dispatched = await _make_manager(store)
    # Monday 2026-01-19 15:00 Zurich — catch up Sunday's missed slot.
    now_utc = datetime(2026, 1, 19, 14, 0, tzinfo=UTC)
    fired = await mgr.catch_up(now=now_utc)
    await asyncio.sleep(0.05)
    assert fired == [entry.schedule_id]
    assert dispatched == [entry.schedule_id]
    assert store.get(entry.schedule_id).last_triggered_on == "2026-01-18"


async def test_catch_up_monthly_matches_day(store: ScheduleStore):
    entry = store.create(
        daily_time_utc="10:00",
        prompt="monthly",
        model="sonnet",
        chat_id=0,
        frequency="monthly",
        day_of_month=19,
    )
    _set_created_at(store, entry)
    mgr, dispatched = await _make_manager(store)
    # 2026-01-19 at 15:00 Zurich: day matches, time past
    now_utc = datetime(2026, 1, 19, 14, 0, tzinfo=UTC)
    fired = await mgr.catch_up(now=now_utc)
    await asyncio.sleep(0.05)
    assert fired == [entry.schedule_id]
    assert dispatched == [entry.schedule_id]


async def test_catch_up_monthly_skips_other_days(store: ScheduleStore):
    entry = store.create(
        daily_time_utc="10:00",
        prompt="monthly",
        model="sonnet",
        chat_id=0,
        frequency="monthly",
        day_of_month=25,
    )
    _set_created_at(store, entry)
    mgr, dispatched = await _make_manager(store)
    # 2026-01-19: day does NOT match (only day 25)
    now_utc = datetime(2026, 1, 19, 14, 0, tzinfo=UTC)
    fired = await mgr.catch_up(now=now_utc)
    assert fired == []


async def test_catch_up_runs_only_latest_missed_occurrence_once(
    store: ScheduleStore,
):
    entry = store.create(
        daily_time_utc="08:00",
        prompt="daily summary",
        model="sonnet",
        chat_id=0,
        frequency="daily",
    )
    _set_created_at(store, entry)
    mgr, dispatched = await _make_manager(store)
    now_utc = datetime(2026, 1, 19, 14, 0, tzinfo=UTC)

    first = await mgr.catch_up(now=now_utc)
    second = await mgr.catch_up(now=now_utc)
    await asyncio.sleep(0.05)

    assert first == [entry.schedule_id]
    assert second == []
    assert dispatched == [entry.schedule_id]


async def test_previous_day_catch_up_does_not_suppress_todays_tick(
    store: ScheduleStore,
):
    entry = store.create(
        daily_time_utc="08:00",
        prompt="daily summary",
        model="sonnet",
        chat_id=0,
        frequency="daily",
    )
    _set_created_at(store, entry)
    mgr, dispatched = await _make_manager(store)

    # Server returns Monday at 07:00 local, before today's slot. Catch up the
    # latest missed occurrence (Sunday), then allow Monday's 08:00 tick.
    caught_up = await mgr.catch_up(
        now=datetime(2026, 1, 19, 6, 0, tzinfo=UTC)
    )
    assert store.get(entry.schedule_id).last_triggered_on == "2026-01-18"
    await mgr.tick(now=datetime(2026, 1, 19, 7, 0, tzinfo=UTC))
    await asyncio.sleep(0.05)

    assert caught_up == [entry.schedule_id]
    assert dispatched == [entry.schedule_id, entry.schedule_id]
    assert store.get(entry.schedule_id).last_triggered_on == "2026-01-19"


# ── Manual schedules ────────────────────────────────────────────────────
# Manual schedules never auto-fire. They exist only so the "Run now" button
# has a saved prompt to dispatch on click.


async def test_manual_schedule_skipped_by_tick(store: ScheduleStore):
    entry = store.create(
        daily_time_utc="",  # manual entries don't need a time
        prompt="monthly usage report",
        model="sonnet",
        chat_id=0,
        frequency="manual",
    )
    mgr, dispatched = await _make_manager(store)
    # Even at an hour that *would* match a 00:00 daily schedule, manual must not fire.
    now_utc = datetime(2026, 1, 19, 0, 0, tzinfo=UTC)
    await mgr.tick(now=now_utc)
    await asyncio.sleep(0.05)
    assert dispatched == []
    assert store.get(entry.schedule_id).last_triggered_on == ""


async def test_manual_schedule_skipped_by_catch_up(store: ScheduleStore):
    store.create(
        daily_time_utc="",
        prompt="manual-only",
        model="sonnet",
        chat_id=0,
        frequency="manual",
    )
    mgr, dispatched = await _make_manager(store)
    now_utc = datetime(2026, 1, 19, 14, 0, tzinfo=UTC)
    fired = await mgr.catch_up(now=now_utc)
    assert fired == []
    assert dispatched == []


async def test_manual_schedule_runs_via_dispatch_now(store: ScheduleStore):
    entry = store.create(
        daily_time_utc="",
        prompt="manual-only",
        model="sonnet",
        chat_id=0,
        frequency="manual",
    )
    mgr, dispatched = await _make_manager(store)
    result = await mgr.dispatch_now(entry.schedule_id)
    await asyncio.sleep(0.05)
    assert result["schedule_id"] == entry.schedule_id
    assert dispatched == [entry.schedule_id]


async def test_schedule_last_run_chat_id_is_recorded(store: ScheduleStore) -> None:
    entry = store.create(
        daily_time_utc="",
        prompt="record chat id",
        model="sonnet",
        chat_id=0,
        frequency="manual",
    )
    def prepare_chat(entry, prompt, model, mode, provider):
        return "chat-last-run-123"

    mgr = ScheduleManager(
        store=store,
        dispatch_to_web=lambda *a, **kw: asyncio.sleep(0.01),
        prepare_chat=prepare_chat,
    )
    result = await mgr.dispatch_now(entry.schedule_id)
    assert result["chat_id"] == "chat-last-run-123"
    
    reloaded = store.get(entry.schedule_id)
    assert reloaded is not None
    assert reloaded.last_run_chat_id == "chat-last-run-123"


async def test_dispatch_now_interactive_run_returns_immediately(store: ScheduleStore) -> None:
    entry = store.create(
        daily_time_utc="",
        prompt="manual interactive",
        model="sonnet",
        chat_id=0,
        frequency="manual",
        archive_policy="manual",
    )
    started = asyncio.Event()
    release = asyncio.Event()

    async def dispatch(entry, model, mode, provider, *, target_chat_id=None):
        started.set()
        await release.wait()
        return {"archived_to": "should-not-block"}

    mgr = ScheduleManager(store=store, dispatch_to_web=dispatch)
    result = await mgr.dispatch_now(entry.schedule_id)
    await asyncio.wait_for(started.wait(), timeout=1)
    assert result["schedule_id"] == entry.schedule_id
    assert result["archive_policy"] == "manual"
    assert "archived_to" not in result
    release.set()
    await asyncio.sleep(0.05)


async def test_dispatch_now_returns_chat_id_immediately_for_auto_archive(
    store: ScheduleStore,
) -> None:
    entry = store.create(
        daily_time_utc="",
        prompt="manual background",
        model="sonnet",
        chat_id=0,
        frequency="manual",
        archive_policy="auto",
    )
    started = asyncio.Event()
    release = asyncio.Event()

    async def dispatch(entry, model, mode, provider, *, target_chat_id=None):
        assert target_chat_id == "chat-sched"
        started.set()
        await release.wait()
        return {
            "chat_id": target_chat_id,
            "archived_to": "memory-vault/Logs/Chats/chat-sched/run.md",
        }

    def prepare_chat(entry, prompt, model, mode, provider):
        return "chat-sched"

    mgr = ScheduleManager(
        store=store,
        dispatch_to_web=dispatch,
        prepare_chat=prepare_chat,
    )
    result = await mgr.dispatch_now(entry.schedule_id)
    await asyncio.wait_for(started.wait(), timeout=1)
    assert result["chat_id"] == "chat-sched"
    assert "archived_to" not in result
    assert result["archive_policy"] == "auto"
    release.set()
    await asyncio.sleep(0.05)


def test_compute_next_run_returns_none_for_manual(store: ScheduleStore):
    from ciao.schedules import compute_next_run
    entry = store.create(
        daily_time_utc="",
        prompt="manual-only",
        model="sonnet",
        chat_id=0,
        frequency="manual",
    )
    assert compute_next_run(entry) is None


# ── One-off schedules ──────────────────────────────────────────────────
# `once` fires exactly once at run_at_date + daily_time_utc (in the entry's
# timezone), then the entry is deleted from the store. Different from
# `manual`, which never auto-fires; different from recurring frequencies,
# which keep firing on schedule.


async def test_once_fires_on_exact_date_then_deletes(store: ScheduleStore):
    # Mon 2026-01-19 10:00 Zurich (= 09:00 UTC in winter)
    entry = store.create(
        daily_time_utc="10:00",
        prompt="one-off",
        model="sonnet",
        chat_id=0,
        frequency="once",
        run_at_date="2026-01-19",
    )
    mgr, dispatched = await _make_manager(store)
    now_utc = datetime(2026, 1, 19, 9, 0, tzinfo=UTC)
    await mgr.tick(now=now_utc)
    await asyncio.sleep(0.05)
    assert dispatched == [entry.schedule_id]
    # Entry should be gone after firing
    assert store.get(entry.schedule_id) is None


async def test_once_does_not_fire_before_date(store: ScheduleStore):
    entry = store.create(
        daily_time_utc="10:00",
        prompt="one-off",
        model="sonnet",
        chat_id=0,
        frequency="once",
        run_at_date="2026-01-20",
    )
    mgr, dispatched = await _make_manager(store)
    # Day before
    now_utc = datetime(2026, 1, 19, 9, 0, tzinfo=UTC)
    await mgr.tick(now=now_utc)
    await asyncio.sleep(0.05)
    assert dispatched == []
    assert store.get(entry.schedule_id) is not None


async def test_once_does_not_fire_at_wrong_time_same_day(store: ScheduleStore):
    entry = store.create(
        daily_time_utc="10:00",
        prompt="one-off",
        model="sonnet",
        chat_id=0,
        frequency="once",
        run_at_date="2026-01-19",
    )
    mgr, dispatched = await _make_manager(store)
    # Same day, but 09:00 Zurich (= 08:00 UTC) — too early
    now_utc = datetime(2026, 1, 19, 8, 0, tzinfo=UTC)
    await mgr.tick(now=now_utc)
    await asyncio.sleep(0.05)
    assert dispatched == []
    assert store.get(entry.schedule_id) is not None


async def test_once_catch_up_does_not_fire_past_due_from_yesterday(store: ScheduleStore):
    # Server was down across the scheduled fire and is restarting now. A `once`
    # reminder is stale by then, so catch-up must NOT fire it; the operator
    # decides via the housekeeping strip instead. The entry stays in the store
    # (still user-owned, still dismissable), and the regular tick fires it on
    # its exact target date only.
    entry = store.create(
        daily_time_utc="10:00",
        prompt="one-off",
        model="sonnet",
        chat_id=0,
        frequency="once",
        run_at_date="2026-01-18",  # yesterday
    )
    mgr, dispatched = await _make_manager(store)
    # "Now" = 2026-01-19 15:00 Zurich (= 14:00 UTC)
    now_utc = datetime(2026, 1, 19, 14, 0, tzinfo=UTC)
    fired = await mgr.catch_up(now=now_utc)
    await asyncio.sleep(0.05)
    assert fired == []
    assert dispatched == []
    assert store.get(entry.schedule_id) is not None


async def test_once_dispatch_now_deletes_entry(store: ScheduleStore):
    entry = store.create(
        daily_time_utc="10:00",
        prompt="one-off",
        model="sonnet",
        chat_id=0,
        frequency="once",
        run_at_date="2026-05-09",
    )
    mgr, dispatched = await _make_manager(store)
    result = await mgr.dispatch_now(entry.schedule_id)
    await asyncio.sleep(0.05)
    assert result["schedule_id"] == entry.schedule_id
    assert dispatched == [entry.schedule_id]
    # `Run now` on a once schedule should consume it
    assert store.get(entry.schedule_id) is None


def test_once_compute_next_run_returns_target_datetime(store: ScheduleStore):
    from ciao.schedules import compute_next_run
    entry = store.create(
        daily_time_utc="10:00",
        prompt="one-off",
        model="sonnet",
        chat_id=0,
        frequency="once",
        run_at_date="2026-01-19",
    )
    # Compute relative to a "now" before the target
    now_utc = datetime(2026, 1, 18, 0, 0, tzinfo=UTC)
    next_run = compute_next_run(entry, now=now_utc)
    assert next_run is not None
    assert next_run.date().isoformat() == "2026-01-19"
    assert next_run.strftime("%H:%M") == "10:00"


def test_once_compute_next_run_returns_none_if_past(store: ScheduleStore):
    from ciao.schedules import compute_next_run
    entry = store.create(
        daily_time_utc="10:00",
        prompt="one-off",
        model="sonnet",
        chat_id=0,
        frequency="once",
        run_at_date="2026-01-10",
    )
    now_utc = datetime(2026, 1, 19, 0, 0, tzinfo=UTC)
    assert compute_next_run(entry, now=now_utc) is None


# ── Missed-run detection (compute_last_expected_run) ────────────────────
# A schedule is "missed" when its most recent expected fire has passed but no
# trigger was recorded for that day. compute_last_expected_run is the mirror of
# compute_next_run, walking backwards and bounded by created_at.


def _entry(**overrides):
    from ciao.schedules import ScheduleEntry
    base = dict(
        schedule_id="sched-test",
        daily_time_utc="08:00",
        prompt="p",
        chat_id=0,
        created_at="2026-01-01T00:00:00Z",
        frequency="daily",
        timezone_name="Europe/Zurich",
        last_triggered_on="",
    )
    base.update(overrides)
    return ScheduleEntry(**base)


def test_last_expected_run_daily_uses_today_after_time():
    from ciao.schedules import compute_last_expected_run
    # Now = Mon 2026-01-19 15:00 Zurich (= 14:00 UTC, winter), after 08:00.
    now = datetime(2026, 1, 19, 14, 0, tzinfo=UTC)
    last = compute_last_expected_run(_entry(), now=now)
    assert last is not None
    assert last.date().isoformat() == "2026-01-19"
    assert last.strftime("%H:%M") == "08:00"


def test_last_expected_run_daily_uses_yesterday_before_time():
    from ciao.schedules import compute_last_expected_run
    # Now = 07:00 Zurich (= 06:00 UTC winter), before today's 08:00 fire.
    now = datetime(2026, 1, 19, 6, 0, tzinfo=UTC)
    last = compute_last_expected_run(_entry(), now=now)
    assert last is not None
    assert last.date().isoformat() == "2026-01-18"


def test_last_expected_run_respects_created_floor():
    from ciao.schedules import compute_last_expected_run
    # Created today at 09:00 UTC; the only past candidate (today 08:00 Zurich
    # = 07:00 UTC winter) predates creation, so there's no expected run yet.
    now = datetime(2026, 1, 19, 14, 0, tzinfo=UTC)
    entry = _entry(created_at="2026-01-19T09:00:00Z")
    assert compute_last_expected_run(entry, now=now) is None


def test_last_expected_run_none_for_manual_and_disabled():
    from ciao.schedules import compute_last_expected_run
    now = datetime(2026, 1, 19, 14, 0, tzinfo=UTC)
    assert compute_last_expected_run(_entry(frequency="manual"), now=now) is None
    assert compute_last_expected_run(_entry(enabled=False), now=now) is None


def test_last_expected_run_weekly_skips_offdays():
    from ciao.schedules import compute_last_expected_run
    # Now = Sun 2026-01-18 14:00 UTC. Weekly on weekdays only → last expected
    # fire is Fri 2026-01-16.
    now = datetime(2026, 1, 18, 14, 0, tzinfo=UTC)
    entry = _entry(frequency="weekly", days_of_week=["mon", "tue", "wed", "thu", "fri"])
    last = compute_last_expected_run(entry, now=now)
    assert last is not None
    assert last.date().isoformat() == "2026-01-16"


def test_last_expected_run_once_past_and_future():
    from ciao.schedules import compute_last_expected_run
    now = datetime(2026, 1, 19, 14, 0, tzinfo=UTC)
    past = _entry(frequency="once", run_at_date="2026-01-10", daily_time_utc="10:00")
    assert compute_last_expected_run(past, now=now) is not None
    future = _entry(frequency="once", run_at_date="2026-01-25", daily_time_utc="10:00")
    assert compute_last_expected_run(future, now=now) is None


def test_enrich_schedule_flags_missed():
    from ciao.web.routes_api import _enrich_schedule
    # Daily schedule created months ago, never triggered → today's fire is
    # overdue and unrecorded, so it must be flagged missed.
    #
    # `now` is pinned because "missed" requires the expected fire to be more
    # than 5 minutes ago. Reading the wall clock made this fail on any run that
    # landed in the 5 minutes right after the 08:00 Europe/Zurich slot — CI hit
    # exactly that window at 06:05 UTC (08:05 local) and went red.
    enriched = _enrich_schedule(
        _entry(), now=datetime(2026, 6, 15, 12, 0, tzinfo=UTC)
    )
    assert enriched["missed"] is True
    assert enriched["last_expected_run"] is not None


def test_enrich_schedule_not_missed_within_the_grace_window():
    """Just-fired schedules are not "missed": the 5-minute grace still applies."""
    from ciao.web.routes_api import _enrich_schedule
    # 08:00 Europe/Zurich on this date is 06:00 UTC; two minutes later is still
    # inside the grace window.
    enriched = _enrich_schedule(
        _entry(), now=datetime(2026, 6, 15, 6, 2, tzinfo=UTC)
    )
    assert enriched["missed"] is False


def test_enrich_schedule_manual_not_missed():
    from ciao.web.routes_api import _enrich_schedule
    enriched = _enrich_schedule(_entry(frequency="manual", daily_time_utc=""))
    assert enriched["missed"] is False
    assert enriched["last_expected_run"] is None


async def test_dispatch_now_stamps_last_dispatched_at(
    store: ScheduleStore,
) -> None:
    """Manual "Run now" must stamp ``last_dispatched_at`` so schedule health
    checks know the schedule ran today, but it must NOT stamp
    ``last_triggered_on`` -- a manual run must not suppress the next scheduled
    fire (the daily-idempotency key for ``tick()``/``catch_up()``).
    """
    entry = store.create(
        daily_time_utc="",
        prompt="manual run",
        model="sonnet",
        chat_id=0,
        frequency="manual",
    )
    mgr, dispatched = await _make_manager(store)
    assert entry.last_triggered_on == ""
    assert entry.last_dispatched_at == ""

    result = await mgr.dispatch_now(entry.schedule_id)
    await asyncio.sleep(0.05)
    assert result["schedule_id"] == entry.schedule_id

    reloaded = store.get(entry.schedule_id)
    assert reloaded is not None
    assert reloaded.last_dispatched_at != ""
    # last_triggered_on is intentionally not stamped on manual runs.
    assert reloaded.last_triggered_on == ""


async def test_enrich_schedule_manual_run_today_not_missed(
    store: ScheduleStore,
) -> None:
    """A schedule that was run manually today must not be reported as missed,
    even though its ``last_triggered_on`` is empty (manual runs do not stamp
    the daily-idempotency field).
    """
    from datetime import UTC, datetime
    from ciao.web.routes_api import _enrich_schedule

    entry = store.create(
        daily_time_utc="14:30",
        prompt="daily kr update",
        model="sonnet",
        chat_id=0,
        frequency="daily",
        timezone_name="UTC",
    )
    # Simulate a manual run that happened today.
    entry.last_dispatched_at = datetime.now(UTC).isoformat(timespec="seconds")
    enriched = _enrich_schedule(entry)
    assert enriched["missed"] is False
    assert enriched["last_dispatched_at"] is not None


def test_enrich_schedule_late_manual_run_clears_missed():
    """A nightly slot that the cron path missed, then run manually the next
    morning, must not still read as missed: the manual dispatch happened after
    the expected fire, so the work was attended to (late). This is the bug the
    fix targets -- the old date-equality check kept the badge because the
    manual run's date differed from the missed slot's date.
    """
    from ciao.web.routes_api import _enrich_schedule
    now = datetime(2026, 6, 8, 12, 0, tzinfo=UTC)  # Monday noon
    entry = _entry(
        daily_time_utc="23:59",
        frequency="daily",
        timezone_name="UTC",
        last_triggered_on="",  # cron never stamped last night's 23:59 slot
        last_dispatched_at="2026-06-08T08:00:00+00:00",  # manual "Run now" this morning
    )
    enriched = _enrich_schedule(entry, now=now)
    # last_expected is Sun 2026-06-07 23:59; the manual run at Mon 08:00 is after it.
    assert enriched["last_expected_run"][:10] == "2026-06-07"
    assert enriched["missed"] is False


def test_enrich_schedule_dispatch_before_expected_stays_missed():
    """A dispatch that predates the most recent expected fire does not clear
    the badge -- that slot is genuinely missed.
    """
    from ciao.web.routes_api import _enrich_schedule
    now = datetime(2026, 6, 8, 12, 0, tzinfo=UTC)
    entry = _entry(
        daily_time_utc="23:59",
        frequency="daily",
        timezone_name="UTC",
        last_triggered_on="",
        last_dispatched_at="2026-06-06T23:59:00+00:00",  # two days before the missed slot
    )
    enriched = _enrich_schedule(entry, now=now)
    assert enriched["missed"] is True


def test_enrich_schedule_naive_dispatch_stamp_does_not_crash():
    """``tick``/``catch_up`` write a naive local-time stamp; comparing it
    against the tz-aware expected fire must not raise TypeError.
    """
    from ciao.web.routes_api import _enrich_schedule
    now = datetime(2026, 6, 8, 12, 0, tzinfo=UTC)
    entry = _entry(
        daily_time_utc="23:59",
        frequency="daily",
        timezone_name="UTC",
        last_triggered_on="",
        last_dispatched_at="2026-06-08T08:00:00",  # naive, no offset
    )
    enriched = _enrich_schedule(entry, now=now)
    # Localized to UTC, 2026-06-08T08:00 is after Sun 23:59 → not missed.
    assert enriched["missed"] is False


def test_was_dispatched_since_handles_both_stamp_formats():
    from ciao.schedules import was_dispatched_since
    when = datetime(2026, 6, 7, 23, 59, tzinfo=UTC)
    # Aware UTC stamp (dispatch_now format).
    assert was_dispatched_since(
        _entry(timezone_name="UTC", last_dispatched_at="2026-06-08T08:00:00+00:00"), when
    ) is True
    assert was_dispatched_since(
        _entry(timezone_name="UTC", last_dispatched_at="2026-06-06T08:00:00+00:00"), when
    ) is False
    # Naive local stamp (tick/catch_up format), localized to the entry's tz.
    assert was_dispatched_since(
        _entry(timezone_name="UTC", last_dispatched_at="2026-06-08T08:00:00"), when
    ) is True
    # Empty / malformed stamps are treated as "no dispatch".
    assert was_dispatched_since(_entry(last_dispatched_at=""), when) is False
    assert was_dispatched_since(_entry(last_dispatched_at="garbage"), when) is False


def test_system_routines_ship_descriptions_and_set(tmp_path: Path) -> None:
    """Packaged system routines must carry a user-facing description.

    Without a `workspace_names` resolver a `per_workspace` definition stays a
    single entry, so this sees the packaged ids rather than fanned-out ones.
    """
    store = ScheduleStore(tmp_path, include_system=True)
    system = {e.schedule_id: e for e in store.list_entries() if e.scope == "system"}
    assert set(system) == {
        "system-memory-curation",
    }
    assert "system-weekly-review" not in system
    for entry in system.values():
        assert entry.description, f"{entry.schedule_id} missing a description"


def test_the_retired_skill_reflection_routine_is_not_installed(tmp_path: Path) -> None:
    """The weekly producer is gone, so its packaged row must be gone with it.

    A packaged schedule that stays in ``schedules.json`` after the module
    behind it is deleted dispatches a prompt that runs nothing, once a week,
    forever — the worst kind of silent failure, because the run looks green.
    """
    store = ScheduleStore(tmp_path, include_system=True)

    assert store.get("system-skill-evolution") is None
    assert not any(
        e.schedule_id.startswith("system-skill-evolution")
        for e in store.list_entries()
    )


def test_user_schedule_description_round_trips(tmp_path: Path) -> None:
    store = ScheduleStore(tmp_path)
    entry = store.create(
        daily_time_utc="09:00",
        prompt="do a thing",
        model="",
        chat_id=0,
        frequency="daily",
    )
    entry.description = "Human-friendly summary"
    store.replace(entry)
    reloaded = ScheduleStore(tmp_path).get(entry.schedule_id)
    assert reloaded is not None
    assert reloaded.description == "Human-friendly summary"


def test_create_accepts_title_and_description(tmp_path: Path) -> None:
    store = ScheduleStore(tmp_path)
    entry = store.create(
        daily_time_utc="09:00",
        prompt="do a thing",
        model="",
        chat_id=0,
        frequency="daily",
        title="My Routine",
        description="Explains what it does",
    )
    reloaded = ScheduleStore(tmp_path).get(entry.schedule_id)
    assert reloaded is not None
    assert reloaded.title == "My Routine"
    assert reloaded.description == "Explains what it does"


# -- packaged definitions survive an install swap (issue #416) ---------------


def _break_stock_read(monkeypatch: pytest.MonkeyPatch, exc: Exception) -> None:
    """Make the packaged schedules.json unreadable, as a bundle swap does."""
    import ciao.schedules as schedules_mod

    real_files = schedules_mod.resources.files

    class _Missing:
        def joinpath(self, *_parts: str) -> "_Missing":
            return self

        def read_text(self, **_kwargs: object) -> str:
            raise exc

    def fake_files(package: str):
        if package == "ciao.stock":
            return _Missing()
        return real_files(package)

    monkeypatch.setattr(schedules_mod.resources, "files", fake_files)


def test_system_definitions_survive_the_bundle_being_swapped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A live process keeps its system routines when the bundle is replaced.

    The install swap replaces the package directory underneath the running
    engine. `tick` derives system rows from the packaged file on every pass, so
    before the definitions were cached a read landing in that window returned
    nothing and every system routine disappeared for that tick — and a daily
    routine is matched on `%H:%M`, so one whose minute fell in the window was
    skipped outright rather than delayed.
    """
    store = ScheduleStore(tmp_path, include_system=True)
    assert store.get("system-memory-curation") is not None

    _break_stock_read(monkeypatch, FileNotFoundError("schedules.json"))

    # Same live store, bundle now gone: the routines are still derived.
    assert store.get("system-memory-curation") is not None
    assert any(
        entry.scope == "system" for entry in store.list_entries()
    )


def test_missing_stock_schedules_warns_without_a_traceback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A cold read of an absent packaged file is a warning, not an error.

    It is expected and self-healing during an install swap: the replacement
    bundle carries the file and the next start reads it. Logging it as an
    ERROR with a traceback made a transient, recovered condition look like a
    failed startup.
    """
    _break_stock_read(monkeypatch, FileNotFoundError("schedules.json"))
    store = ScheduleStore(tmp_path, include_system=True)

    with caplog.at_level("WARNING", logger="ciao.schedules"):
        entries = store.list_entries()

    assert entries == []
    records = [r for r in caplog.records if r.name == "ciao.schedules"]
    assert records, "expected a log record about the unavailable definitions"
    assert all(r.levelname == "WARNING" for r in records)
    assert all(r.exc_info is None for r in records)


def test_malformed_stock_schedules_still_log_an_exception(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Corrupt packaged JSON is a real defect and keeps its traceback."""
    import json as json_mod

    _break_stock_read(
        monkeypatch, json_mod.JSONDecodeError("bad", "{", 0)
    )
    store = ScheduleStore(tmp_path, include_system=True)

    with caplog.at_level("ERROR", logger="ciao.schedules"):
        entries = store.list_entries()

    assert entries == []
    errors = [r for r in caplog.records if r.levelname == "ERROR"]
    assert errors and any(r.exc_info is not None for r in errors)


def test_packaged_definitions_are_read_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Immutable package data is not re-read on every tick."""
    import ciao.schedules as schedules_mod

    real_files = schedules_mod.resources.files
    reads = {"n": 0}

    class _Counting:
        def __init__(self, inner: object) -> None:
            self._inner = inner

        def joinpath(self, *parts: str) -> "_Counting":
            return _Counting(self._inner.joinpath(*parts))

        def read_text(self, **kwargs: object) -> str:
            reads["n"] += 1
            return self._inner.read_text(**kwargs)

    def fake_files(package: str):
        if package == "ciao.stock":
            return _Counting(real_files(package))
        return real_files(package)

    monkeypatch.setattr(schedules_mod.resources, "files", fake_files)

    store = ScheduleStore(tmp_path, include_system=True)
    for _ in range(5):
        store.list_entries()

    assert reads["n"] == 1


# ── Interrupted runs (issue #486) ───────────────────────────────────────
# `last_triggered_on` and `last_dispatched_at` are both stamped at dispatch,
# before the turn's outcome is known, so a run that died mid-turn (a server
# restart, a killed provider subprocess) used to read as an attended slot: the
# Missed list excluded it and `catch_up` skipped it, and the day's work was
# silently lost. The run's recorded outcome is what tells the two apart — and
# only a *failed* outcome, so a run that completed can never be replayed.


def _interrupted_entry(**overrides):
    """A daily entry whose 08:00 slot dispatched today and then failed."""
    base = dict(
        daily_time_utc="08:00",
        frequency="daily",
        timezone_name="UTC",
        last_triggered_on="2026-06-15",
        last_dispatched_at="2026-06-15T08:00:00+00:00",
        last_status="error",
    )
    base.update(overrides)
    return _entry(**base)


# Noon UTC on the stamped day: past the 08:00 slot and well past the 5-minute
# grace window, so only the outcome decides whether the slot reads as missed.
_AFTER_THE_SLOT = datetime(2026, 6, 15, 12, 0, tzinfo=UTC)


def test_enrich_schedule_flags_an_interrupted_run_as_missed():
    from ciao.web.routes_api import _enrich_schedule

    enriched = _enrich_schedule(_interrupted_entry(), now=_AFTER_THE_SLOT)

    assert enriched["last_expected_run"][:10] == "2026-06-15"
    assert enriched["missed"] is True
    # The slot was dispatched and its run failed: the UI words it as a failed
    # run, not as a slot that never ran.
    assert enriched["missed_reason"] == "failed"


def test_enrich_schedule_says_why_a_slot_is_missed():
    from ciao.web.routes_api import _enrich_schedule

    never_ran = _enrich_schedule(_entry(), now=datetime(2026, 6, 15, 12, 0, tzinfo=UTC))
    assert never_ran["missed"] is True
    assert never_ran["missed_reason"] == "not_run"

    done = _enrich_schedule(_interrupted_entry(last_status="ok"), now=_AFTER_THE_SLOT)
    assert done["missed"] is False
    assert done["missed_reason"] is None


def test_enrich_schedule_flags_an_interrupted_weekly_run_as_missed():
    """Weekly is the costly case: the lost work waits a whole week."""
    from ciao.web.routes_api import _enrich_schedule

    # 2026-06-15 is a Monday, and the entry only fires on Mondays.
    entry = _interrupted_entry(frequency="weekly", days_of_week=["mon"])
    enriched = _enrich_schedule(entry, now=_AFTER_THE_SLOT)

    assert enriched["last_expected_run"][:10] == "2026-06-15"
    assert enriched["missed"] is True


def test_enrich_schedule_does_not_flag_a_completed_run_as_missed():
    """The double-fire guard, stated as the UI sees it: a run that finished
    cleanly must never reappear in the Missed list, where "Run all" would
    dispatch it a second time.
    """
    from ciao.web.routes_api import _enrich_schedule

    for status in ("ok", "running", "skipped", ""):
        enriched = _enrich_schedule(
            _interrupted_entry(last_status=status), now=_AFTER_THE_SLOT
        )
        assert enriched["missed"] is False, status


def test_enrich_schedule_flags_yesterdays_failed_run_before_todays_slot():
    """The failure is attached to the dispatch it came from, so it reports the
    slot that dispatch was serving — not whichever slot happens to be current.
    """
    from ciao.web.routes_api import _enrich_schedule

    entry = _interrupted_entry(
        last_triggered_on="2026-06-14",
        last_dispatched_at="2026-06-14T08:00:00+00:00",
    )
    # 07:00 on the 15th: today's 08:00 has not come round yet, so the most
    # recent expected fire is yesterday's — the one that failed.
    enriched = _enrich_schedule(entry, now=datetime(2026, 6, 15, 7, 0, tzinfo=UTC))

    assert enriched["last_expected_run"][:10] == "2026-06-14"
    assert enriched["missed"] is True


def test_enrich_schedule_does_not_flag_a_run_in_flight_after_an_earlier_failure():
    """Yesterday's failure must not brand today's long-running turn as missed.
    The in-flight stamp written at dispatch is what scopes the outcome to the
    run it describes; without it, any run still streaming five minutes after
    its slot inherited the previous day's error.
    """
    from ciao.web.routes_api import _enrich_schedule

    entry = _interrupted_entry(last_status="running")
    enriched = _enrich_schedule(entry, now=_AFTER_THE_SLOT)

    assert enriched["last_expected_run"][:10] == "2026-06-15"
    assert enriched["missed"] is False


async def test_interrupted_run_is_recoverable_with_run_now(store: ScheduleStore):
    """The minimum bar: the slot shows up as missed, and the "Run all" path
    (`dispatch_now`) both dispatches it and clears the flag.
    """
    from ciao.web.routes_api import _enrich_schedule

    entry = store.create(
        daily_time_utc="08:00",
        prompt="daily summary",
        model="sonnet",
        chat_id=0,
        frequency="daily",
        timezone_name="UTC",
    )
    _set_created_at(store, entry)
    entry.last_triggered_on = "2026-06-15"
    entry.last_dispatched_at = "2026-06-15T08:00:00+00:00"
    entry.last_status = "error"
    store.replace(entry)
    mgr, dispatched = await _make_manager(store)

    assert _enrich_schedule(store.get(entry.schedule_id), now=_AFTER_THE_SLOT)["missed"]

    await mgr.dispatch_now(entry.schedule_id)
    await asyncio.sleep(0.05)

    assert dispatched == [entry.schedule_id]
    reloaded = store.get(entry.schedule_id)
    # The re-run is in flight, so the slot stops offering itself for another
    # "Run all" while it streams.
    assert reloaded.last_status == "running"
    assert _enrich_schedule(reloaded, now=_AFTER_THE_SLOT)["missed"] is False


async def test_catch_up_recovers_an_interrupted_run(store: ScheduleStore):
    entry = store.create(
        daily_time_utc="08:00",
        prompt="daily summary",
        model="sonnet",
        chat_id=0,
        frequency="daily",
        timezone_name="UTC",
    )
    _set_created_at(store, entry)
    entry.last_triggered_on = "2026-06-15"
    entry.last_dispatched_at = "2026-06-15T08:00:00+00:00"
    entry.last_status = "error"
    store.replace(entry)
    mgr, dispatched = await _make_manager(store)

    fired = await mgr.catch_up(now=_AFTER_THE_SLOT)
    await asyncio.sleep(0.05)

    assert fired == [entry.schedule_id]
    assert dispatched == [entry.schedule_id]
    reloaded = store.get(entry.schedule_id)
    assert reloaded.last_status == "running"
    assert reloaded.last_recovered_on == "2026-06-15"


async def test_catch_up_recovers_an_interrupted_weekly_run(store: ScheduleStore):
    entry = store.create(
        daily_time_utc="08:00",
        prompt="weekly review",
        model="sonnet",
        chat_id=0,
        frequency="weekly",
        days_of_week=["mon"],
        timezone_name="UTC",
    )
    _set_created_at(store, entry)
    entry.last_triggered_on = "2026-06-15"  # Monday
    entry.last_dispatched_at = "2026-06-15T08:00:00+00:00"
    entry.last_status = "error"
    store.replace(entry)
    mgr, dispatched = await _make_manager(store)

    fired = await mgr.catch_up(now=_AFTER_THE_SLOT)
    await asyncio.sleep(0.05)

    assert fired == [entry.schedule_id]
    assert dispatched == [entry.schedule_id]


def test_enrich_schedule_does_not_flag_a_retrying_run_as_missed():
    from ciao.web.routes_api import _enrich_schedule

    enriched = _enrich_schedule(
        _interrupted_entry(last_status="retrying"), now=_AFTER_THE_SLOT
    )

    assert enriched["missed"] is False


def test_settle_retrying_runs_only_touches_this_chats_retrying_rows(
    store: ScheduleStore,
):
    from ciao.schedules import settle_retrying_runs

    rows = []
    for status, chat in (("retrying", "chat-a"), ("retrying", "chat-b"), ("skipped", "chat-a")):
        e = store.create(
            daily_time_utc="08:00", prompt=f"p {status} {chat}", model="sonnet",
            chat_id=0, frequency="daily", timezone_name="UTC",
        )
        e.last_status = status
        e.last_run_chat_id = chat
        e.last_dispatch_id = "2026-06-15#abc"
        store.replace(e)
        rows.append(e.schedule_id)

    assert settle_retrying_runs(store, "chat-a", "ok") is True

    got = [store.get(i) for i in rows]
    assert [g.last_status for g in got] == ["ok", "retrying", "skipped"]
    assert got[0].last_completed_on == "2026-06-15"


def test_retry_settlement_cannot_overwrite_a_new_dispatch(store: ScheduleStore, monkeypatch):
    from ciao.schedules import settle_retrying_runs

    entry = store.create(daily_time_utc="08:00", prompt="brief", model="sonnet", chat_id=0)
    entry.last_status = "retrying"
    entry.last_run_chat_id = "old"
    entry.last_dispatch_id = "2026-06-15#first"
    store.replace(entry)
    replace = store.replace

    def race(row, **kwargs):
        entry.last_status = "running"
        entry.last_run_chat_id = "new"
        entry.last_dispatch_id = "2026-06-16#next"
        replace(entry)
        replace(row, **kwargs)

    monkeypatch.setattr(store, "replace", race)
    assert not settle_retrying_runs(store, "old", "ok")
    assert store.get(entry.schedule_id).last_status == "running"


@pytest.mark.parametrize(("before", "after"), [("retrying", "ok"), ("skipped", "error")])
def test_archiving_cannot_reverse_a_recovery_or_hide_a_new_failure(store, monkeypatch, before, after):
    from ciao.schedules import settle_runs_for_archived_chat

    entry = store.create(daily_time_utc="08:00", prompt="brief", model="sonnet", chat_id=0)
    entry.last_run_chat_id = "original"
    entry.last_status = before
    store.replace(entry)
    snapshot = store.list_entries()
    # The retry finished or a new run failed between the archive scan and its write.
    entry.last_status = after
    if after == "error":
        entry.last_run_chat_id = "new"
        entry.last_dispatch_id = "2026-06-16#next"
    store.replace(entry)
    list_entries = store.list_entries

    def stale_scan():
        monkeypatch.setattr(store, "list_entries", list_entries)
        return snapshot

    monkeypatch.setattr(store, "list_entries", stale_scan)
    assert not settle_runs_for_archived_chat(store, "original")
    assert store.get(entry.schedule_id).last_status == after


def test_archiving_the_run_chat_fails_a_retrying_run(store: ScheduleStore):
    from ciao.schedules import settle_runs_for_archived_chat

    ids = []
    for status in ("retrying", "skipped"):
        e = store.create(
            daily_time_utc="08:00", prompt=f"p {status}", model="sonnet",
            chat_id=0, frequency="daily", timezone_name="UTC",
        )
        e.last_status = status
        e.last_run_chat_id = "chat-x"
        store.replace(e)
        ids.append(e.schedule_id)

    assert settle_runs_for_archived_chat(store, "chat-x") is True

    assert [store.get(i).last_status for i in ids] == ["error", "ok"]


async def test_catch_up_never_refires_a_completed_run(store: ScheduleStore):
    """The double-fire guard. A run that reached a clean terminal state — or
    one that is only waiting on the user or the provider — is served, and no
    restart may dispatch it again. ("running" is deliberately absent: after a
    restart that stamp can only belong to a turn that never finished, which
    `test_restart_turns_an_unfinished_run_into_a_recoverable_miss` covers.)
    """
    for status in ("ok", "skipped", "retrying", ""):
        store_dir = store  # one store per status keeps the ids distinct
        entry = store_dir.create(
            daily_time_utc="08:00",
            prompt=f"daily summary {status}",
            model="sonnet",
            chat_id=0,
            frequency="daily",
            timezone_name="UTC",
        )
        _set_created_at(store_dir, entry)
        entry.last_triggered_on = "2026-06-15"
        entry.last_dispatched_at = "2026-06-15T08:00:00+00:00"
        entry.last_status = status
        store_dir.replace(entry)
        mgr, dispatched = await _make_manager(store_dir)

        fired = await mgr.catch_up(now=_AFTER_THE_SLOT)
        await asyncio.sleep(0.05)

        assert fired == [], status
        assert dispatched == [], status
        store_dir.delete(entry.schedule_id)


async def test_interrupted_one_shot_replay_needs_manual_recovery(store: ScheduleStore):
    entry = store.create(daily_time_utc="08:00", prompt="brief", model="sonnet", chat_id=0,
                         frequency="daily", timezone_name="UTC", web_project_id="project")
    _set_created_at(store, entry)
    entry.last_triggered_on = "2026-06-15"
    entry.last_dispatched_at = "2026-06-15T08:00:00+00:00"
    entry.last_dispatch_id = "2026-06-15#first"
    entry.last_status = "retrying"
    entry.last_run_chat_id = "original"
    store.replace(entry)
    mgr, dispatched = await _make_manager(store)
    mgr._recoverable_chat = lambda row: True
    assert mgr.reconcile_interrupted_runs() == []
    assert store.get(entry.schedule_id).last_status == "retrying"
    mgr._recoverable_chat = lambda row: False
    assert await mgr.catch_up(now=_AFTER_THE_SLOT) == []
    assert store.get(entry.schedule_id).last_status == "error"
    assert await mgr.catch_up(now=_AFTER_THE_SLOT) == []
    assert not dispatched
    assert await mgr.catch_up(now=_AFTER_THE_SLOT + timedelta(days=1)) == [entry.schedule_id]


async def test_catch_up_keeps_a_recoverable_failure_in_its_result_chat(store: ScheduleStore):
    entry = store.create(daily_time_utc="08:00", prompt="brief", model="sonnet", chat_id=0,
                         frequency="daily", timezone_name="UTC", web_project_id="project")
    _set_created_at(store, entry)
    entry.last_triggered_on = "2026-06-15"
    entry.last_dispatched_at = "2026-06-15T08:00:00+00:00"
    entry.last_status = "error"
    entry.last_run_chat_id = "original"
    store.replace(entry)
    mgr, dispatched = await _make_manager(store)
    mgr._recoverable_chat = lambda row: row.last_run_chat_id == "original"
    assert await mgr.catch_up(now=_AFTER_THE_SLOT) == []
    assert not dispatched
    assert store.get(entry.schedule_id).last_status == "error"
    assert await mgr.catch_up(now=_AFTER_THE_SLOT + timedelta(days=1)) == [entry.schedule_id]


async def test_catch_up_recovers_an_interrupted_run_only_once(
    store: ScheduleStore,
):
    """A recovery that fails again must not make every subsequent restart
    dispatch the same slot: the entry stays flagged missed for the operator
    instead. Each `catch_up` here is a separate manager, i.e. a fresh process.
    """
    entry = store.create(
        daily_time_utc="08:00",
        prompt="daily summary",
        model="sonnet",
        chat_id=0,
        frequency="daily",
        timezone_name="UTC",
    )
    _set_created_at(store, entry)
    entry.last_triggered_on = "2026-06-15"
    entry.last_dispatched_at = "2026-06-15T08:00:00+00:00"
    entry.last_status = "error"
    store.replace(entry)

    first_mgr, first_dispatched = await _make_manager(store)
    assert await first_mgr.catch_up(now=_AFTER_THE_SLOT) == [entry.schedule_id]
    await asyncio.sleep(0.05)
    # The recovery run failed too.
    failed = store.get(entry.schedule_id)
    failed.last_status = "error"
    store.replace(failed)

    second_mgr, second_dispatched = await _make_manager(store)
    assert await second_mgr.catch_up(now=_AFTER_THE_SLOT) == []
    await asyncio.sleep(0.05)

    assert first_dispatched == [entry.schedule_id]
    assert second_dispatched == []
    from ciao.web.routes_api import _enrich_schedule

    assert _enrich_schedule(store.get(entry.schedule_id), now=_AFTER_THE_SLOT)["missed"]


async def test_tick_marks_a_wall_clock_run_in_flight(store: ScheduleStore):
    """The cron path stamps the run as in flight, so a turn that never reports
    back is still recognisable after a restart.
    """
    entry = store.create(
        daily_time_utc="08:00",
        prompt="daily summary",
        model="sonnet",
        chat_id=0,
        frequency="daily",
        timezone_name="UTC",
    )
    _set_created_at(store, entry)
    mgr, dispatched = await _make_manager(store)

    await mgr.tick(now=datetime(2026, 6, 15, 8, 0, tzinfo=UTC))
    await asyncio.sleep(0.05)

    assert dispatched == [entry.schedule_id]
    reloaded = store.get(entry.schedule_id)
    assert reloaded.last_triggered_on == "2026-06-15"
    assert reloaded.last_status == "running"


async def test_restart_turns_an_unfinished_run_into_a_recoverable_miss(
    store: ScheduleStore,
):
    """A hard stop leaves the row stamped "running" with nobody left to report
    the outcome. The next process records that as a failure, which puts the
    slot back in the Missed list and lets the catch-up pass recover it.
    """
    from ciao.web.routes_api import _enrich_schedule

    entry = store.create(
        daily_time_utc="08:00",
        prompt="daily summary",
        model="sonnet",
        chat_id=0,
        frequency="daily",
        timezone_name="UTC",
    )
    _set_created_at(store, entry)
    dying_mgr, dying_dispatched = await _make_manager(store)
    await dying_mgr.tick(now=datetime(2026, 6, 15, 8, 0, tzinfo=UTC))
    await asyncio.sleep(0.05)
    assert dying_dispatched == [entry.schedule_id]
    assert store.get(entry.schedule_id).last_status == "running"
    # ...and the process stops here, so nothing ever writes the outcome back.

    restarted_mgr, restarted_dispatched = await _make_manager(store)
    assert restarted_mgr.reconcile_interrupted_runs() == [entry.schedule_id]
    assert store.get(entry.schedule_id).last_status == "error"
    assert _enrich_schedule(store.get(entry.schedule_id), now=_AFTER_THE_SLOT)["missed"]

    fired = await restarted_mgr.catch_up(now=_AFTER_THE_SLOT)
    await asyncio.sleep(0.05)
    assert fired == [entry.schedule_id]
    assert restarted_dispatched == [entry.schedule_id]


async def test_reconcile_leaves_this_process_runs_alone(store: ScheduleStore):
    """The guard against the startup race: the boot tick and the catch-up pass
    run concurrently, and a run this process just started must never be
    recorded as interrupted (which would dispatch it a second time).
    """
    entry = store.create(
        daily_time_utc="08:00",
        prompt="daily summary",
        model="sonnet",
        chat_id=0,
        frequency="daily",
        timezone_name="UTC",
    )
    _set_created_at(store, entry)
    mgr, dispatched = await _make_manager(store)

    await mgr.tick(now=datetime(2026, 6, 15, 8, 0, tzinfo=UTC))
    await asyncio.sleep(0.05)

    assert mgr.reconcile_interrupted_runs() == []
    assert store.get(entry.schedule_id).last_status == "running"
    fired = await mgr.catch_up(now=_AFTER_THE_SLOT)
    await asyncio.sleep(0.05)
    assert fired == []
    assert dispatched == [entry.schedule_id]


async def test_catch_up_recovers_a_stale_running_stamp(
    store: ScheduleStore,
):
    """An interrupted run is reconciled and recovered at catch-up."""
    entry = store.create(
        daily_time_utc="08:00",
        prompt="daily summary",
        model="sonnet",
        chat_id=0,
        frequency="daily",
        timezone_name="UTC",
    )
    _set_created_at(store, entry)
    entry.last_triggered_on = "2026-06-15"
    entry.last_dispatched_at = "2026-06-15T08:00:00+00:00"
    entry.last_status = "running"
    store.replace(entry)
    mgr, dispatched = await _make_manager(store)

    fired = await mgr.catch_up(now=_AFTER_THE_SLOT)
    await asyncio.sleep(0.05)

    assert fired == [entry.schedule_id]
    assert dispatched == [entry.schedule_id]
    reloaded = store.get(entry.schedule_id)
    assert reloaded.last_status == "running"
    assert reloaded.last_recovered_on == "2026-06-15"


# non-interval dispatches that overlap (a manual "Run now" started shortly
# before the cron slot) used to pair the newer timestamp with whichever run
# happened to finish last. Every test below is an ordering of that overlap.


async def _make_identified_manager(store: ScheduleStore):
    """A manager whose dispatcher records the identity each run carries.

    This is exactly how the real pipeline learns it: `dispatch_schedule` reads
    `entry.last_dispatch_id` off the entry object it is handed, so recording it
    from inside the dispatch also asserts the id is stamped *before* the run
    starts rather than after it.
    """
    dispatched: list[tuple[str, str]] = []

    async def dispatch(entry, model, mode, provider, *, target_chat_id=None):
        dispatched.append((entry.schedule_id, entry.last_dispatch_id))

    mgr = ScheduleManager(
        store=store,
        dispatch_to_web=dispatch,
    )
    return mgr, dispatched


def _finish_run(
    store: ScheduleStore, schedule_id: str, dispatch_id: str, status: str
) -> None:
    """Replay what the dispatch pipeline does when a run ends.

    `ProjectChatManager.dispatch_schedule` re-reads the stored row and hands it
    to `stamp_run_outcome` with the dispatch id its entry snapshot carried;
    this is that call with the model round trip left out. The real seam is
    covered end to end in `tests/test_schedule_dead_target.py`.
    """
    from ciao.schedules import stamp_run_outcome

    latest = store.get(schedule_id)
    assert latest is not None
    if stamp_run_outcome(latest, dispatch_id, status):
        store.replace(latest)


def _daily_entry(store: ScheduleStore, prompt: str = "daily summary"):
    entry = store.create(
        daily_time_utc="08:00",
        prompt=prompt,
        model="sonnet",
        chat_id=0,
        frequency="daily",
        timezone_name="UTC",
    )
    return _set_created_at(store, entry)


# The overlap: a manual run started two minutes before the 08:00 slot, and the
# cron dispatch for that slot.
_JUST_BEFORE_THE_SLOT = datetime(2026, 6, 15, 7, 58, tzinfo=UTC)
_AT_THE_SLOT = datetime(2026, 6, 15, 8, 0, tzinfo=UTC)


async def test_each_overlapping_dispatch_gets_its_own_identity(
    store: ScheduleStore,
):
    """The precondition for everything else: two dispatches are two records."""
    from ciao.schedules import dispatch_slot

    entry = _daily_entry(store)
    mgr, dispatched = await _make_identified_manager(store)

    await mgr.dispatch_now(entry.schedule_id, now=_JUST_BEFORE_THE_SLOT)
    await mgr.tick(now=_AT_THE_SLOT)
    await asyncio.sleep(0.05)

    (_, manual_id), (_, cron_id) = dispatched
    assert manual_id != cron_id
    # Each is credited to the occurrence it was dispatched for. 07:58 is before
    # today's slot, so the manual run serves yesterday's; the tick serves the
    # slot it matched.
    assert dispatch_slot(manual_id) == "2026-06-14"
    assert dispatch_slot(cron_id) == "2026-06-15"
    # The row names the dispatch it is currently describing.
    assert store.get(entry.schedule_id).last_dispatch_id == cron_id


async def test_an_overlapping_manual_run_and_cron_slot_keep_their_own_results(
    store: ScheduleStore,
):
    """The reported defect. The manual run finishes first and cleanly; the cron
    run that superseded it then fails. Before this, the manual "ok" landed on
    the cron dispatch's record and the failed slot vanished.
    """
    entry = _daily_entry(store)
    mgr, dispatched = await _make_identified_manager(store)

    await mgr.dispatch_now(entry.schedule_id, now=_JUST_BEFORE_THE_SLOT)
    await mgr.tick(now=_AT_THE_SLOT)
    await asyncio.sleep(0.05)
    (_, manual_id), (_, cron_id) = dispatched

    # The manual run completes while the cron run is still streaming.
    _finish_run(store, entry.schedule_id, manual_id, "ok")
    mid = store.get(entry.schedule_id)
    # Its success is recorded against the occurrence it ran for...
    assert mid.last_completed_on == "2026-06-14"
    # ...and says nothing about the run that is now the entry's latest.
    assert mid.last_status == "running"

    # Then the cron run fails.
    _finish_run(store, entry.schedule_id, cron_id, "error")
    reloaded = store.get(entry.schedule_id)
    assert reloaded.last_status == "error"
    assert reloaded.last_completed_on == "2026-06-14"

    from ciao.web.routes_api import _enrich_schedule

    assert _enrich_schedule(reloaded, now=_AFTER_THE_SLOT)["missed"] is True


async def test_an_overlapping_success_does_not_hide_an_interrupted_run(
    store: ScheduleStore,
):
    """Acceptance criterion: the cron run is interrupted rather than reporting
    a failure, and the manual run that overlapped it succeeded. The slot must
    still be missed and still be recoverable.
    """
    from ciao.web.routes_api import _enrich_schedule

    entry = _daily_entry(store)
    dying_mgr, dispatched = await _make_identified_manager(store)

    await dying_mgr.dispatch_now(entry.schedule_id, now=_JUST_BEFORE_THE_SLOT)
    await dying_mgr.tick(now=_AT_THE_SLOT)
    await asyncio.sleep(0.05)
    (_, manual_id), _cron = dispatched
    # The manual run reports "ok"; the cron run never reports at all, because
    # the process stops here.
    _finish_run(store, entry.schedule_id, manual_id, "ok")

    restarted, restarted_dispatched = await _make_identified_manager(store)
    assert restarted.reconcile_interrupted_runs() == [entry.schedule_id]
    assert store.get(entry.schedule_id).last_status == "error"
    assert _enrich_schedule(store.get(entry.schedule_id), now=_AFTER_THE_SLOT)["missed"]

    fired = await restarted.catch_up(now=_AFTER_THE_SLOT)
    await asyncio.sleep(0.05)
    assert fired == [entry.schedule_id]
    assert [sid for sid, _ in restarted_dispatched] == [entry.schedule_id]


async def test_a_completed_slot_is_not_refired_when_a_later_run_fails(
    store: ScheduleStore,
):
    """The other completion order, and the double-fire guard under overlap: the
    cron run for the slot completed, so a manual re-run that fails afterwards
    must not put an already-served occurrence back in the recovery path.
    """
    from ciao.web.routes_api import _enrich_schedule

    entry = _daily_entry(store)
    mgr, dispatched = await _make_identified_manager(store)

    await mgr.tick(now=_AT_THE_SLOT)
    # "Run now" a minute later, while the cron run is still streaming.
    await mgr.dispatch_now(
        entry.schedule_id, now=datetime(2026, 6, 15, 8, 1, tzinfo=UTC)
    )
    await asyncio.sleep(0.05)
    (_, cron_id), (_, manual_id) = dispatched

    # The cron run finishes the work for the 08:00 slot...
    _finish_run(store, entry.schedule_id, cron_id, "ok")
    assert store.get(entry.schedule_id).last_completed_on == "2026-06-15"
    # ...and the manual re-run afterwards fails.
    _finish_run(store, entry.schedule_id, manual_id, "error")

    reloaded = store.get(entry.schedule_id)
    # The operator still sees that the latest run failed...
    assert reloaded.last_status == "error"
    # ...but the slot it already served is not offered for recovery again.
    assert _enrich_schedule(reloaded, now=_AFTER_THE_SLOT)["missed"] is False
    assert await mgr.catch_up(now=_AFTER_THE_SLOT) == []
    await asyncio.sleep(0.05)
    assert [sid for sid, _ in dispatched] == [entry.schedule_id] * 2


async def test_an_interrupted_manual_rerun_does_not_replay_a_completed_slot(
    store: ScheduleStore,
):
    """Same guard through the harshest path: the second run is not merely
    failed, it is interrupted, so reconciliation writes the "error" itself and
    a fresh process is the one deciding. A restart must still not re-run work
    that a previous run completed for that slot.
    """
    from ciao.web.routes_api import _enrich_schedule

    entry = _daily_entry(store)
    dying, dispatched = await _make_identified_manager(store)

    await dying.tick(now=_AT_THE_SLOT)
    await dying.dispatch_now(
        entry.schedule_id, now=datetime(2026, 6, 15, 8, 1, tzinfo=UTC)
    )
    await asyncio.sleep(0.05)
    (_, cron_id), _manual = dispatched
    _finish_run(store, entry.schedule_id, cron_id, "ok")
    # ...and the process dies with the manual re-run still streaming.

    restarted, restarted_dispatched = await _make_identified_manager(store)
    assert restarted.reconcile_interrupted_runs() == [entry.schedule_id]
    assert store.get(entry.schedule_id).last_status == "error"

    fired = await restarted.catch_up(now=_AFTER_THE_SLOT)
    await asyncio.sleep(0.05)
    assert fired == []
    assert restarted_dispatched == []
    assert (
        _enrich_schedule(store.get(entry.schedule_id), now=_AFTER_THE_SLOT)["missed"]
        is False
    )


async def test_a_failed_manual_rerun_after_a_completed_slot_is_not_recovered(
    store: ScheduleStore,
):
    """The limitation #488 documented from the other direction, sequential
    rather than overlapping: a manual re-run an hour after the scheduled run
    for the same slot succeeded used to read as an unsatisfied slot.
    """
    from ciao.web.routes_api import _enrich_schedule

    entry = _daily_entry(store)
    mgr, dispatched = await _make_identified_manager(store)

    await mgr.tick(now=_AT_THE_SLOT)
    await asyncio.sleep(0.05)
    _finish_run(store, entry.schedule_id, dispatched[0][1], "ok")

    await mgr.dispatch_now(
        entry.schedule_id, now=datetime(2026, 6, 15, 9, 0, tzinfo=UTC)
    )
    await asyncio.sleep(0.05)
    _finish_run(store, entry.schedule_id, dispatched[1][1], "error")

    reloaded = store.get(entry.schedule_id)
    assert reloaded.last_status == "error"
    assert _enrich_schedule(reloaded, now=_AFTER_THE_SLOT)["missed"] is False
    assert await mgr.catch_up(now=_AFTER_THE_SLOT) == []


async def test_a_run_crossing_midnight_belongs_to_the_slot_it_was_dispatched_for(
    store: ScheduleStore,
):
    """The midnight rule, fixed so it cannot drift: a run dispatched at 23:55
    for the 23:55 slot belongs to *that* slot however long past midnight it
    streams. Attribution is decided at dispatch, never re-derived from the
    clock at completion — the same rule `last_triggered_on` already followed.
    """
    from ciao.schedules import dispatch_slot

    entry = store.create(
        daily_time_utc="23:55",
        prompt="late night log",
        model="sonnet",
        chat_id=0,
        frequency="daily",
        timezone_name="UTC",
    )
    _set_created_at(store, entry)
    mgr, dispatched = await _make_identified_manager(store)

    await mgr.tick(now=datetime(2026, 6, 15, 23, 55, tzinfo=UTC))
    await asyncio.sleep(0.05)
    _, dispatch_id = dispatched[0]
    assert dispatch_slot(dispatch_id) == "2026-06-15"
    assert store.get(entry.schedule_id).last_triggered_on == "2026-06-15"

    # The turn finishes eight minutes later, on the following day.
    _finish_run(store, entry.schedule_id, dispatch_id, "ok")
    reloaded = store.get(entry.schedule_id)
    assert reloaded.last_completed_on == "2026-06-15"
    assert reloaded.last_triggered_on == "2026-06-15"

    # And the next day starts clean: nothing is owed at 00:03, and the 16th's
    # own 23:55 slot is untouched by the run that crossed into it.
    after_midnight = datetime(2026, 6, 16, 0, 3, tzinfo=UTC)
    assert await mgr.catch_up(now=after_midnight) == []
    await asyncio.sleep(0.05)
    assert len(dispatched) == 1


async def test_a_midnight_run_that_was_interrupted_recovers_its_own_slot(
    store: ScheduleStore,
):
    """The same rule where it costs something: the interrupted run is recovered
    for the 23:55 slot it was dispatched for, and the recovery is stamped to
    that day — not to the day the restart happens to land on.
    """
    from ciao.schedules import dispatch_slot

    entry = store.create(
        daily_time_utc="23:55",
        prompt="late night log",
        model="sonnet",
        chat_id=0,
        frequency="daily",
        timezone_name="UTC",
    )
    _set_created_at(store, entry)
    dying, _dying_dispatched = await _make_identified_manager(store)
    await dying.tick(now=datetime(2026, 6, 15, 23, 55, tzinfo=UTC))
    await asyncio.sleep(0.05)
    # ...the process stops mid-turn, and comes back after midnight.

    restarted, restarted_dispatched = await _make_identified_manager(store)
    after_midnight = datetime(2026, 6, 16, 0, 3, tzinfo=UTC)
    assert restarted.reconcile_interrupted_runs() == [entry.schedule_id]

    fired = await restarted.catch_up(now=after_midnight)
    await asyncio.sleep(0.05)
    assert fired == [entry.schedule_id]
    _, recovery_id = restarted_dispatched[0]
    assert dispatch_slot(recovery_id) == "2026-06-15"
    reloaded = store.get(entry.schedule_id)
    assert reloaded.last_triggered_on == "2026-06-15"
    assert reloaded.last_recovered_on == "2026-06-15"

    # The recovery completes on the 16th and is still credited to the 15th.
    _finish_run(store, entry.schedule_id, recovery_id, "ok")
    assert store.get(entry.schedule_id).last_completed_on == "2026-06-15"


async def test_a_superseded_interval_run_does_not_restamp_the_entry(
    store: ScheduleStore,
):
    """Interval entries have no slot, so the identity does only one job for
    them: keep a finished run from describing a newer one. Overlap protection
    makes this rare, not impossible.
    """
    entry = store.create(
        daily_time_utc="",
        prompt="poll",
        model="sonnet",
        chat_id=0,
        frequency="interval",
        interval_minutes=15,
        timezone_name="UTC",
    )
    _set_created_at(store, entry)
    entry.last_dispatch_id = "-#superseded00"
    entry.last_status = "running"
    store.replace(entry)

    _finish_run(store, entry.schedule_id, "-#stale0000000", "ok")

    reloaded = store.get(entry.schedule_id)
    assert reloaded.last_status == "running"
    assert reloaded.last_completed_on == ""


def test_system_schedule_state_persists_the_dispatch_identity(tmp_path: Path):
    """The trap the previous change hit: mutable state for a packaged system
    routine lives in its own overlay file, and a field missing from
    SYSTEM_STATE_FIELDS is written and then silently dropped on the next read.
    The reported occurrence in #486 was four system routines, so these two
    fields have to survive that round trip or the fix does not exist where it
    was needed.
    """
    from ciao.schedules import system_schedule_id

    store = ScheduleStore(
        tmp_path, include_system=True, workspace_names=lambda: ["personal"]
    )
    schedule_id = system_schedule_id("system-memory-curation", "personal")
    entry = store.get(schedule_id)
    assert entry is not None

    entry.last_dispatch_id = "2026-06-15#0123456789ab"
    entry.last_completed_on = "2026-06-15"
    store.replace(entry)

    reloaded = ScheduleStore(
        tmp_path, include_system=True, workspace_names=lambda: ["personal"]
    ).get(schedule_id)
    assert reloaded is not None
    assert reloaded.last_dispatch_id == "2026-06-15#0123456789ab"
    assert reloaded.last_completed_on == "2026-06-15"


def test_user_schedule_dispatch_identity_round_trips(tmp_path: Path) -> None:
    """The same round trip through `schedules.json`, where user routines live."""
    store = ScheduleStore(tmp_path)
    entry = store.create(
        daily_time_utc="08:00",
        prompt="daily summary",
        model="sonnet",
        chat_id=0,
        frequency="daily",
    )
    entry.last_dispatch_id = "2026-06-15#0123456789ab"
    entry.last_completed_on = "2026-06-15"
    store.replace(entry)

    reloaded = ScheduleStore(tmp_path).get(entry.schedule_id)
    assert reloaded is not None
    assert reloaded.last_dispatch_id == "2026-06-15#0123456789ab"
    assert reloaded.last_completed_on == "2026-06-15"


def test_an_outcome_without_an_identity_still_applies():
    """Backwards compatibility: a run started before this field existed (an
    upgrade with a turn in flight) carries no id, and last-writer-wins is
    exactly what the entry did for it before. Nothing regresses into silence.
    """
    from ciao.schedules import stamp_run_outcome

    entry = _entry(last_status="running", last_dispatch_id="2026-06-15#abc")
    assert stamp_run_outcome(entry, "", "ok") is True
    assert entry.last_status == "ok"
    # It cannot credit a slot, though: nobody recorded which one it served.
    assert entry.last_completed_on == ""


def test_a_completed_slot_marker_only_moves_forward():
    """A late write from an older run must not un-serve a newer occurrence."""
    from ciao.schedules import stamp_run_outcome

    entry = _entry(
        last_completed_on="2026-06-15",
        last_dispatch_id="2026-06-16#b",
        last_status="running",
    )
    # The 14th's run reports in long after the 16th's dispatch took over.
    assert stamp_run_outcome(entry, "2026-06-14#a", "ok") is False
    assert entry.last_completed_on == "2026-06-15"
    assert entry.last_status == "running"


def test_a_retired_unfinished_status_no_longer_counts_as_a_served_slot():
    """"unfinished" is gone with the subagent settle wait. A stored row that
    still says so is not a completed run, so it must not credit its slot."""
    from ciao.schedules import COMPLETED_RUN_STATUSES, stamp_run_outcome

    assert COMPLETED_RUN_STATUSES == {"ok", "skipped"}
    entry = _entry(last_dispatch_id="2026-06-16#b", last_status="running")
    assert stamp_run_outcome(entry, "2026-06-16#b", "unfinished") is True
    assert entry.last_completed_on == ""


async def test_care_recheck_is_scoped_coalesced_and_keeps_packaged_prompt(tmp_path: Path) -> None:
    store = ScheduleStore(tmp_path, include_system=True, workspace_names=lambda: ["personal", "work"])
    sid = "system-memory-curation@personal"
    original = store.get(sid).prompt
    calls = []

    async def dispatch(entry, *args, **kwargs):
        calls.append((entry.schedule_id, entry.prompt))

    mgr = ScheduleManager(store=store, dispatch_to_web=dispatch)
    mgr.request_care_recheck("personal")
    mgr.request_care_recheck("personal")
    await asyncio.gather(*mgr._run_tasks)
    await asyncio.gather(*mgr._run_tasks)
    assert len(calls) == 1 and calls[0][0] == sid
    assert "What needs you" in calls[0][1] and calls[0][1] != original
    assert store.get(sid).prompt == original
    assert not store.get(sid).last_dispatched_at
    assert not store.get(sid).last_dispatch_id
    assert not store.get("system-memory-curation@work").last_dispatched_at
    store.replace(dataclasses.replace(store.get(sid), enabled=False, last_status="ok"))
    mgr.request_care_recheck("personal")
    await asyncio.gather(*mgr._run_tasks)
    assert len(calls) == 1


async def test_care_daily_and_recheck_never_write_together(tmp_path: Path) -> None:
    store = ScheduleStore(tmp_path, include_system=True, workspace_names=lambda: ["personal"])
    sid = "system-memory-curation@personal"
    started, finish = asyncio.Event(), asyncio.Event()
    calls = []

    async def dispatch(entry, *args, **kwargs):
        calls.append(entry.prompt)
        started.set()
        await finish.wait()

    mgr = ScheduleManager(store=store, dispatch_to_web=dispatch)
    mgr.request_care_recheck("personal")
    await asyncio.wait_for(started.wait(), 2)
    await mgr.dispatch_now(sid)
    await asyncio.sleep(0)
    try:
        assert len(calls) == 1
    finally:
        finish.set()
        await asyncio.gather(*mgr._run_tasks)
    assert len(calls) == 2 and calls[-1] == store.get(sid).prompt


async def test_tick_stamps_first_seen_for_system_routines(tmp_path: Path) -> None:
    store = ScheduleStore(
        tmp_path, include_system=True, workspace_names=lambda: ["personal"]
    )

    async def dispatch(entry, model, mode, provider, *, target_chat_id=None):
        return None

    mgr = ScheduleManager(store=store, dispatch_to_web=dispatch)
    await mgr.tick(now=datetime(2026, 1, 19, 14, 0, tzinfo=UTC))

    state = json.loads(
        (tmp_path / "system_schedules_state.json").read_text(encoding="utf-8")
    )
    row = state["schedules"]["system-memory-curation@personal"]
    assert row["first_seen_at"] == "2026-01-19T14:00:00Z"


# --- day-of-week normalisation ----------------------------------------------


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (None, None),
        ("", None),
        ([], None),
        ("Saturday", ["sat"]),
        ("SAT, mon", ["mon", "sat"]),
        (["sun", "Sunday"], ["sun"]),
        (["Friday", "MONDAY"], ["mon", "fri"]),
        ("tue,tue,Tuesday", ["tue"]),
    ],
)
def test_days_normalise_to_lowercase_three_letter_names_in_week_order(value, expected) -> None:
    assert normalize_days_of_week(value) == expected


@pytest.mark.parametrize("bad", ["6", "Funday", "thur", ["mon", "Funday"], ["6"]])
def test_an_unknown_day_is_refused_naming_the_accepted_ones(bad) -> None:
    with pytest.raises(ValueError, match="mon,tue,wed,thu,fri,sat,sun"):
        normalize_days_of_week(bad)


@pytest.mark.parametrize("bad", [6, ["mon", 5], {"mon": True}])
def test_a_non_text_day_is_refused(bad) -> None:
    with pytest.raises(ValueError):
        normalize_days_of_week(bad)


# ── Admission closed: an update claim defers, never consumes ────────────────
#
# An unattended update closes admission synchronously before it restarts the
# engine. Every path that can start work has to defer on that flag *before* it
# prepares a chat, stamps a dispatch, creates a task or deletes a one-shot:
# a deferred run must be indistinguishable from one that was never due.


async def test_admission_closed_defers_every_entry_path_without_consuming(
    store: ScheduleStore,
) -> None:
    closed = {"value": True}
    dispatched: list[str] = []
    prepared: list[str] = []

    async def dispatch(entry, model, mode, provider, *, target_chat_id=None):
        dispatched.append(entry.schedule_id)

    def prepare_chat(entry, prompt, model, mode, provider):
        prepared.append(entry.schedule_id)
        return f"chat-{entry.schedule_id}"

    at_slot = datetime(2026, 6, 15, 8, 0, tzinfo=UTC)
    once = store.create(
        daily_time_utc="08:00",
        prompt="one-shot due during the claim",
        model="sonnet",
        chat_id=0,
        frequency="once",
        run_at_date="2026-06-15",
        timezone_name="UTC",
    )
    daily = store.create(
        daily_time_utc="08:00",
        prompt="daily slot due during the claim",
        model="sonnet",
        chat_id=0,
        frequency="daily",
        timezone_name="UTC",
    )
    interval = store.create(
        daily_time_utc="",
        prompt="interval due during the claim",
        model="sonnet",
        chat_id=0,
        frequency="interval",
        interval_minutes=15,
        timezone_name="UTC",
    )
    for entry in (once, daily, interval):
        _set_created_at(store, entry)

    mgr = ScheduleManager(
        store=store,
        dispatch_to_web=dispatch,
        prepare_chat=prepare_chat,
        admission_closed=lambda: closed["value"],
    )

    # The clock tick and the startup catch-up both find due work.
    await mgr.tick(now=at_slot)
    assert await mgr.catch_up(now=at_slot) == []
    # Run now, for an interval entry and for a one-shot, is refused rather than
    # queued: the caller gets a retryable answer and nothing is dispatched.
    interval_now = await mgr.dispatch_now(interval.schedule_id)
    once_now = await mgr.dispatch_now(once.schedule_id)

    assert dispatched == []
    assert prepared == []
    assert interval_now["status"] == "busy"
    assert once_now["status"] == "busy"
    assert "update" in once_now["error"]

    # Nothing consumed, nothing stamped, nothing left claiming a chat.
    assert store.get(once.schedule_id) is not None
    assert store.get(once.schedule_id).last_triggered_on == ""
    assert store.get(daily.schedule_id).last_triggered_on == ""
    assert store.get(interval.schedule_id).last_dispatched_at == ""
    assert store.get(interval.schedule_id).last_status == ""
    assert mgr._inflight == set()
    assert mgr._claimed_chats == set()

    closed["value"] = False
    await mgr.tick(now=at_slot)
    await asyncio.sleep(0.05)

    # Every deferred entry ran exactly once after admission reopened, and the
    # one-shot that was due during the claim is consumed now, not twice.
    assert dispatched.count(once.schedule_id) == 1
    assert store.get(once.schedule_id) is None
    assert dispatched.count(interval.schedule_id) == 1
    assert dispatched.count(daily.schedule_id) == 1


def test_schedule_entry_carries_no_permission_mode() -> None:
    from dataclasses import fields

    from ciao.schedules import ScheduleEntry

    assert "mode" not in {f.name for f in fields(ScheduleEntry)}


def test_a_stored_mode_key_is_ignored_on_load_and_dropped_on_the_next_write(
    tmp_path: Path,
) -> None:
    """Rows saved before schedules lost their mode still load; the key goes on the next write."""
    row = {
        "schedule_id": "sched-legacy1",
        "daily_time_utc": "09:00",
        "prompt": "Old routine.",
        "chat_id": 0,
        "created_at": "2026-01-01T00:00:00Z",
        "enabled": True,
        "mode": "auto",
    }
    path = tmp_path / "schedules.json"
    path.write_text(json.dumps({"schedules": [row]}), encoding="utf-8")
    store = ScheduleStore(tmp_path)

    current = store.get("sched-legacy1")
    assert current is not None
    # The edit path that keeps unknown stored keys, so the stale key is the test.
    store.replace(dataclasses.replace(current, prompt="New routine."), base=current)

    stored = json.loads(path.read_text(encoding="utf-8"))["schedules"][0]
    assert "mode" not in stored
    assert stored["prompt"] == "New routine."


@pytest.mark.parametrize(("stored", "loaded"), [(None, 0), (2, 2), ("3", 99), (-1, 99)])
def test_a_rows_agent_hops_load_and_an_unreadable_value_stays_deep(
    tmp_path: Path, stored: object, loaded: int,
) -> None:
    """N2: rows from before agent hops run at hop 0; a damaged value never resets to 0."""
    row = {
        "schedule_id": "sched-hops1", "daily_time_utc": "09:00", "prompt": "Routine.",
        "chat_id": 0, "created_at": "2026-01-01T00:00:00Z", "enabled": True,
    }
    if stored is not None:
        row["agent_hops"] = stored
    (tmp_path / "schedules.json").write_text(json.dumps({"schedules": [row]}), encoding="utf-8")
    current = ScheduleStore(tmp_path).get("sched-hops1")
    assert current is not None and current.agent_hops == loaded


@pytest.mark.parametrize("frequency", ["daily", "interval"])
async def test_an_agents_run_now_does_not_count_against_a_persons_routine(
    tmp_path, frequency: str
) -> None:
    """The run starts at the agent's depth; the row stays a person's, uncounted."""
    from ciao.schedules import ScheduleManager, ScheduleStore

    store = ScheduleStore(tmp_path)
    entry = store.create(
        daily_time_utc="08:00", prompt="mine", model="sonnet", chat_id=0,
        frequency=frequency, provider="claude",
        **({"interval_minutes": 30} if frequency == "interval" else {}),
    )
    seen_hops: list[int] = []

    async def dispatch(entry, model, mode, provider, *, target_chat_id=None):
        seen_hops.append(entry.agent_hops)
        return {"status": "ok"}

    mgr = ScheduleManager(
        store=store, dispatch_to_web=dispatch,
        prepare_chat=lambda entry, prompt, model, mode, provider: "chat-run",
    )
    await mgr.dispatch_now(entry.schedule_id, agent_hops=2)
    await asyncio.gather(*mgr._run_tasks)

    assert seen_hops == [2]
    stored = store.get(entry.schedule_id)
    assert stored is not None
    assert (stored.agent_hops, stored.run_count) == (0, 0)
