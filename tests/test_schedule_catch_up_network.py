"""Catch-up after a wake waits for the network and staggers its runs.

A Mac that slept for a day restarts the engine before its network is usable;
the catch-up pass then fired every missed run in the same second and each
failed before its agent started. The pass now probes the providers it is
about to run (bounded, with backoff) and leaves a gap between dispatches.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from pathlib import Path

import pytest

from ciao import schedules
from ciao.schedules import ScheduleManager, ScheduleStore

_NOW = datetime(2026, 1, 19, 14, 0, tzinfo=UTC)


def _missed(store: ScheduleStore, prompt: str, provider: str = "claude"):
    entry = store.create(
        daily_time_utc="08:00", prompt=prompt, model="sonnet", chat_id=0, frequency="daily", provider=provider,
    )
    entry.created_at = "2026-01-01T00:00:00Z"
    store.replace(entry)
    return entry


class _Clock:
    """Virtual time for asyncio.sleep and time.monotonic inside the scheduler."""

    def __init__(self) -> None:
        self.now = 0.0
        self.sleeps: list[float] = []

    async def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds

    def monotonic(self) -> float:
        return self.now


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> _Clock:
    fake = _Clock()

    async def sleep(seconds: float) -> None:
        await fake.sleep(seconds)
        await asyncio.sleep(0)  # let dispatched tasks run, as a real wait does

    monkeypatch.setattr(schedules, "_catch_up_sleep", sleep)
    monkeypatch.setattr(schedules, "_catch_up_clock", fake.monotonic)
    return fake


def _manager(store: ScheduleStore, probe, *, stagger: float = schedules.CATCH_UP_STAGGER_S):
    dispatched: list[tuple[str, float]] = []
    holder: dict[str, _Clock] = {}

    async def dispatch(entry, model, mode, provider, *, target_chat_id=None):
        dispatched.append((entry.schedule_id, holder["clock"].now if "clock" in holder else 0.0))

    mgr = ScheduleManager(
        store=store, dispatch_to_web=dispatch, provider_reachable=probe, catch_up_stagger_s=stagger,
    )
    return mgr, dispatched, holder


async def _drain() -> None:
    for _ in range(5):
        await asyncio.sleep(0)


async def test_catch_up_waits_for_the_provider_then_staggers(tmp_path: Path, clock: _Clock) -> None:
    store = ScheduleStore(tmp_path)
    first, second, third = (_missed(store, name) for name in ("a", "b", "c"))
    probes: list[float] = []

    async def probe(provider: str, model: str) -> bool | None:
        probes.append(clock.now)
        return clock.now >= 30  # the network comes up half a minute after the wake

    mgr, dispatched, holder = _manager(store, probe)
    holder["clock"] = clock
    fired = await mgr.catch_up(now=_NOW)
    await _drain()

    assert fired == [first.schedule_id, second.schedule_id, third.schedule_id]
    # Backoff 5, 10, 20 s before the probe at 35 s succeeded.
    assert probes == [0, 5, 15, 35]
    # Then one stagger gap between consecutive dispatches.
    assert clock.sleeps == [5, 10, 20, schedules.CATCH_UP_STAGGER_S, schedules.CATCH_UP_STAGGER_S]
    assert [schedule_id for schedule_id, _ in dispatched] == fired


async def test_catch_up_fires_anyway_when_the_provider_stays_down(tmp_path: Path, clock: _Clock) -> None:
    store = ScheduleStore(tmp_path)
    entry = _missed(store, "a")

    async def probe(provider: str, model: str) -> bool | None:
        return False

    mgr, dispatched, holder = _manager(store, probe)
    holder["clock"] = clock
    fired = await mgr.catch_up(now=_NOW)
    await _drain()

    # Bounded: the run is not lost; its pre-agent network failure arms the retry.
    assert fired == [entry.schedule_id]
    assert clock.now == pytest.approx(schedules.CATCH_UP_REACHABILITY_WAIT_S)
    assert max(clock.sleeps) <= schedules.CATCH_UP_PROBE_MAX_DELAY_S
    assert [schedule_id for schedule_id, _ in dispatched] == [entry.schedule_id]


async def test_catch_up_does_not_wait_for_an_unprobeable_or_failing_probe(tmp_path: Path, clock: _Clock) -> None:
    store = ScheduleStore(tmp_path)
    _missed(store, "a", provider="claude")
    _missed(store, "b", provider="opencode")

    async def probe(provider: str, model: str) -> bool | None:
        if provider == "opencode":
            return None
        raise RuntimeError("probe broke")

    mgr, dispatched, holder = _manager(store, probe, stagger=0)
    holder["clock"] = clock
    fired = await mgr.catch_up(now=_NOW)
    assert len(fired) == 2
    assert clock.sleeps == []


async def test_catch_up_skips_a_row_paused_while_it_waited(tmp_path: Path, clock: _Clock) -> None:
    store = ScheduleStore(tmp_path)
    entry = _missed(store, "a")

    async def probe(provider: str, model: str) -> bool | None:
        if clock.now == 0:
            paused = store.get(entry.schedule_id)
            paused.enabled = False
            store.replace(paused)
            return False
        return True

    mgr, dispatched, holder = _manager(store, probe)
    holder["clock"] = clock
    assert await mgr.catch_up(now=_NOW) == []
    assert dispatched == []


async def test_catch_up_without_a_probe_fires_at_once(tmp_path: Path) -> None:
    store = ScheduleStore(tmp_path)
    entries = [_missed(store, name) for name in ("a", "b")]
    dispatched: list[str] = []

    async def dispatch(entry, model, mode, provider, *, target_chat_id=None):
        dispatched.append(entry.schedule_id)

    mgr = ScheduleManager(store=store, dispatch_to_web=dispatch)
    fired = await mgr.catch_up(now=_NOW)
    await _drain()
    assert fired == [entry.schedule_id for entry in entries]
    assert dispatched == fired


async def test_catch_up_dispatches_the_row_as_edited_while_it_waited(tmp_path: Path, clock: _Clock) -> None:
    store = ScheduleStore(tmp_path)
    entry = _missed(store, "old prompt")
    seen: list[str] = []

    async def probe(provider: str, model: str) -> bool | None:
        if clock.now == 0:
            edited = store.get(entry.schedule_id)
            edited.prompt = "new prompt"
            store.replace(edited)
            return False
        return True

    async def dispatch(entry, model, mode, provider, *, target_chat_id=None):
        seen.append(entry.prompt)

    mgr = ScheduleManager(store=store, dispatch_to_web=dispatch, provider_reachable=probe)
    assert await mgr.catch_up(now=_NOW) == [entry.schedule_id]
    await _drain()
    assert seen == ["new prompt"]
    assert store.get(entry.schedule_id).prompt == "new prompt"


# -- wake from sleep ------------------------------------------------------------


async def test_loop_runs_catch_up_after_a_wall_clock_gap(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    store = ScheduleStore(tmp_path)
    mgr = ScheduleManager(store=store)
    wall = [1_000_000.0]
    # One normal 20 s tick, then a day asleep, then stop the loop.
    steps = iter([schedules.SCHEDULE_LOOP_INTERVAL_S, 86_400.0])
    caught: list[str] = []

    async def fake_sleep(seconds: float) -> None:
        try:
            wall[0] += next(steps)
        except StopIteration:
            raise asyncio.CancelledError from None

    async def no_tick(now=None) -> None:
        return None

    async def fake_catch_up(now=None, *, skip_system=False):
        caught.append("pass")
        return []

    monkeypatch.setattr(schedules, "_loop_sleep", fake_sleep)
    monkeypatch.setattr(schedules, "_wall_clock", lambda: wall[0])
    monkeypatch.setattr(mgr, "tick", no_tick)
    monkeypatch.setattr(mgr, "catch_up", fake_catch_up)
    with pytest.raises(asyncio.CancelledError):
        await mgr._loop()
    await _drain()
    assert caught == ["pass"]  # the normal tick did not trigger one; the wake did


async def test_wake_does_not_start_a_second_pass_while_one_runs(tmp_path: Path, clock: _Clock) -> None:
    store = ScheduleStore(tmp_path)
    entry = _missed(store, "a")
    started = asyncio.Event()
    release = asyncio.Event()
    calls: list[str] = []

    async def probe(provider: str, model: str) -> bool | None:
        calls.append(provider)
        started.set()
        await release.wait()
        return True

    mgr, dispatched, holder = _manager(store, probe)
    holder["clock"] = clock
    first = mgr._note_wake(86_400)
    assert first is not None
    await started.wait()
    # A startup pass or a second wake while the first one waits: skipped.
    assert mgr._note_wake(86_400) is None
    assert await mgr.catch_up(now=_NOW) == []
    release.set()
    await first
    await _drain()
    assert calls == ["claude"]
    assert [schedule_id for schedule_id, _ in dispatched] == [entry.schedule_id]


async def test_catch_up_rechecks_the_agent_run_cap_after_waiting(
    tmp_path: Path, clock: _Clock, monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = ScheduleStore(tmp_path)
    entry = _missed(store, "a")
    capped: list[str] = []

    async def probe(provider: str, model: str) -> bool | None:
        return clock.now > 0

    mgr, dispatched, holder = _manager(store, probe)
    holder["clock"] = clock

    def cap(row, base) -> bool:
        capped.append(row.prompt)
        # Capped only once the pass has waited (another run spent the budget).
        return clock.now > 0

    monkeypatch.setattr(mgr, "_agent_run_capped", cap)
    assert await mgr.catch_up(now=_NOW) == []
    assert capped == ["a", "a"]
    assert dispatched == []


async def test_catch_up_uses_the_edited_rows_slot(tmp_path: Path, clock: _Clock) -> None:
    store = ScheduleStore(tmp_path)
    entry = _missed(store, "a")  # daily 08:00: missed slot 2026-01-19

    async def probe(provider: str, model: str) -> bool | None:
        if clock.now == 0:
            edited = store.get(entry.schedule_id)
            edited.frequency = "weekly"
            edited.days_of_week = ["sun"]  # now its last slot is Sunday the 18th
            store.replace(edited)
            return False
        return True

    mgr, dispatched, holder = _manager(store, probe)
    holder["clock"] = clock
    assert await mgr.catch_up(now=_NOW) == [entry.schedule_id]
    assert store.get(entry.schedule_id).last_triggered_on == "2026-01-18"


async def test_a_wake_catch_up_keeps_the_post_setup_grace(tmp_path: Path, clock: _Clock) -> None:
    """Startup skips system routines inside the post-setup grace; a wake must too."""
    store = ScheduleStore(tmp_path)
    seen: list[bool] = []

    async def probe(provider: str, model: str) -> bool | None:
        return True

    for grace in (True, False):
        mgr = ScheduleManager(store=store, provider_reachable=probe, catch_up_grace=lambda grace=grace: grace)

        async def fake_catch_up(now=None, *, skip_system=False):
            seen.append(skip_system)
            return []

        mgr.catch_up = fake_catch_up  # type: ignore[method-assign]
        task = mgr._note_wake(86_400)
        assert task is not None
        await task
    assert seen == [True, False]


async def test_the_provider_wait_ends_when_a_drain_begins(tmp_path: Path, clock: _Clock) -> None:
    """A wake catch-up waiting on the network must not hold an update drain open."""
    store = ScheduleStore(tmp_path)
    _missed(store, "a")
    closed = [False]
    dispatched: list[str] = []

    async def probe(provider: str, model: str) -> bool | None:
        closed[0] = True  # the drain starts while the pass is waiting
        return False

    async def dispatch(entry, model, mode, provider, *, target_chat_id=None):
        dispatched.append(entry.schedule_id)

    mgr = ScheduleManager(
        store=store, dispatch_to_web=dispatch, provider_reachable=probe,
        admission_closed=lambda: closed[0],
    )
    assert await mgr.catch_up(now=_NOW) == []
    await _drain()
    assert dispatched == []
    assert clock.now < schedules.CATCH_UP_PROBE_MAX_DELAY_S
    assert mgr.work_count() == 0
