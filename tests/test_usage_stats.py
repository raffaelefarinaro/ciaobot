"""`ciao.usage_stats`: workspace usage figures from the existing stores."""

from __future__ import annotations

import json
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest
from itsdangerous import URLSafeTimedSerializer
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.routing import Route
from starlette.testclient import TestClient

import ciao.transcripts as transcripts_mod
from ciao import mcp_server, usage_stats
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.control_plane import AgentPrincipal, CiaoControlPlane, ControlPlaneError
from ciao.models import AgentRequest, ChatContext
from ciao.sessions import StateStore
from ciao.task_board import TaskBoardError, TaskBoardStore
from ciao.transcripts import TranscriptStore
from ciao.usage_stats import (
    ChatFacts,
    DayBucket,
    Event,
    StatsSources,
    bucket_events,
    build_response,
    collect_events,
    compute_usage_stats,
)
from ciao.web.auth import SESSION_COOKIE, AuthMiddleware
from ciao.web.project_chats import ProjectChatManager
from ciao.web.routes_api import usage_stats_endpoint

TODAY = date(2026, 11, 9)
NOW = datetime(2026, 11, 9, 12, 0, tzinfo=UTC)
WINDOW = (datetime(2026, 11, 1, tzinfo=UTC), datetime(2026, 11, 10, tzinfo=UTC))
CONTRACT_KEYS = {
    "workspace", "range_days", "generated_at", "today", "totals", "previous", "daily_messages",
    "projects", "hours", "models",
}
TOTAL_KEYS = {
    "chats_opened", "messages_sent", "chats_archived",
    "tasks_created", "tasks_completed", "projects_worked_on", "automation_runs", "tokens",
}


@pytest.fixture(autouse=True)
def _fresh_cache() -> None:
    usage_stats.clear_cache()
    yield
    usage_stats.clear_cache()


def _sources(tmp_path: Path, chats: tuple[ChatFacts, ...] = (), *, workspace: str = "work",
             names: dict[str, str] | None = None) -> StatsSources:
    vault = tmp_path / "vault"
    vault.mkdir(exist_ok=True)
    return StatsSources(
        workspace=workspace,
        chats=chats,
        project_names=names or {},
        workspace_root=tmp_path,
        vault_root=vault,
        runtime_dir=tmp_path / ".runtime",
        job_runs_path=tmp_path / "job_runs.jsonl",
    )


def _chat(tmp_path: Path, chat_id: str = "c1", *, person: bool = True, project_id: str = "p1",
          created_at: str = "", sent: tuple[str, ...] = (), archived: bool = False,
          archive_path: str = "") -> ChatFacts:
    return ChatFacts(
        chat_id=chat_id,
        project_id=project_id,
        created_at=created_at,
        archived=archived,
        archive_path=archive_path,
        person=person,
        person_sent_at=sent,
        live_transcript_dir=tmp_path / ".runtime" / "transcripts" / chat_id,
        archive_dirs=(tmp_path / "Chats" / chat_id,),
    )


def _bucket(**fields: object) -> DayBucket:
    bucket = DayBucket()
    for name, value in fields.items():
        setattr(bucket, name, value)
    return bucket


def _build(buckets: dict[date, DayBucket], range_days: int = 7,
           names: dict[str, str] | None = None) -> dict:
    return build_response(
        buckets, workspace="work", today=TODAY, range_days=range_days, generated_at=NOW,
        project_names=names or {},
    )


# ── parse_range ──────────────────────────────────────────────────────────


def test_parse_range_defaults_and_rejects() -> None:
    assert usage_stats.parse_range(None) == 30
    assert usage_stats.parse_range("") == 30
    assert usage_stats.parse_range("7") == 7
    assert usage_stats.parse_range("365") == 365
    for bad in ("14", "abc", "-7", "0"):
        with pytest.raises(ValueError):
            usage_stats.parse_range(bad)


@pytest.mark.parametrize(("selection", "current", "previous"), [
    ("today", 2, 2), ("yesterday", 2, 1),
])
def test_calendar_ranges_use_local_days_across_dst(
    tmp_path: Path, selection: str, current: int, previous: int
) -> None:
    zone = ZoneInfo("Europe/Zurich")
    chat = _chat(tmp_path, sent=(
        "2026-03-28T22:59:00Z",  # March 28 local
        "2026-03-28T23:00:00Z",  # March 29 local
        "2026-03-29T21:59:00Z",  # March 29 local, DST day
        "2026-03-29T22:00:00Z",  # March 30 local
        "2026-03-30T10:00:00Z",
    ))
    result = compute_usage_stats(
        _sources(tmp_path, (chat,)), selection,
        now=datetime(2026, 3, 30, 12, tzinfo=UTC), tz=zone,
    )
    assert result["totals"]["messages_sent"] == current
    assert result["previous"]["messages_sent"] == previous
    assert sum(result["hours"]) == current
    assert usage_stats.parse_range(selection) == selection


def test_yesterday_includes_both_repeated_dst_hours(tmp_path: Path) -> None:
    chat = _chat(tmp_path, sent=("2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z",
                                  "2026-10-25T23:00:00Z"))
    result = compute_usage_stats(
        _sources(tmp_path, (chat,)), "yesterday",
        now=datetime(2026, 10, 26, 12, tzinfo=UTC), tz=ZoneInfo("Europe/Zurich"),
    )
    assert result["totals"]["messages_sent"] == 2
    assert result["hours"][2] == 2


# ── bucket_events ────────────────────────────────────────────────────────


def test_bucket_events_counts_messages_by_local_day_and_hour() -> None:
    at = datetime(2026, 11, 8, 23, 30, tzinfo=UTC)  # 00:30 on 9 Nov in Zurich
    buckets = bucket_events([Event("message", at, project_id="p1")], ZoneInfo("Europe/Zurich"))
    assert list(buckets) == [date(2026, 11, 9)]
    bucket = buckets[date(2026, 11, 9)]
    assert bucket.messages_sent == 1
    assert bucket.hours[0] == 1 and sum(bucket.hours) == 1
    assert bucket.project_messages == {"p1": 1}


def test_bucket_events_tokens_and_models() -> None:
    at = datetime(2026, 11, 9, 10, tzinfo=UTC)
    buckets = bucket_events(
        [
            Event("turn", at, model="opus", tokens=120),
            Event("turn", at, model="", tokens=5),
        ],
        UTC,
    )
    bucket = buckets[date(2026, 11, 9)]
    assert bucket.tokens == 125
    assert bucket.models == {"opus": 1}


# ── build_response ───────────────────────────────────────────────────────


def test_build_response_shape_and_windows() -> None:
    buckets = {
        TODAY: _bucket(messages_sent=2),
        date(2026, 11, 3): _bucket(messages_sent=1),
        date(2026, 11, 2): _bucket(messages_sent=5),
        date(2026, 10, 27): _bucket(messages_sent=1),
        date(2026, 10, 26): _bucket(messages_sent=9),
    }
    out = _build(buckets, range_days=7)
    assert set(out) == CONTRACT_KEYS
    assert set(out["totals"]) == TOTAL_KEYS and set(out["previous"]) == TOTAL_KEYS
    assert out["range_days"] == 7
    assert out["generated_at"] == "2026-11-09T12:00:00Z"
    assert out["totals"]["messages_sent"] == 3
    assert out["previous"]["messages_sent"] == 6
    assert len(out["daily_messages"]) == 364
    assert out["daily_messages"][0] == {"date": "2025-11-11", "count": 0}
    assert out["daily_messages"][-1] == {"date": "2026-11-09", "count": 2}
    assert len(out["hours"]) == 24


def test_build_response_today_averages_use_the_30_days_before_today() -> None:
    buckets = {TODAY - timedelta(days=offset): _bucket(chats_opened=1, messages_sent=2)
               for offset in range(1, 31)}
    buckets[TODAY - timedelta(days=1)] = _bucket(chats_opened=4, messages_sent=2, tokens=317)
    buckets[TODAY - timedelta(days=31)] = _bucket(chats_opened=100, messages_sent=100, tokens=999)
    buckets[TODAY] = _bucket(chats_opened=7, tokens=1234600)
    today = _build(buckets)["today"]
    assert today["tokens"] == 1234600
    assert today["avg_tokens_30d"] == 10.6
    assert today["chats_opened"] == 7
    assert today["avg_chats_opened_30d"] == 1.1
    assert today["avg_messages_sent_30d"] == 2.0


def test_build_response_today_averages_every_row() -> None:
    buckets = {TODAY - timedelta(days=offset): _bucket(
        chats_archived=1, tasks_completed=3, project_messages={"a": 1, "b": 1},
    ) for offset in range(1, 31)}
    buckets[TODAY - timedelta(days=1)] = _bucket()
    today = _build(buckets)["today"]
    assert today["tokens"] == today["avg_tokens_30d"] == 0
    assert today["avg_chats_archived_30d"] == 1.0
    assert today["avg_tasks_completed_30d"] == 2.9
    # Distinct projects per day, averaged (58/30); the month's distinct count would be 2.
    assert today["avg_projects_worked_on_30d"] == 1.9


def test_build_response_projects_top_eight_and_drop_unknown() -> None:
    names = {f"p{i}": f"Project {i}" for i in range(9)}
    counts = {f"p{i}": i + 1 for i in range(9)}
    counts["gone"] = 50
    out = _build({TODAY: _bucket(project_messages=counts)}, names=names)
    assert [row["project_id"] for row in out["projects"]] == [f"p{i}" for i in range(8, 0, -1)]
    assert out["projects"][0] == {"project_id": "p8", "name": "Project 8", "messages": 9}
    assert out["totals"]["projects_worked_on"] == 10


def test_build_response_projects_worked_on_is_distinct_and_models_sorted() -> None:
    buckets = {
        TODAY: _bucket(project_messages={"p1": 1}, models={"haiku": 2, "opus": 2}),
        TODAY - timedelta(days=1): _bucket(project_messages={"p1": 3}, models={"sonnet": 5}),
    }
    out = _build(buckets, names={"p1": "One"})
    assert out["totals"]["projects_worked_on"] == 1
    assert out["models"] == [
        {"model": "sonnet", "turns": 5},
        {"model": "haiku", "turns": 2},
        {"model": "opus", "turns": 2},
    ]


# ── collect_events, one store at a time ──────────────────────────────────


def test_collect_chat_events_counts_person_chats_only(tmp_path: Path) -> None:
    person = _chat(tmp_path, "c1", created_at="2026-11-05T10:00:00Z",
                   sent=("2026-11-05T10:01:00Z", "2026-10-01T10:00:00Z"))
    engine = _chat(tmp_path, "c2", person=False, created_at="2026-11-05T10:00:00Z")
    events = collect_events(_sources(tmp_path, (person, engine)), *WINDOW)
    kinds = sorted(e.kind for e in events)
    assert kinds == ["chat_opened", "message"]


def test_collect_turn_and_archive_events_from_transcripts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(transcripts_mod, "_now_iso", lambda: "2026-11-05T10:00:00Z")
    store = TranscriptStore(tmp_path / ".runtime", tmp_path / "Chats")
    request = AgentRequest(prompt="hi", model="opus", mode="auto")
    usage = {"input_tokens": "100", "output_tokens": "20", "cache_read_input_tokens": "999"}
    archived_ctx = ChatContext.for_web("c1")
    store.record_turn(request, ctx=archived_ctx, response_text="yo", effective_model="claude-opus-4",
                      session_id="s1", usage=usage, quota={}, input_kind="text")
    archive = store.archive_session(ctx=archived_ctx, active_model="opus",
                                    last_effective_model="claude-opus-4", session_id="s1")
    assert archive is not None
    store.record_turn(request, ctx=ChatContext.for_web("c2"), response_text="yo",
                      effective_model="claude-sonnet-4", session_id="s2",
                      usage={"inputTokens": "7", "outputTokens": "3"}, quota={}, input_kind="text")
    chats = (
        _chat(tmp_path, "c1", archived=True, archive_path=archive.relative_to(tmp_path).as_posix()),
        _chat(tmp_path, "c2"),
    )
    events = collect_events(_sources(tmp_path, chats), *WINDOW)
    turns = sorted((e.model, e.tokens) for e in events if e.kind == "turn")
    assert turns == [("claude-opus-4", 120), ("claude-sonnet-4", 10)]
    archived = [e for e in events if e.kind == "chat_archived"]
    assert [e.at for e in archived] == [datetime(2026, 11, 5, 10, tzinfo=UTC)]


@pytest.mark.parametrize(("selection", "current", "previous"), [
    ("today", 4, 2), ("yesterday", 2, 1), (7, 7, 3), (30, 10, 5), (90, 15, 6), (365, 21, 7),
])
def test_task_creation_windows_and_average(selection: int | str, current: int, previous: int) -> None:
    buckets = {
        TODAY - timedelta(days=ago): DayBucket(tasks_created=count)
        for ago, count in [(0, 4), (1, 2), (2, 1), (7, 3), (30, 5), (90, 6), (365, 7)]
    }
    out = build_response(buckets, workspace="work", today=TODAY, range_days=selection,
                         generated_at=NOW, project_names={})
    assert out["today"]["tasks_created"] == 4
    assert out["today"]["avg_tasks_created_30d"] == 0.4  # 11 / 30
    assert out["totals"]["tasks_created"] == current
    assert out["previous"]["tasks_created"] == previous


def test_task_creation_uses_local_midnight_and_valid_workspace_records(tmp_path: Path) -> None:
    sources = _sources(tmp_path)
    midnight = datetime(2026, 11, 8, 23, tzinfo=UTC)  # Nov 9 in Zurich
    clock = SimpleNamespace(now=midnight - timedelta(seconds=1))
    store = TaskBoardStore(workspace="work", vault_root=sources.vault_root,
                           runtime_dir=sources.runtime_dir, clock=lambda: clock.now)
    task = store.create(title="Recurring review")
    clock.now = midnight
    store.create(title="Open", created_by="agent")
    store.create(title="Another open task")
    for status in ("done", "backlog", "done"):
        clock.now += timedelta(minutes=1)
        task = store.update(task.record.id, expected_revision=task.revision,
                            changes={"status": status}, actor="user")
    invalid = store.create(title="Missing timestamp")
    (sources.vault_root / invalid.relative_path).write_bytes(
        b"".join(line for line in invalid.raw.splitlines(keepends=True) if not line.startswith(b"created_at:"))
    )
    tz = ZoneInfo("Europe/Zurich")
    out = compute_usage_stats(sources, "today", now=NOW, tz=tz)
    assert out["previous"]["tasks_created"] == 1
    assert out["today"]["tasks_created"] == out["totals"]["tasks_created"] == 2
    assert out["today"]["tasks_completed"] == 2
    other = tmp_path / "other"
    other.mkdir()
    home = compute_usage_stats(_sources(other, workspace="home"), 7, now=NOW, tz=tz)
    assert home["totals"]["tasks_created"] == 0


def test_collect_task_completion_events(tmp_path: Path) -> None:
    sources = _sources(tmp_path)
    clock = SimpleNamespace(now=datetime(2026, 11, 5, 12, tzinfo=UTC))
    store = TaskBoardStore(workspace="work", vault_root=sources.vault_root,
                           runtime_dir=sources.runtime_dir, clock=lambda: clock.now)
    created = store.create(title="ship it")
    store.update(created.record.id, expected_revision=created.revision,
                 changes={"status": "done"}, actor="user")
    store.create(title="still open")
    events = collect_events(sources, *WINDOW)
    assert [e.at for e in events if e.kind == "task_completed"] == [clock.now]


def test_collect_automation_events_filters_job_and_workspace(tmp_path: Path) -> None:
    sources = _sources(tmp_path)
    rows = [
        {"job": "schedule_dispatch", "started_at": "2026-11-05T09:00:00+00:00", "extra": {"workspace": "work"}},
        {"job": "schedule_dispatch", "started_at": "2026-11-05T09:00:00+00:00", "extra": {"workspace": "home"}},
        {"job": "vault_index", "started_at": "2026-11-05T09:00:00+00:00", "extra": {"workspace": "work"}},
        {"job": "schedule_dispatch", "started_at": "2026-10-01T09:00:00+00:00", "extra": {"workspace": "work"}},
    ]
    sources.job_runs_path.write_text("".join(json.dumps(r) + "\n" for r in rows) + "not json\n",
                                     encoding="utf-8")
    events = collect_events(sources, *WINDOW)
    assert len([e for e in events if e.kind == "automation_run"]) == 1


# ── compute_usage_stats: cache ───────────────────────────────────────────


def test_compute_caches_past_days_and_recomputes_today(tmp_path: Path) -> None:
    first = _sources(tmp_path, (_chat(tmp_path, sent=("2026-11-08T10:00:00Z", "2026-11-09T09:00:00Z")),))
    out = compute_usage_stats(first, 7, now=NOW, tz=UTC)
    assert [d["count"] for d in out["daily_messages"][-2:]] == [1, 1]

    more = ("2026-11-08T10:00:00Z", "2026-11-08T11:00:00Z", "2026-11-09T09:00:00Z", "2026-11-09T10:00:00Z")
    second = _sources(tmp_path, (_chat(tmp_path, sent=more),))
    out = compute_usage_stats(second, 7, now=NOW, tz=UTC)
    assert [d["count"] for d in out["daily_messages"][-2:]] == [1, 2]

    other = compute_usage_stats(_sources(tmp_path, (_chat(tmp_path, sent=more),), workspace="home"),
                                7, now=NOW, tz=UTC)
    assert [d["count"] for d in other["daily_messages"][-2:]] == [2, 2]

    usage_stats.clear_cache()
    out = compute_usage_stats(second, 7, now=NOW, tz=UTC)
    assert [d["count"] for d in out["daily_messages"][-2:]] == [2, 2]


def test_compute_rejects_unknown_range(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        compute_usage_stats(_sources(tmp_path), 14, now=NOW, tz=UTC)


# ── engine wiring: registry snapshot, route, control plane ──────────────


def _engine(tmp_path: Path, workspaces: tuple[str, ...] = ("work",)):
    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    config = CiaoConfig(
        pwa_auth_token="test",
        workspace_root=tmp_path,
        state_path=runtime / "state.json",
        media_root=runtime / "media",
        vault_root=tmp_path / "memory-vault",
        workspaces={
            name: WorkspaceConfig(name=name, vault_root=f"memory-vault/{name}")
            for name in workspaces
        },
    )
    pcm = ProjectChatManager(
        config,
        state_store=StateStore(config.state_path, tmp_path, config.media_root),
        transcript_store=TranscriptStore(runtime, tmp_path / "transcripts"),
        path=runtime / "web_projects.json",
    )
    return config, pcm


def _typed_chat(pcm: ProjectChatManager, workspace: str, *, unattended: bool = False):
    project = pcm.create_project(f"stats-{workspace}", workspace=workspace)
    chat = pcm.create_chat(project.project_id, title="hello")
    now = datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    chat.user_turn_timings["0"] = {"sent_at": now}
    chat.user_turn_timings["1"] = {"sent_at": now}
    chat.user_turn_unattended["1"] = True
    chat.user_turn_count = 2
    return project, chat


def test_snapshot_sources_keeps_typed_turns_of_the_workspace(tmp_path: Path) -> None:
    config, pcm = _engine(tmp_path, ("work", "home"))
    project, chat = _typed_chat(pcm, "work")
    _typed_chat(pcm, "home")
    sources = usage_stats.snapshot_sources(config, pcm, "work")
    assert [c.chat_id for c in sources.chats] == [chat.chat_id]
    assert sources.chats[0].person is True
    assert len(sources.chats[0].person_sent_at) == 1
    assert sources.project_names == {project.project_id: project.name}


def test_automation_turns_contribute_to_workspace_usage(tmp_path: Path) -> None:
    config, pcm = _engine(tmp_path, ("work", "home"))
    project = pcm.create_project("work project", workspace="work")
    chat = pcm.create_chat(project.project_id, title="routine")
    chat.created_at = "2026-11-09T08:00:00Z"
    chat.schedule_id = "sched-123"
    for index, origin in enumerate(("schedule", "loop", "webhook", "retry", "background_run")):
        chat.user_turn_timings[str(index)] = {"sent_at": f"2026-11-09T{9 + index:02}:00:00Z"}
        chat.user_turn_origin[str(index)] = origin
        chat.user_turn_unattended[str(index)] = True
    foreign = pcm.create_project("foreign", workspace="home")
    pcm.create_chat(foreign.project_id, title="foreign")

    sources = usage_stats.snapshot_sources(config, pcm, "work")
    result = compute_usage_stats(sources, 7, now=NOW, tz=UTC)
    assert result["totals"]["chats_opened"] == 1
    assert result["totals"]["messages_sent"] == 3
    assert result["today"]["projects_worked_on"] == 1
    assert result["daily_messages"][-1]["count"] == 3
    assert sum(result["hours"]) == 3
    assert result["projects"] == [{"project_id": project.project_id, "name": project.name, "messages": 3}]


@pytest.mark.parametrize("origin", ["schedule", "loop", "webhook", "background_run", "retry"])
async def test_stats_reads_origins_written_by_real_turn_admission(tmp_path: Path, origin: str) -> None:
    from tests.test_turn_origin import _run_turn

    config, pcm = _engine(tmp_path)
    project = pcm.create_project("admission", workspace="work")
    chat = pcm.create_chat(project.project_id, title=origin)
    await _run_turn(pcm, chat, "input", origin=origin, unattended=origin != "webhook")
    facts = usage_stats.snapshot_sources(config, pcm, "work").chats[0]
    assert len(facts.person_sent_at) == (1 if origin in {"schedule", "loop", "webhook"} else 0)


async def test_real_automation_dispatches_feed_workspace_stats(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from ciao.schedules import ScheduleEntry
    from ciao.webhook_dispatch import dispatch_receipt
    from ciao.webhooks import WebhookReceiver, WebhookStore, _RateWindow
    from tests.test_turn_origin import _result

    monkeypatch.setattr("ciao.web.chat_service._now_iso", lambda: "2026-11-09T12:00:00Z")
    monkeypatch.setattr("ciao.web.chat_service._activity_iso", lambda: "2026-11-09T12:00:00.123456Z")
    config, pcm = _engine(tmp_path, ("work", "home"))
    project = pcm.create_project("automation", workspace="work")

    async def provider(chat_id, prompt, images=None, **kwargs):
        yield _result(pcm.get_chat(chat_id))

    pcm.stream_chat = provider  # type: ignore[method-assign]
    entry = ScheduleEntry(
        schedule_id="sched-stats", daily_time_utc="08:00", prompt="brief",
        chat_id=0, created_at=datetime.now(UTC).isoformat(), frequency="daily",
        web_project_id=project.project_id, workspace="work", archive_policy="manual",
    )
    scheduled = await pcm.dispatch_schedule(entry, entry.prompt, "opus", "auto", "claude")
    scheduled_id = scheduled["chat_id"]
    assert scheduled["status"] == "ok"

    loop = ScheduleEntry(
        schedule_id="loop-stats", daily_time_utc="", prompt="continue",
        chat_id=0, created_at=datetime.now(UTC).isoformat(), frequency="interval",
        web_chat_id=scheduled_id, owner_chat_id=scheduled_id, workspace="work",
        expires_at=(datetime.now(UTC) + timedelta(hours=1)).isoformat(), max_runs=3,
    )
    loop_result = await pcm.dispatch_schedule(loop, loop.prompt, "opus", "auto", "claude")
    assert loop_result["chat_id"] == scheduled_id

    store = WebhookStore(tmp_path / "webhooks.json")
    trigger, _ = store.create(name="event", workspace="work", project_id=project.project_id,
                              instructions="Handle the event.")
    store.update(trigger.trigger_id, expected_revision=trigger.revision, enabled=True)
    trigger = store.get(trigger.trigger_id)
    receiver = WebhookReceiver(store.path, window=_RateWindow(limit=100, window_seconds=60))
    receipt = receiver.receive(trigger, idempotency_key="one", body=b'{"text":"event"}').id
    launched = await dispatch_receipt(receiver, store, pcm, receipt)
    replayed = await dispatch_receipt(receiver, store, pcm, receipt)
    assert launched is not None and launched.status == "launched"
    assert replayed is not None and replayed.status == "launched"

    now = datetime(2026, 11, 9, 13, tzinfo=UTC)
    work = compute_usage_stats(usage_stats.snapshot_sources(config, pcm, "work"), "today", now=now, tz=UTC)
    home = compute_usage_stats(usage_stats.snapshot_sources(config, pcm, "home"), "today", now=now, tz=UTC)
    assert work["totals"]["chats_opened"] == 2
    assert work["totals"]["messages_sent"] == 3
    assert home["totals"]["chats_opened"] == home["totals"]["messages_sent"] == 0


def _client(config: CiaoConfig, pcm: ProjectChatManager):
    serializer = URLSafeTimedSerializer("test-secret")
    app = Starlette(
        routes=[Route("/api/stats", usage_stats_endpoint, methods=["GET"])],
        middleware=[Middleware(AuthMiddleware, serializer=serializer)],
    )
    app.state.serializer = serializer
    app.state.config = config
    app.state.project_chat_manager = pcm
    client = TestClient(app, base_url="https://ciao.example")
    return client, {SESSION_COOKIE: serializer.dumps({"user": "owner"})}


def test_stats_route_validates_workspace_and_range(tmp_path: Path) -> None:
    config, pcm = _engine(tmp_path)
    client, cookies = _client(config, pcm)
    assert client.get("/api/stats", cookies=cookies).status_code == 400
    assert client.get("/api/stats?workspace=nope", cookies=cookies).status_code == 400
    assert client.get("/api/stats?workspace=work&range=14", cookies=cookies).status_code == 400
    assert client.get("/api/stats?workspace=work&range=today", cookies=cookies).json()["range_days"] == 1
    assert client.get("/api/stats?workspace=work&range=yesterday", cookies=cookies).json()["range_days"] == 1


def test_stats_route_returns_the_contract(tmp_path: Path) -> None:
    config, pcm = _engine(tmp_path)
    _typed_chat(pcm, "work")
    client, cookies = _client(config, pcm)
    response = client.get("/api/stats?workspace=work&range=7", cookies=cookies)
    assert response.status_code == 200
    data = response.json()
    assert set(data) == CONTRACT_KEYS | {"managed_notes"}
    assert data["managed_notes"] == {"user": None}
    assert data["workspace"] == "work"
    assert data["range_days"] == 7
    assert data["totals"]["messages_sent"] == 1
    assert data["totals"]["chats_opened"] == 1
    assert data["today"]["messages_sent"] == 1
    assert data["today"]["tasks_created"] == data["today"]["avg_tasks_created_30d"] == 0
    assert len(data["daily_messages"]) == 364 and len(data["hours"]) == 24
    assert client.get("/api/stats?workspace=work", cookies=cookies).json()["range_days"] == 30


def _principal(workspace: str, chat_id: str, project_id: str) -> AgentPrincipal:
    return AgentPrincipal(token_id="t", chat_id=chat_id, project_id=project_id,
                          workspace=workspace, provider="claude")


async def test_plane_usage_stats_is_scoped_to_the_callers_workspace(tmp_path: Path) -> None:
    config, pcm = _engine(tmp_path, ("work", "home"))
    plane = CiaoControlPlane(config, project_chat_manager=pcm, schedule_manager=SimpleNamespace())
    work_project, work_chat = _typed_chat(pcm, "work")
    home_project = pcm.create_project("stats-home", workspace="home")
    home_chat = pcm.create_chat(home_project.project_id, title="quiet")
    work = await plane.usage_stats(_principal("work", work_chat.chat_id, work_project.project_id), range_days=7)
    home = await plane.usage_stats(_principal("home", home_chat.chat_id, home_project.project_id), range_days=7)
    assert work["ok"] is True and work["data"]["totals"]["messages_sent"] == 1
    assert home["ok"] is True and home["data"]["totals"]["messages_sent"] == 0
    # An agent gets the days it asked for, not the heatmap's year.
    assert [day["count"] for day in work["data"]["daily_messages"]] == [0] * 6 + [1]
    with pytest.raises(ControlPlaneError):
        await plane.usage_stats(_principal("work", work_chat.chat_id, work_project.project_id), range_days=14)


def test_usage_stats_operation_is_a_read() -> None:
    assert mcp_server.OPERATIONS_BY_NAME["usage_stats"].annotations == mcp_server._READ


# ── R2 review fixes ──────────────────────────────────────────────────────


def test_compute_does_not_cache_days_collected_with_a_read_failure(tmp_path: Path) -> None:
    sources = _sources(tmp_path, (_chat(tmp_path, sent=("2026-11-08T10:00:00Z",)),))
    queue = sources.job_runs_path
    queue.mkdir(parents=True)  # a directory: read_text raises IsADirectoryError
    compute_usage_stats(sources, 7, now=NOW, tz=UTC)
    assert not [key for key in usage_stats._DAY_CACHE if key[0] == "work"]

    queue.rmdir()
    out = compute_usage_stats(sources, 7, now=NOW, tz=UTC)
    assert [d["count"] for d in out["daily_messages"][-2:]] == [1, 0]
    assert ("work", TODAY - timedelta(days=1)) in usage_stats._DAY_CACHE
    assert ("work", TODAY - timedelta(days=181)) in usage_stats._DAY_CACHE


def test_corrupt_store_content_is_cached_as_read(tmp_path: Path) -> None:
    # Undecodable bytes are permanent: retrying every request would rescan forever.
    sources = _sources(tmp_path)
    queue = sources.job_runs_path
    queue.parent.mkdir(parents=True, exist_ok=True)
    queue.write_bytes(b"\xff\xfe\xfa not utf-8")
    compute_usage_stats(sources, 7, now=NOW, tz=UTC)
    assert ("work", TODAY - timedelta(days=1)) in usage_stats._DAY_CACHE


@pytest.mark.parametrize(("code", "cached"), [("read_failed", False), ("invalid_task", True)])
def test_task_board_errors_cache_only_permanent_failures(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, code: str, cached: bool
) -> None:
    def broken_list(self: object) -> object:
        raise TaskBoardError(code, "x")

    monkeypatch.setattr(usage_stats.TaskBoardStore, "list", broken_list)
    compute_usage_stats(_sources(tmp_path), 7, now=NOW, tz=UTC)
    assert (("work", TODAY - timedelta(days=1)) in usage_stats._DAY_CACHE) is cached


def test_missing_store_files_are_not_failures(tmp_path: Path) -> None:
    compute_usage_stats(_sources(tmp_path), 7, now=NOW, tz=UTC)
    assert ("work", TODAY - timedelta(days=1)) in usage_stats._DAY_CACHE
    assert ("work", TODAY - timedelta(days=181)) in usage_stats._DAY_CACHE


def test_snapshot_sources_excludes_automation_helper_system_and_origin_turns(tmp_path: Path) -> None:
    config, pcm = _engine(tmp_path)
    project = pcm.create_project("stats-work", workspace="work")
    normal = pcm.create_chat(project.project_id, title="hello")
    sent = "2026-11-09T10:00:00Z"
    normal.user_turn_timings.update({"0": {"sent_at": sent}, "1": {"sent_at": sent},
                                     "2": {"sent_at": sent}})
    normal.user_turn_origin["1"] = "retry"
    normal.user_turn_unattended["2"] = True
    others = []
    scheduled = pcm.create_chat(project.project_id, title="scheduled")
    scheduled.schedule_id = "s1"
    scheduled.user_turn_timings["0"] = {"sent_at": sent}
    scheduled.user_turn_origin["0"] = "schedule"
    for kind in ("memory_pass",):
        helper_chat = pcm.create_chat(project.project_id, title=kind)
        helper_chat.helper = {"kind": kind}
        others.append(helper_chat)
    system = pcm.create_project("Claude Code CLI", workspace="work")
    others.append(pcm.create_chat(system.project_id, title="system"))
    for chat in others:
        chat.user_turn_timings["0"] = {"sent_at": sent}

    sources = usage_stats.snapshot_sources(config, pcm, "work")
    by_id = {c.chat_id: c for c in sources.chats}
    assert by_id[normal.chat_id].person is True
    assert len(by_id[normal.chat_id].person_sent_at) == 1
    assert by_id[scheduled.chat_id].person is True
    assert by_id[scheduled.chat_id].person_sent_at == (sent,)
    for chat in others:
        assert by_id[chat.chat_id].person is False
        assert by_id[chat.chat_id].person_sent_at == ()
    assert system.project_id not in sources.project_names


def test_engine_helper_kinds_mirror_the_control_plane() -> None:
    assert set(usage_stats._ENGINE_HELPER_KINDS) == set(CiaoControlPlane._ENGINE_HELPER_KINDS)


def test_turn_events_include_non_person_chats(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(transcripts_mod, "_now_iso", lambda: "2026-11-05T10:00:00Z")
    store = TranscriptStore(tmp_path / ".runtime", tmp_path / "Chats")
    request = AgentRequest(prompt="hi", model="opus", mode="auto")
    store.record_turn(request, ctx=ChatContext.for_web("h1"), response_text="yo",
                      effective_model="claude-sonnet-4", session_id="s1",
                      usage={"inputTokens": "7", "outputTokens": "3"}, quota={}, input_kind="text")
    chat = _chat(tmp_path, "h1", person=False)
    events = collect_events(_sources(tmp_path, (chat,)), *WINDOW)
    assert [(e.kind, e.tokens) for e in events] == [("turn", 10)]


def test_bucket_events_across_dst_change_uses_local_midnight() -> None:
    events = [
        Event("message", datetime(2026, 10, 24, 22, 0, tzinfo=UTC), project_id="p1"),  # 00:00 CEST 25 Oct
        Event("message", datetime(2026, 10, 25, 22, 59, tzinfo=UTC), project_id="p1"),  # 23:59 CET 25 Oct
        Event("message", datetime(2026, 10, 25, 23, 0, tzinfo=UTC), project_id="p1"),  # 00:00 26 Oct
        Event("message", datetime(2026, 10, 25, 0, 30, tzinfo=UTC), project_id="p1"),  # 02:30 CEST 25 Oct
    ]
    buckets = bucket_events(events, ZoneInfo("Europe/Zurich"))
    assert buckets[date(2026, 10, 25)].messages_sent == 3
    assert buckets[date(2026, 10, 26)].messages_sent == 1
    assert buckets[date(2026, 10, 25)].hours[2] == 1


def test_compute_365_previous_window_spans_exactly_730_days(tmp_path: Path) -> None:
    def at(days_ago: int) -> str:
        return f"{(TODAY - timedelta(days=days_ago)).isoformat()}T12:00:00Z"

    chat = _chat(tmp_path, sent=(at(364), at(365), at(729), at(730)))
    out = compute_usage_stats(_sources(tmp_path, (chat,)), 365, now=NOW, tz=UTC)
    assert out["totals"]["messages_sent"] == 1
    assert out["previous"]["messages_sent"] == 2


def test_collect_window_is_start_inclusive_end_exclusive(tmp_path: Path) -> None:
    start, end = WINDOW
    chat = _chat(tmp_path, sent=("2026-11-01T00:00:00Z", "2026-11-10T00:00:00Z",
                                 "2026-10-31T23:59:59Z"))
    events = collect_events(_sources(tmp_path, (chat,)), start, end)
    assert [e.at for e in events if e.kind == "message"] == [start]


def test_compute_rollover_freezes_yesterday_with_its_final_count(tmp_path: Path) -> None:
    day = TODAY - timedelta(days=1)
    today_noon = datetime(day.year, day.month, day.day, 12, tzinfo=UTC)
    next_noon = today_noon + timedelta(days=1)

    def day_count(out: dict) -> int:
        return {row["date"]: row["count"] for row in out["daily_messages"]}[day.isoformat()]

    chat = _chat(tmp_path, sent=(f"{day}T09:00:00Z",))
    out = compute_usage_stats(_sources(tmp_path, (chat,)), 7, now=today_noon, tz=UTC)
    assert day_count(out) == 1

    chat = _chat(tmp_path, sent=(f"{day}T09:00:00Z", f"{day}T10:00:00Z"))
    out = compute_usage_stats(_sources(tmp_path, (chat,)), 7, now=next_noon, tz=UTC)
    assert day_count(out) == 2

    chat = _chat(tmp_path, sent=(f"{day}T09:00:00Z", f"{day}T10:00:00Z", f"{day}T11:00:00Z"))
    out = compute_usage_stats(_sources(tmp_path, (chat,)), 7, now=next_noon, tz=UTC)
    assert day_count(out) == 2
