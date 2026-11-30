"""A wall-clock schedule must never persist without a usable time.

An interval entry (and a loop migrated into one) carries no ``daily_time_utc``.
Moving it to daily/weekly/monthly therefore arrives with the time empty, and
``compute_next_run`` cannot parse that — it returns ``None``, ``tick()`` never
matches, and the automation sits there reading as enabled while silently never
firing.

There are two write paths into that state, REST and MCP, so the guard lives in
``ciao.schedules`` and both call it. These tests pin the shared rule and the MCP
path; ``tests/test_interval_schedule_api.py`` covers the REST one.
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from ciao.control_plane import CiaoControlPlane, ControlPlaneError, McpPrincipal
from ciao.schedules import (
    INTERVAL_FREQUENCY,
    ScheduleEntry,
    compute_next_run,
    wall_clock_time_error,
)


def _entry(**overrides) -> ScheduleEntry:
    fields = {
        "schedule_id": "s1",
        "prompt": "p",
        "chat_id": 0,
        "created_at": "2026-01-01T00:00:00Z",
    }
    fields.update(overrides)
    return ScheduleEntry(**fields)


# --- the shared rule --------------------------------------------------------


@pytest.mark.parametrize("frequency", ["daily", "weekly", "monthly", "once"])
@pytest.mark.parametrize("bad", ["", "9:30", "25:00", "09:60", "nope", "09:30:00"])
def test_the_guard_rejects_every_non_canonical_time(frequency: str, bad: str) -> None:
    assert wall_clock_time_error(_entry(frequency=frequency, daily_time_utc=bad))


@pytest.mark.parametrize("unparseable", ["", "nope", "09:30:00"])
def test_an_unparseable_time_leaves_the_entry_unfireable(unparseable: str) -> None:
    """The failure the guard exists to prevent: enabled, but never dispatched."""
    entry = _entry(frequency="daily", daily_time_utc=unparseable)

    assert wall_clock_time_error(entry)
    assert compute_next_run(entry) is None


@pytest.mark.parametrize("out_of_range", ["25:00", "09:60"])
def test_an_out_of_range_time_is_unfireable_not_a_crash(out_of_range: str) -> None:
    """Range is checked, and checking it does not raise out of the serializer.

    "25:00" splits and int()s cleanly, so a bare parse guard let it through to
    ``datetime.replace(hour=25)``. That raised, and because ``_enrich_schedule``
    calls ``compute_next_run`` unguarded, one such row 500-ed the whole
    ``GET /api/schedules`` list for good. Both create doors now reject the
    value, so the only way to store one is a hand edit — for which "never
    fires" is the same honest answer an unparseable time already gets.
    """
    entry = _entry(frequency="daily", daily_time_utc=out_of_range)

    assert wall_clock_time_error(entry)
    assert compute_next_run(entry) is None


@pytest.mark.parametrize("good", ["00:00", "09:30", "23:59"])
def test_a_parseable_time_passes(good: str) -> None:
    entry = _entry(frequency="daily", daily_time_utc=good)

    assert wall_clock_time_error(entry) == ""
    assert compute_next_run(entry) is not None


@pytest.mark.parametrize("frequency", ["manual", INTERVAL_FREQUENCY])
def test_cadences_that_carry_no_time_are_exempt(frequency: str) -> None:
    entry = _entry(frequency=frequency, daily_time_utc="")

    assert wall_clock_time_error(entry) == ""


# --- the MCP write path -----------------------------------------------------


class _Store:
    def __init__(self, entry: ScheduleEntry) -> None:
        self.entries = [entry]
        self.replaced: list[ScheduleEntry] = []

    def list_entries(self) -> list[ScheduleEntry]:
        return list(self.entries)

    def replace(self, entry: ScheduleEntry, **_scope: object) -> None:
        self.replaced.append(entry)
        self.entries = [entry]

    def get_with_revision(self, schedule_id: str):
        entry = next((e for e in self.entries if e.schedule_id == schedule_id), None)
        return None if entry is None else (entry, "0-test")

    def snapshot(self):
        return [(e, "0-test") for e in self.entries]


@pytest.fixture
def plane(tmp_path: Path):
    entry = _entry(
        schedule_id="loop-abc",
        prompt="check PRs",
        frequency=INTERVAL_FREQUENCY,
        interval_minutes=5,
        daily_time_utc="",
        workspace="work",
        web_chat_id="chat-1",
    )
    store = _Store(entry)
    return SimpleNamespace(
        plane=CiaoControlPlane(
            SimpleNamespace(
                workspace=lambda name: object() if name == "work" else None,
                workspace_root=str(tmp_path),
            ),
            project_chat_manager=SimpleNamespace(
                get_project=lambda _pid: None,
                # stamp_fallback_project asks for the bound chat; None means
                # "cannot see it right now", which leaves the fallback alone.
                get_chat=lambda _cid: None,
                events=None,
            ),
            schedule_manager=store,
        ),
        store=store,
    )


def _principal() -> McpPrincipal:
    return McpPrincipal(
        token_id="t",
        chat_id="chat-1",
        project_id="proj-1",
        workspace="work",
        provider="claude",
    )


def test_mcp_update_to_a_wall_clock_cadence_without_a_time_is_refused(plane) -> None:
    """The REST route rejects this; the MCP tool is the same door."""
    with pytest.raises(ControlPlaneError) as excinfo:
        plane.plane.schedule_update(_principal(), "loop-abc", frequency="daily")

    assert excinfo.value.code == "invalid_time"
    assert plane.store.replaced == []
    assert plane.store.entries[0].frequency == INTERVAL_FREQUENCY


def test_mcp_update_with_a_time_is_accepted(plane) -> None:
    plane.plane.schedule_update(
        _principal(), "loop-abc", frequency="daily", daily_time_utc="09:30"
    )

    stored = plane.store.entries[0]
    assert stored.frequency == "daily"
    assert stored.daily_time_utc == "09:30"
    assert compute_next_run(stored) is not None


def test_saved_schedule_links_only_name_rows_that_still_exist(plane) -> None:
    entry = plane.store.entries[0]
    assert "href" not in plane.plane._schedule_payload(entry)
    assert plane.plane._stored_schedule_payload(entry)["href"] == "/schedules/loop-abc"
    assert plane.plane.schedules_list(_principal())["data"][0]["href"] == "/schedules/loop-abc"
    plane.store.entries = []
    assert "href" not in plane.plane._stored_schedule_payload(entry)


def test_mcp_update_staying_on_interval_still_needs_no_time(plane) -> None:
    plane.plane.schedule_update(_principal(), "loop-abc", interval_minutes=15)

    assert plane.store.entries[0].interval_minutes == 15


# --- the day-of-week door (schedule_preview, which schedule_create runs) ----


@pytest.fixture
def preview_plane(tmp_path: Path) -> CiaoControlPlane:
    """A plane whose project manager resolves the principal's own project."""
    project = SimpleNamespace(project_id="proj-1", workspace="work", name="General")
    return CiaoControlPlane(
        SimpleNamespace(
            workspace=lambda name: object() if name == "work" else None,
            workspace_root=str(tmp_path),
        ),
        project_chat_manager=SimpleNamespace(
            get_project=lambda pid: project if pid == "proj-1" else None,
            get_chat=lambda _cid: None,
            events=None,
        ),
        schedule_manager=_Store(_entry(schedule_id="preview-stub", daily_time_utc="")),
    )


def test_preview_normalises_a_full_day_name_and_computes_a_next_run(preview_plane) -> None:
    result = preview_plane.schedule_preview(
        _principal(),
        frequency="weekly",
        daily_time="09:00",
        days_of_week=["Saturday"],
    )

    assert result["data"]["days_of_week"] == ["sat"]
    assert result["data"]["next_run"] is not None


def test_preview_refuses_an_unknown_day_with_the_accepted_names(preview_plane) -> None:
    with pytest.raises(ControlPlaneError) as excinfo:
        preview_plane.schedule_preview(
            _principal(),
            frequency="weekly",
            daily_time="09:00",
            days_of_week=["6"],
        )

    assert excinfo.value.code == "invalid_schedule"
    assert "mon,tue,wed,thu,fri,sat,sun" in str(excinfo.value)


# --- the day-of-week door on update (schedule_update) -----------------------


def test_update_refuses_an_unknown_day_and_stores_nothing(plane) -> None:
    with pytest.raises(ControlPlaneError) as excinfo:
        plane.plane.schedule_update(_principal(), "loop-abc", days_of_week=["Funday"])

    assert excinfo.value.code == "invalid_schedule"
    assert "mon,tue,wed,thu,fri,sat,sun" in str(excinfo.value)
    assert plane.store.replaced == []


def test_update_normalises_a_full_day_name_before_storing(plane) -> None:
    plane.plane.schedule_update(_principal(), "loop-abc", days_of_week=["Saturday"])

    assert plane.store.entries[0].days_of_week == ["sat"]


def test_mcp_update_and_delete_pass_the_revision_and_map_a_conflict(plane) -> None:
    from ciao.schedules import ScheduleConflict

    seen: dict[str, object] = {}

    def refuse(entry, **scope):
        seen.update(scope)
        raise ScheduleConflict(entry.schedule_id)

    plane.store.replace = refuse
    with pytest.raises(ControlPlaneError) as update:
        plane.plane.schedule_update(_principal(), "loop-abc", revision="3-abc", title="x")
    assert update.value.code == "schedule_conflict"
    assert seen["expected_revision"] == "3-abc"

    def refuse_delete(schedule_id, **scope):
        seen["delete_revision"] = scope.get("expected_revision")
        raise ScheduleConflict(schedule_id)

    plane.store.delete = refuse_delete
    with pytest.raises(ControlPlaneError) as removal:
        plane.plane.schedule_delete(_principal(), "loop-abc", revision="3-abc")
    assert removal.value.code == "schedule_conflict"
    assert seen["delete_revision"] == "3-abc"
