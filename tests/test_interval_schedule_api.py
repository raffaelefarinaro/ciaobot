"""API tests for interval schedules (the cadence that replaced in-chat loops)."""

from __future__ import annotations

from pathlib import Path

import pytest
from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.schedules import INTERVAL_FREQUENCY, ScheduleManager, ScheduleStore
from ciao.web.routes_api import (
    create_schedule,
    list_schedules,
    run_schedule_now,
    schedule_detail,
)


class _Chat:
    def __init__(
        self, title: str, *, archived: bool = False, project_id: str = "proj-1"
    ) -> None:
        self.title = title
        self.archived = archived
        self.project_id = project_id
        # The engine's lifecycle metadata; a chat without it is an ordinary one.
        self.helper: dict = {}


class _NewChat:
    def __init__(self, chat_id: str) -> None:
        self.chat_id = chat_id
        self.project_id = "proj-1"


class _Project:
    def __init__(self, project_id: str = "proj-1", name: str = "General") -> None:
        self.project_id = project_id
        self.name = name
        self.workspace = "personal"
        # `kind` is how the app tells its own Memory project from a user one.
        self.kind = ""


class _ProjectChats:
    """Stub PCM: an idle chat, a busy chat, and a resolvable project."""

    def __init__(self) -> None:
        self.chats = {
            "chat-idle": _Chat("Idle chat"),
            "chat-busy": _Chat("Busy chat"),
            "chat-other-project": _Chat("Elsewhere", project_id="proj-2"),
        }
        self._created = 0
        self.events = None

    def get_chat(self, chat_id: str):
        return self.chats.get(chat_id)

    def get_project(self, project_id: str):
        if project_id in {"proj-1", "proj-2"}:
            return _Project(project_id, "General" if project_id == "proj-1" else "Other")
        return None

    def find_project(self, name: str, workspace: str):
        return _Project() if name == "General" else None

    def schedule_target_refusal(self, entry) -> str:
        """The manager owns this rule; the stand-in refuses nothing."""
        del entry
        return ""

    def chat_stream_active(self, chat_id: str) -> bool:
        return chat_id == "chat-busy"

    def resolve_automation_project(self, entry: object):
        return _Project()

    def schedule_effective_routing(self, entry: object):
        return ("claude", getattr(entry, "model", "") or "chat-model", "personal")

    def create_chat(self, project_id: str, title: str = ""):
        self._created += 1
        new_id = f"chat-created-{self._created}"
        self.chats[new_id] = _Chat(title)
        return _NewChat(new_id)


class _StateStore:
    def get_mode(self, ctx):
        return "auto"


@pytest.fixture
def client(tmp_path: Path):
    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    pcm = _ProjectChats()

    async def dispatch_to_web(entry, model, mode, provider, *, target_chat_id=None):
        return {"status": "ok", "chat_id": target_chat_id}

    manager = ScheduleManager(
        store=ScheduleStore(runtime),
        dispatch_to_web=dispatch_to_web,
        prepare_chat=lambda entry, prompt, model, mode, provider: entry.web_chat_id,
        chat_busy=pcm.chat_stream_active,
        chat_dispatchable=lambda entry: pcm.get_chat(entry.web_chat_id) is not None,
    )
    app = Starlette(routes=[
        Route("/api/schedules", list_schedules, methods=["GET"]),
        Route("/api/schedules", create_schedule, methods=["POST"]),
        Route("/api/schedule-run/{schedule_id}", run_schedule_now, methods=["POST"]),
        Route("/api/schedules/{schedule_id}", schedule_detail, methods=["PATCH", "DELETE"]),
    ])
    app.state.schedule_manager = manager
    app.state.project_chat_manager = pcm
    app.state.state_store = _StateStore()
    return TestClient(app)


def _create_interval(client: TestClient, **overrides) -> dict:
    body = {
        "prompt": "check PRs",
        "frequency": INTERVAL_FREQUENCY,
        "interval_minutes": 5,
        "web_chat_id": "chat-idle",
    }
    body.update(overrides)
    resp = client.post("/api/schedules", json=body)
    assert resp.status_code == 201, resp.text
    return resp.json()


# ── /api/schedules with frequency=interval ───────────────────────────────


def test_create_interval_needs_no_time_of_day(client: TestClient) -> None:
    entry = _create_interval(client)
    assert entry["frequency"] == INTERVAL_FREQUENCY
    assert entry["interval_minutes"] == 5
    assert entry["daily_time_utc"] == ""
    assert entry["context_label"] == "Idle chat"
    # Never fired but enabled: next_run is "now-ish", not null.
    assert entry["next_run"]
    # Relative cadence has no expected slot, so it can never read as missed.
    assert entry["missed"] is False
    assert entry["last_expected_run"] is None


def test_patch_validates_changed_one_off_timing(client: TestClient) -> None:
    entry = _create_interval(client)
    url = f"/api/schedules/{entry['schedule_id']}"
    assert client.patch(url, json={"frequency": "once", "time": "09:00"}).status_code == 400
    assert client.patch(url, json={
        "frequency": "once", "time": "09:00", "run_at_date": "2000-01-01",
        "timezone": "Pacific/Auckland",
    }).status_code == 400
    assert client.patch(url, json={
        "frequency": "once", "time": "09:00", "run_at_date": "2999-01-01",
        "timezone": "Pacific/Auckland",
    }).status_code == 200
    stored = client.app.state.schedule_manager._store.get(entry["schedule_id"])
    stored.run_at_date = "2000-01-01"
    client.app.state.schedule_manager.replace(stored)
    assert client.patch(url, json={"title": "New title"}).status_code == 200


def test_create_interval_validates_cadence_and_target(client: TestClient) -> None:
    for bad in (0, -1, "x"):
        resp = client.post("/api/schedules", json={
            "prompt": "p", "frequency": INTERVAL_FREQUENCY,
            "interval_minutes": bad, "web_chat_id": "chat-idle",
        })
        assert resp.status_code == 400, bad
    # No target at all: nothing to dispatch into.
    assert client.post("/api/schedules", json={
        "prompt": "p", "frequency": INTERVAL_FREQUENCY, "interval_minutes": 5,
    }).status_code == 400
    assert client.post("/api/schedules", json={
        "prompt": "p", "frequency": INTERVAL_FREQUENCY, "interval_minutes": 5,
        "web_chat_id": "chat-nope",
    }).status_code == 400


def test_unknown_frequency_is_rejected(client: TestClient) -> None:
    assert client.post(
        "/api/schedules", json={"prompt": "p", "frequency": "hourly", "time": "09:00"}
    ).status_code == 400


def test_delete_removes_the_entry_and_is_idempotent(client: TestClient) -> None:
    """DELETE /api/schedules/{id} is the only destructive schedule path.

    The retired `/api/loops/{id}` DELETE used to be the sole test of this
    branch; it is now asserted on the supported route so the destructive path
    keeps coverage.
    """
    schedule_id = _create_interval(client)["schedule_id"]

    assert client.delete(f"/api/schedules/{schedule_id}").json() == {"ok": True}
    assert [
        s for s in client.get("/api/schedules").json()
        if s["schedule_id"] == schedule_id
    ] == []
    # Unknown id: the store reports nothing deleted rather than raising.
    assert client.delete(f"/api/schedules/{schedule_id}").json() == {"ok": False}


def test_interval_can_open_a_new_chat_per_run(client: TestClient) -> None:
    """The combination neither primitive offered before the merge."""
    entry = _create_interval(client, web_chat_id=None, web_project_id="proj-1")
    assert entry["frequency"] == INTERVAL_FREQUENCY
    assert entry["web_project_id"] == "proj-1"
    assert entry["context_label"] == "General (new chat per run)"


def test_patch_updates_cadence_and_pause_state(client: TestClient) -> None:
    schedule_id = _create_interval(client)["schedule_id"]

    body = client.patch(
        f"/api/schedules/{schedule_id}",
        json={"prompt": "new prompt", "interval_minutes": 3},
    ).json()
    assert body["prompt"] == "new prompt"
    assert body["interval_minutes"] == 3

    assert client.patch(
        f"/api/schedules/{schedule_id}", json={"enabled": False}
    ).json()["next_run"] is None

    assert client.patch(
        f"/api/schedules/{schedule_id}", json={"interval_minutes": 0}
    ).status_code == 400


def test_switching_to_interval_seeds_a_cadence(client: TestClient) -> None:
    """Frequency alone would leave interval_minutes at 0, which the floor turns
    into one minute — far faster than the caller asked for."""
    resp = client.post("/api/schedules", json={
        "prompt": "p", "frequency": "daily", "time": "09:00",
        "web_chat_id": "chat-idle",
    })
    schedule_id = resp.json()["schedule_id"]
    body = client.patch(
        f"/api/schedules/{schedule_id}", json={"frequency": INTERVAL_FREQUENCY}
    ).json()
    assert body["interval_minutes"] == 10


def test_run_now_conflicts_on_a_busy_chat(client: TestClient) -> None:
    idle = _create_interval(client)["schedule_id"]
    busy = _create_interval(client, web_chat_id="chat-busy")["schedule_id"]

    resp = client.post(f"/api/schedule-run/{idle}")
    assert resp.status_code == 201
    assert resp.json()["status"] == "started"

    assert client.post(f"/api/schedule-run/{busy}").status_code == 409


def test_context_stays_available_while_the_project_resolves(
    client: TestClient,
) -> None:
    """A lost chat does not strand an interval entry: the next run continues in
    a replacement chat, so the UI must not prompt the user to re-pick one."""
    schedule_id = _create_interval(client)["schedule_id"]
    body = client.patch(
        f"/api/schedules/{schedule_id}", json={"web_chat_id": "chat-gone"}
    ).json()
    assert body["context_available"] is True


def test_wall_clock_entry_with_a_recoverable_target_is_available(
    client: TestClient,
) -> None:
    """Re-homing is not an interval privilege: a daily/weekly/monthly
    chat-bound entry whose chat is gone but whose fallback project resolves
    gets a replacement chat on its next run too, so the panel must not claim
    "this target no longer exists" about a target the dispatcher can recover."""
    resp = client.post("/api/schedules", json={
        "prompt": "p", "frequency": "daily", "time": "09:00",
        "web_chat_id": "chat-idle",
    })
    schedule_id = resp.json()["schedule_id"]
    body = client.patch(
        f"/api/schedules/{schedule_id}", json={"web_chat_id": "chat-gone"}
    ).json()
    assert body["context_available"] is True


def test_interval_to_wall_clock_without_a_time_is_rejected(client: TestClient) -> None:
    """An interval entry carries no ``daily_time_utc``.

    Editing one to a wall-clock cadence therefore arrives with the time empty.
    Persisting that produced an automation that reads as enabled and can never
    fire: ``compute_next_run`` cannot parse the empty string, so ``tick()``
    never matches it.
    """
    schedule_id = _create_interval(client)["schedule_id"]

    resp = client.patch(
        f"/api/schedules/{schedule_id}", json={"frequency": "daily", "time": ""}
    )

    assert resp.status_code == 400
    assert "HH:MM" in resp.json()["error"]

    # The entry is untouched, still a working interval.
    after = client.get("/api/schedules").json()
    entry = next(s for s in after if s["schedule_id"] == schedule_id)
    assert entry["frequency"] == INTERVAL_FREQUENCY
    assert entry["next_run"] is not None


def test_interval_to_wall_clock_with_a_time_is_accepted(client: TestClient) -> None:
    schedule_id = _create_interval(client)["schedule_id"]

    body = client.patch(
        f"/api/schedules/{schedule_id}", json={"frequency": "daily", "time": "09:30"}
    ).json()

    assert body["frequency"] == "daily"
    assert body["daily_time_utc"] == "09:30"
    assert body["next_run"] is not None


@pytest.mark.parametrize("bad", ["", "9:30", "25:00", "09:60", "nope", "09:30:00"])
def test_wall_clock_times_that_compute_next_run_cannot_parse_are_rejected(
    client: TestClient, bad: str
) -> None:
    schedule_id = _create_interval(client)["schedule_id"]
    resp = client.patch(
        f"/api/schedules/{schedule_id}", json={"frequency": "daily", "time": bad}
    )
    assert resp.status_code == 400, f"{bad!r} should not be storable"


def test_manual_and_interval_still_need_no_time(client: TestClient) -> None:
    schedule_id = _create_interval(client)["schedule_id"]

    assert client.patch(
        f"/api/schedules/{schedule_id}", json={"frequency": "manual"}
    ).status_code == 200
    assert client.patch(
        f"/api/schedules/{schedule_id}",
        json={"frequency": INTERVAL_FREQUENCY, "interval_minutes": 5},
    ).status_code == 200


def test_a_chat_bound_interval_records_its_chat_project_as_the_fallback(
    client: TestClient,
) -> None:
    """The path actually in use: a chat-bound interval, not just migration.

    Without the fallback a chat-bound interval whose chat is deleted re-homes
    into the workspace's General and continues the unattended prompt in the
    wrong project.
    """
    schedule_id = _create_interval(client)["schedule_id"]

    stored = next(
        e for e in client.app.state.schedule_manager.list_entries()
        if e.schedule_id == schedule_id
    )
    assert stored.fallback_project_id == "proj-1"
    # Still a fixed-chat entry: web_project_id would mean "new chat per run".
    assert stored.web_project_id is None


def test_an_explicit_workspace_does_not_skip_the_fallback(
    client: TestClient,
) -> None:
    """The workspace derivation is skipped when the caller supplies one.

    The fallback is computed independently precisely so it is not lost in that
    case.
    """
    resp = client.post("/api/schedules", json={
        "prompt": "p",
        "frequency": INTERVAL_FREQUENCY,
        "interval_minutes": 5,
        "web_chat_id": "chat-idle",
        "workspace": "personal",
    })
    assert resp.status_code == 201, resp.text
    schedule_id = resp.json()["schedule_id"]

    stored = next(
        e for e in client.app.state.schedule_manager.list_entries()
        if e.schedule_id == schedule_id
    )
    assert stored.fallback_project_id == "proj-1"


def test_a_project_bound_interval_records_no_fallback(client: TestClient) -> None:
    """A project entry already names its project; a fallback would be noise."""
    resp = client.post("/api/schedules", json={
        "prompt": "p",
        "frequency": INTERVAL_FREQUENCY,
        "interval_minutes": 5,
        "web_project_id": "proj-1",
    })
    assert resp.status_code == 201, resp.text
    stored = next(
        e for e in client.app.state.schedule_manager.list_entries()
        if e.schedule_id == resp.json()["schedule_id"]
    )
    assert stored.fallback_project_id == ""
    assert stored.web_project_id == "proj-1"


def test_retargeting_an_interval_moves_its_rehome_fallback(client: TestClient) -> None:
    """Stamping at creation is not enough — the binding can change later.

    Editing a chat-bound entry from a chat in one project to a chat in another
    left the fallback on the old project, so deleting the new chat resumed the
    run in the previous project.
    """
    schedule_id = _create_interval(client)["schedule_id"]

    def stored():
        return next(
            e for e in client.app.state.schedule_manager.list_entries()
            if e.schedule_id == schedule_id
        )

    assert stored().fallback_project_id == "proj-1"

    assert client.patch(
        f"/api/schedules/{schedule_id}", json={"web_chat_id": "chat-other-project"}
    ).status_code == 200

    assert stored().fallback_project_id == "proj-2"


def test_converting_to_project_bound_clears_the_fallback(client: TestClient) -> None:
    """A project entry already names where its runs go."""
    schedule_id = _create_interval(client)["schedule_id"]

    assert client.patch(
        f"/api/schedules/{schedule_id}",
        json={"web_project_id": "proj-1", "web_chat_id": None},
    ).status_code == 200

    stored = next(
        e for e in client.app.state.schedule_manager.list_entries()
        if e.schedule_id == schedule_id
    )
    assert stored.fallback_project_id == ""


def test_prompt_only_update_preserves_existing_fallback_project(client: TestClient) -> None:
    schedule_id = _create_interval(client)["schedule_id"]
    schedules = client.app.state.schedule_manager
    entry = schedules._store.get(schedule_id)
    entry.fallback_project_id = "proj-2"
    schedules._store.replace(entry)
    _, revision = schedules.get_with_revision(schedule_id)

    response = client.patch(f"/api/schedules/{schedule_id}", json={
        "prompt": "Revised instructions", "revision": revision,
    })

    assert response.status_code == 200
    saved = schedules._store.get(schedule_id)
    assert saved.prompt == "Revised instructions"
    assert saved.fallback_project_id == "proj-2"


def test_auto_archive_is_normalised_away_on_a_fixed_chat_interval(
    client: TestClient,
) -> None:
    """The dispatcher refuses to archive these, so storing `auto` is a lie.

    Archiving the chat an interval is bound to makes the next run fork a
    replacement and archive that too — forever. Normalising at the store means
    no write path can persist a setting nothing honours.
    """
    schedule_id = _create_interval(client, archive_policy="auto")["schedule_id"]

    stored = next(
        e for e in client.app.state.schedule_manager.list_entries()
        if e.schedule_id == schedule_id
    )
    assert stored.archive_policy == "manual"


def test_a_project_bound_interval_keeps_auto_archive(client: TestClient) -> None:
    """It opens a fresh chat per run, which is exactly what auto-archive is for."""
    resp = client.post("/api/schedules", json={
        "prompt": "p",
        "frequency": INTERVAL_FREQUENCY,
        "interval_minutes": 5,
        "web_project_id": "proj-1",
        "archive_policy": "auto",
    })
    assert resp.status_code == 201, resp.text
    stored = next(
        e for e in client.app.state.schedule_manager.list_entries()
        if e.schedule_id == resp.json()["schedule_id"]
    )
    assert stored.archive_policy == "auto"


def test_retargeting_onto_a_fixed_chat_drops_auto_archive(client: TestClient) -> None:
    """The binding can become unsupported after creation, not just at it."""
    resp = client.post("/api/schedules", json={
        "prompt": "p",
        "frequency": INTERVAL_FREQUENCY,
        "interval_minutes": 5,
        "web_project_id": "proj-1",
        "archive_policy": "auto",
    })
    schedule_id = resp.json()["schedule_id"]

    client.patch(
        f"/api/schedules/{schedule_id}",
        json={"web_project_id": None, "web_chat_id": "chat-idle"},
    )

    stored = next(
        e for e in client.app.state.schedule_manager.list_entries()
        if e.schedule_id == schedule_id
    )
    assert stored.archive_policy == "manual"


# ── days_of_week on the REST create and update doors ──────────────────────


def _create_weekly(client: TestClient, days: list[str]):
    return client.post("/api/schedules", json={
        "prompt": "digest",
        "frequency": "weekly",
        "time": "09:00",
        "days_of_week": days,
        "web_chat_id": "chat-idle",
    })


def test_create_without_timezone_uses_the_shared_default(client: TestClient) -> None:
    from ciao.schedules import DEFAULT_TIMEZONE

    resp = _create_weekly(client, ["sat"])

    assert resp.status_code == 201, resp.text
    assert resp.json()["timezone_name"] == DEFAULT_TIMEZONE


def test_create_refuses_an_unknown_day_naming_the_accepted_ones(client: TestClient) -> None:
    resp = _create_weekly(client, ["Funday"])

    assert resp.status_code == 400
    assert "mon,tue,wed,thu,fri,sat,sun" in resp.json()["error"]


def test_create_stores_a_full_day_name_as_three_letters(client: TestClient) -> None:
    resp = _create_weekly(client, ["Monday"])

    assert resp.status_code == 201, resp.text
    stored = client.app.state.schedule_manager._store.get(resp.json()["schedule_id"])
    assert stored is not None
    assert stored.days_of_week == ["mon"]


def test_patch_refuses_an_unknown_day_and_keeps_the_stored_days(client: TestClient) -> None:
    created = _create_weekly(client, ["Monday"]).json()

    resp = client.patch(f"/api/schedules/{created['schedule_id']}", json={"days_of_week": ["6"]})

    assert resp.status_code == 400
    assert "mon,tue,wed,thu,fri,sat,sun" in resp.json()["error"]
    stored = client.app.state.schedule_manager._store.get(created["schedule_id"])
    assert stored is not None
    assert stored.days_of_week == ["mon"]


def test_patch_stores_a_full_day_name_as_three_letters(client: TestClient) -> None:
    created = _create_weekly(client, ["Monday"]).json()

    resp = client.patch(
        f"/api/schedules/{created['schedule_id']}", json={"days_of_week": ["Saturday", "SUN"]}
    )

    assert resp.status_code == 200, resp.text
    stored = client.app.state.schedule_manager._store.get(created["schedule_id"])
    assert stored is not None
    assert stored.days_of_week == ["sat", "sun"]


# ── revision precondition (#3068) ────────────────────────────────────────


def test_responses_carry_a_revision_and_stale_patch_conflicts(client: TestClient) -> None:
    created = _create_interval(client)
    sid, first = created["schedule_id"], created["revision"]
    assert first
    assert {s["schedule_id"]: s["revision"] for s in client.get("/api/schedules").json()}[sid] == first
    ok = client.patch(f"/api/schedules/{sid}", json={"title": "one", "revision": first})
    assert ok.status_code == 200
    second = ok.json()["revision"]
    assert second != first
    stale = client.patch(f"/api/schedules/{sid}", json={"title": "two", "revision": first})
    assert stale.status_code == 409
    assert stale.json()["code"] == "schedule_conflict"
    assert "title" not in stale.json()
    after = client.get("/api/schedules").json()
    assert next(s for s in after if s["schedule_id"] == sid)["title"] == "one"


def test_patch_without_revision_stays_compatible(client: TestClient) -> None:
    sid = _create_interval(client)["schedule_id"]
    assert client.patch(f"/api/schedules/{sid}", json={"title": "x"}).status_code == 200


def test_patch_rejects_a_non_string_revision(client: TestClient) -> None:
    sid = _create_interval(client)["schedule_id"]
    resp = client.patch(f"/api/schedules/{sid}", json={"title": "x", "revision": 3})
    assert resp.status_code == 400


def test_delete_with_stale_revision_conflicts_and_keeps_the_row(client: TestClient) -> None:
    created = _create_interval(client)
    sid, first = created["schedule_id"], created["revision"]
    client.patch(f"/api/schedules/{sid}", json={"title": "moved on"})
    assert client.delete(f"/api/schedules/{sid}?revision={first}").status_code == 409
    assert any(s["schedule_id"] == sid for s in client.get("/api/schedules").json())
    current = next(s for s in client.get("/api/schedules").json() if s["schedule_id"] == sid)["revision"]
    assert client.delete(f"/api/schedules/{sid}?revision={current}").json() == {"ok": True}


def test_create_on_an_unreadable_store_answers_503_and_keeps_the_file(
    client: TestClient, tmp_path: Path
) -> None:
    store_file = tmp_path / ".runtime" / "schedules.json"
    store_file.write_text("{bad", encoding="utf-8")
    resp = client.post("/api/schedules", json={
        "prompt": "x", "frequency": INTERVAL_FREQUENCY, "interval_minutes": 5, "web_chat_id": "chat-idle",
    })
    assert resp.status_code == 503
    assert store_file.read_text(encoding="utf-8") == "{bad"


# ── Chat-owned loops: the REST write door cannot change one ─────────────


def test_patch_cannot_retarget_or_pause_a_loop(client: TestClient) -> None:
    manager = client.app.state.schedule_manager
    loop = manager.create_owned_loop(
        owner_chat_id="chat-idle", prompt="watch the queue", interval_minutes=5
    )
    retarget = client.patch(
        f"/api/schedules/{loop.schedule_id}", json={"web_chat_id": "chat-busy"}
    )
    assert retarget.status_code == 400
    pause = client.patch(f"/api/schedules/{loop.schedule_id}", json={"enabled": False})
    assert pause.status_code == 400
    stored = next(e for e in manager.list_entries() if e.schedule_id == loop.schedule_id)
    assert stored.web_chat_id == "chat-idle"
    assert stored.enabled is True
