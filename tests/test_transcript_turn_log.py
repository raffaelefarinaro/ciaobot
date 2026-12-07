"""Live transcripts as a base JSON plus an append-only turn log (constant-time turns)."""

from __future__ import annotations

import asyncio
import json
import os
import random
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest

from ciao import transcripts as transcripts_module
from ciao.config import CiaoConfig
from ciao.models import AgentRequest, ChatContext
from ciao.sessions import StateStore
from ciao.transcripts import (
    TranscriptStore,
    live_transcript_files,
    parse_archive_turns,
    read_transcript_file,
    turn_log_path,
)
from ciao.web.project_chats import ProjectChatManager

CTX = ChatContext(chat_id=1)


def _store(tmp_path: Path) -> TranscriptStore:
    return TranscriptStore(tmp_path / ".runtime", tmp_path / "archives")


def _record(store: TranscriptStore, prompt: str, *, ctx: ChatContext = CTX, provider: str = "claude",
            label: str = "") -> None:
    request = AgentRequest(prompt=prompt, model="sonnet", mode="bypass", resume_session=None, images=[])
    store.record_turn(
        request, ctx=ctx, response_text=f"reply to {prompt}", effective_model="sonnet",
        session_id="session", usage={"input_tokens": "2"}, quota={}, input_kind="text",
        provider=provider, context_label=label,
    )


def _prompts(transcript: dict) -> list[str]:
    return [turn["prompt"] for turn in transcript.get("turns", [])]


def _legacy_base(store: TranscriptStore, prompts: list[str], ctx: ChatContext = CTX) -> Path:
    """A transcript exactly as 1.x/2.0 wrote it: one JSON document, no turn ids."""
    path = store.current_path(ctx)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "provider": "claude", "started_at": "2026-01-01T00:00:00+00:00", "selected_model": "opus",
        "session_id": "old", "context_key": ctx.key, "context_label": "Old chat",
        "turns": [{"timestamp": "2026-01-01T00:00:00+00:00", "prompt": p, "response": f"old {p}",
                   "usage": {"input_tokens": "1"}, "effective_model": "opus"} for p in prompts],
    }, indent=2, sort_keys=True), encoding="utf-8")
    return path


def test_a_turn_appends_to_the_log_and_leaves_the_base_alone(tmp_path: Path) -> None:
    store = _store(tmp_path)
    base = _legacy_base(store, ["one", "two"])
    before = base.read_bytes()

    _record(store, "three")

    assert base.read_bytes() == before
    log = turn_log_path(base)
    assert log.name == "claude.turns.jsonl" and len(log.read_bytes().splitlines()) == 1
    transcript = store._load_current(CTX)
    assert _prompts(transcript) == ["one", "two", "three"]
    # The base's own header survives; the new turn updates what a rewrite updated.
    assert transcript["context_label"] == "Old chat"
    assert transcript["started_at"] == "2026-01-01T00:00:00+00:00"
    assert transcript["session_id"] == "session" and transcript["selected_model"] == "sonnet"


def test_an_old_format_transcript_round_trips_unchanged(tmp_path: Path) -> None:
    store = _store(tmp_path)
    base = _legacy_base(store, ["one", "two"])
    legacy = json.loads(base.read_text(encoding="utf-8"))

    assert store._load_current(CTX) == legacy
    assert store.peek_turn_count(CTX) == 2
    store.compact(CTX)  # nothing pending: the file is not rewritten
    assert json.loads(base.read_text(encoding="utf-8")) == legacy


@pytest.mark.parametrize("bad", ["base", "log"])
@pytest.mark.parametrize("operation", ["compact", "archive"])
def test_corruption_never_consumes_transcript_files(tmp_path: Path, bad: str, operation: str) -> None:
    store = _store(tmp_path)
    base = _legacy_base(store, ["old"])
    _record(store, "new")
    log = turn_log_path(base)
    with (base if bad == "base" else log).open("ab") as handle:
        handle.write(b"broken\n")
    before = [path.read_bytes() for path in (base, log)]
    with pytest.raises(ValueError):
        if operation == "compact":
            store.compact(CTX)
        else:
            store.archive_session(ctx=CTX, active_model="", last_effective_model="", session_id="")
    assert before == [path.read_bytes() for path in (base, log)]


def test_first_record_preserves_flat_v1(tmp_path: Path) -> None:
    ctx = ChatContext.for_web("default")
    store = _store(tmp_path)
    base = _legacy_base(store, ["flat"], ctx)
    flat = base.parent.parent / base.name
    base.rename(flat)
    _record(store, "first", ctx=ctx)
    store.compact(ctx)
    assert _prompts(_store(tmp_path)._load_current(ctx)) == ["flat", "first"]
    assert not flat.exists()


def test_v1_collision_preserves_both_histories(tmp_path: Path) -> None:
    store = _store(tmp_path)
    ctx = ChatContext.for_web("default")
    base = _legacy_base(store, ["current"], ctx)
    flat = base.parent.parent / base.name
    flat.write_bytes(base.read_bytes().replace(b"current", b"old"))
    original = flat.read_bytes()
    _record(store, "next", ctx=ctx)
    store.compact(ctx)
    assert flat.read_bytes() == original
    assert _prompts(_store(tmp_path)._load_current(ctx)) == ["current", "next"]


def test_fold_refuses_linked_transcripts_root(tmp_path: Path) -> None:
    victim = _store(tmp_path / "other")
    base = _legacy_base(victim, ["old"])
    _record(victim, "pending")
    log = turn_log_path(base)
    before = (base.read_bytes(), log.read_bytes())
    store = _store(tmp_path)
    root = tmp_path / ".runtime" / "transcripts"
    root.parent.mkdir()
    root.symlink_to(base.parent.parent, target_is_directory=True)
    with pytest.raises(OSError):
        store.compact_all()
    assert (base.read_bytes(), log.read_bytes()) == before


def test_fold_remains_in_open_directory_after_name_swap(tmp_path, monkeypatch) -> None:
    store = _store(tmp_path)
    _record(store, "ours")
    outside = _store(tmp_path / "other")
    base = _legacy_base(outside, ["outside"])
    _record(outside, "pending outside")
    log = turn_log_path(base)
    before = (base.read_bytes(), log.read_bytes())
    chat = store.current_path(CTX).parent
    moved = tmp_path / "moved"
    compact = store._compact_open

    def swap(path, fd):
        chat.rename(moved)
        chat.symlink_to(base.parent, target_is_directory=True)
        compact(path, fd)

    monkeypatch.setattr(store, "_compact_open", swap)
    assert store.compact_all() == 1
    assert _prompts(json.loads((moved / base.name).read_bytes())) == ["ours"]
    assert (base.read_bytes(), log.read_bytes()) == before


def test_interrupted_v1_link_does_not_resurrect_deleted_history(tmp_path: Path) -> None:
    ctx = ChatContext.for_web("default")
    store = _store(tmp_path)
    base = _legacy_base(store, ["legacy"], ctx)
    flat = base.parent.parent / base.name
    os.link(base, flat)  # process died before unlinking the old name
    _record(store, "next", ctx=ctx)
    store.delete_current(ctx)
    assert not _store(tmp_path)._load_current(ctx)
    assert not flat.exists()


@pytest.mark.parametrize("operation", ["append", "archive"])
def test_directory_sync_is_retried_before_committing(tmp_path, monkeypatch, operation):
    store = _store(tmp_path)
    if operation == "archive":
        _record(store, "original")
    parent = (tmp_path / ".runtime" / "transcripts" if operation == "append"
              else store.archive_dir(CTX).parent)
    original_sync = transcripts_module._sync_directory
    attempts = []

    def fail_once(path):
        if path == parent or (isinstance(path, int) and parent.exists()
                              and os.path.samestat(os.fstat(path), parent.stat())):
            attempts.append(True)
            if len(attempts) == 1:
                raise OSError("directory sync failed")
        original_sync(path)

    monkeypatch.setattr(transcripts_module, "_sync_directory", fail_once)

    def run():
        if operation == "append":
            _record(store, "new")
        else:
            store.archive_session(ctx=CTX, active_model="", last_effective_model="", session_id="")

    with pytest.raises(OSError, match="directory sync failed"):
        run()
    if operation == "archive":
        assert _prompts(store._load_current(CTX)) == ["original"]
    run()
    assert len(attempts) >= 2


def test_private_log_and_base_and_symlink_refusal(tmp_path: Path) -> None:
    store = _store(tmp_path)
    base = _legacy_base(store, ["old"])
    base.chmod(0o600)
    old_mask = os.umask(0o022)
    try:
        _record(store, "private")
        log = turn_log_path(base)
        assert log.stat().st_mode & 0o777 == 0o600
        store.compact(CTX)
        assert base.stat().st_mode & 0o777 == 0o600
        original = base.read_bytes()
        log.symlink_to(base)
        with pytest.raises(OSError):
            _record(store, "refused")
        with pytest.raises(OSError):
            store.compact(CTX)
        assert base.read_bytes() == original and log.is_symlink()
    finally:
        os.umask(old_mask)


def test_archive_retry_resyncs_entire_agent_chain_before_deleting_source(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    agent = workspace / "work"
    agent.mkdir(parents=True)
    store = TranscriptStore(workspace / ".runtime", workspace / "Logs" / "Chats")
    store.set_archive_root_resolver(lambda _: agent / "Logs" / "Chats")
    _record(store, "only copy")
    original_fsync = os.fsync
    agent_syncs = []

    def fsync(fd):
        if os.path.samestat(os.fstat(fd), agent.stat()):
            agent_syncs.append(True)
            if len(agent_syncs) == 1:
                raise OSError("agent fsync failed after mkdir Logs")
        original_fsync(fd)

    monkeypatch.setattr(os, "fsync", fsync)
    archive_args = dict(ctx=CTX, active_model="", last_effective_model="", session_id="")
    with pytest.raises(OSError, match="agent fsync failed"):
        store.archive_session(**archive_args)
    assert (agent / "Logs").is_dir()
    assert _prompts(store._load_current(CTX)) == ["only copy"]
    # New store: recovery must not depend on any in-memory failed-sync record.
    store = TranscriptStore(workspace / ".runtime", workspace / "Logs" / "Chats")
    store.set_archive_root_resolver(lambda _: agent / "Logs" / "Chats")
    original_delete = store._delete_open

    def delete(path, fd):
        assert len(agent_syncs) == 2
        original_delete(path, fd)

    monkeypatch.setattr(store, "_delete_open", delete)
    archive = store.archive_session(**archive_args)
    assert [turn["user"] for turn in parse_archive_turns(archive.read_text())] == ["only copy"]
    assert not store.has_current(CTX)


def test_fold_keeps_log_until_base_rename_is_synced(tmp_path: Path, monkeypatch) -> None:
    store = _store(tmp_path)
    base = _legacy_base(store, ["old"])
    log = turn_log_path(base)
    original_sync = transcripts_module._sync_directory
    observations = []

    def observe(path):
        observations.append((log.exists(), _prompts(json.loads(base.read_bytes()))))
        original_sync(path)

    monkeypatch.setattr(transcripts_module, "_sync_directory", observe)
    _record(store, "new")
    assert observations[-1] == (True, ["old"])

    def fail_after_replace(path):
        observe(path)
        raise OSError("injected fsync error")

    saved = log.read_bytes()
    monkeypatch.setattr(transcripts_module, "_sync_directory", fail_after_replace)
    with pytest.raises(OSError, match="do not downgrade"):
        store.compact_all()
    assert log.read_bytes() == saved
    assert observations[-1] == (True, ["old", "new"])
    monkeypatch.setattr(transcripts_module, "_sync_directory", observe)
    assert _store(tmp_path).compact_all() == 1
    assert observations[-2:] == [(True, ["old", "new"]), (False, ["old", "new"])]


@pytest.mark.parametrize("operation", ["compact", "archive"])
@pytest.mark.parametrize("part", ["base", "log"])
def test_unreadable_source_is_never_consumed(tmp_path, monkeypatch, part, operation):
    store = _store(tmp_path)
    base = _legacy_base(store, ["old"])
    _record(store, "new")
    log = turn_log_path(base)
    original = [p.read_bytes() for p in (base, log)]
    read = transcripts_module._read_transcript_part

    def fail(path, fd=None):
        if path == (base if part == "base" else log):
            raise PermissionError("injected")
        return read(path, fd)

    monkeypatch.setattr(transcripts_module, "_read_transcript_part", fail)
    with pytest.raises(PermissionError):
        if operation == "compact":
            store.compact(CTX)
        else:
            store.archive_session(ctx=CTX, active_model="", last_effective_model="", session_id="")
    assert [p.read_bytes() for p in (base, log)] == original


def test_first_turn_builds_the_header_and_a_real_title_replaces_the_placeholder(tmp_path: Path) -> None:
    store = _store(tmp_path)
    _record(store, "first", label="New Chat")
    _record(store, "second", label="Real title")
    _record(store, "third", label="Later title")

    transcript = store._load_current(CTX)
    assert transcript["provider"] == "claude" and transcript["context_key"] == CTX.key
    assert transcript["context_label"] == "Real title"
    assert _prompts(transcript) == ["first", "second", "third"]
    assert not store.current_path(CTX).exists() and store.has_current(CTX)


def test_every_reader_sees_base_plus_log(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    store = _store(tmp_path)
    _legacy_base(store, ["old"])
    _record(store, "new")
    base = store.current_path(CTX)

    assert [row["content"] for row in store.current_messages(CTX) if row["role"] == "user"] == ["old", "new"]
    assert store.peek_turn_count(CTX) == 2
    assert [(key, provider, _prompts(data)) for key, provider, data in store.all_current_transcripts()] == [
        (CTX.key, "claude", ["old", "new"])
    ]
    assert live_transcript_files(base.parent) == [base]
    assert _prompts(read_transcript_file(base)) == ["old", "new"]

    from evals import task_eval

    assert task_eval._transcripts(tmp_path / ".runtime") == [base]
    assert [t["prompt"] for t in task_eval._read_transcript(base)] == ["old", "new"]

    from ciao import usage_stats

    now = datetime.now(UTC)
    chat = SimpleNamespace(live_transcript_dir=base.parent, archive_dirs=[])
    sources = SimpleNamespace(chats=[chat])
    read = transcripts_module._read_transcript_part

    def read_then_fold(path, fd=None):
        raw = read(path, fd)
        if path == turn_log_path(base):
            monkeypatch.setattr(transcripts_module, "_read_transcript_part", read)
            store.compact(CTX)
        return raw

    monkeypatch.setattr(transcripts_module, "_read_transcript_part", read_then_fold)
    events = usage_stats._turn_events(sources, now - timedelta(days=3650), now + timedelta(days=1))
    assert len(events) == 2

    archive = store.archive_session(ctx=CTX, active_model="sonnet", last_effective_model="sonnet",
                                    session_id="session")
    assert archive is not None
    assert [t["user"] for t in parse_archive_turns(archive.read_text(encoding="utf-8"))] == ["old", "new"]
    assert not store.has_current(CTX) and not turn_log_path(base).exists()


def test_a_log_only_transcript_is_found_by_listing_and_search(tmp_path: Path, monkeypatch) -> None:
    from ciao.web import transcript_service
    from ciao.web.transcript_service import search_workspace_chats

    store = _store(tmp_path)
    ctx = ChatContext.for_web("one")
    _record(store, "the needle is here", ctx=ctx)
    base = store.current_path(ctx)
    assert not base.exists()

    chat = SimpleNamespace(chat_id="one", project_id="p", provider="claude", archived=False, archive_path="",
                           helper={}, title="Saved", created_at="2026-01-01", last_activity_at="2026-01-02")
    project = SimpleNamespace(workspace="work", kind="", is_system=False, is_auto=False, name="Project")
    config = SimpleNamespace(
        workspace_root=tmp_path, vault_root=tmp_path / "vault", logs_root=tmp_path / "Logs",
        workspace=lambda name: SimpleNamespace(vault_root="vault/work"),
        workspace_vault_root=lambda name: tmp_path / "vault" / name,
        agent_root=lambda name: tmp_path / name, chats_root=lambda name: tmp_path / "Logs" / "Chats",
    )
    manager = SimpleNamespace(_chats={"one": chat}, _projects={"p": project}, _config=config,
                              _transcripts=store, workspace_scope=lambda workspace: ({"p"}, {"one"}),
                              _parse_transcript_messages=lambda _text: [])

    read = transcript_service._read_search_file

    def fold_after_first_read(path, limit):
        raw = read(path, limit)
        monkeypatch.setattr(transcript_service, "_read_search_file", read)
        store.compact(ctx)
        return raw

    monkeypatch.setattr(transcript_service, "_read_search_file", fold_after_first_read)
    result = search_workspace_chats(manager, "work", "needle", None)

    assert [item["chat_id"] for item in result["items"]] == ["one"]
    assert "needle" in result["items"][0]["snippet"]


def test_a_torn_last_record_is_ignored_and_the_next_turn_starts_clean(tmp_path: Path) -> None:
    store = _store(tmp_path)
    _record(store, "one")
    log = turn_log_path(store.current_path(CTX))
    with log.open("ab") as handle:
        handle.write(b'{"id": "torn", "turn": {"prompt": "half')  # crash mid-append

    assert _prompts(store._load_current(CTX)) == ["one"]
    _record(store, "two")
    assert _prompts(store._load_current(CTX)) == ["one", "two"]


def test_compaction_equals_base_plus_log_and_a_crash_before_unlink_duplicates_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = _store(tmp_path)
    _legacy_base(store, ["a", "b"])
    for prompt in ("c", "d", "e"):
        _record(store, prompt)
    base = store.current_path(CTX)
    merged = store._load_current(CTX)
    log_bytes = turn_log_path(base).read_bytes()

    store.compact(CTX)

    assert not turn_log_path(base).exists()
    assert json.loads(base.read_text(encoding="utf-8")) == merged
    # A crash between the base replace and the log unlink leaves the old log
    # behind: every record in it is already in the base by id.
    turn_log_path(base).write_bytes(log_bytes)
    assert store._load_current(CTX) == merged


def test_the_log_is_compacted_once_it_outgrows_the_base(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(transcripts_module, "TURN_LOG_COMPACT_MIN_BYTES", 1)
    store = _store(tmp_path)
    _legacy_base(store, ["old"])
    base = store.current_path(CTX)
    compactions = 0
    for index in range(40):
        _record(store, f"turn {index}")
        if not turn_log_path(base).exists():
            compactions += 1
    assert 0 < compactions < 40
    assert _prompts(store._load_current(CTX)) == ["old", *[f"turn {i}" for i in range(40)]]


def test_an_older_engine_reads_the_base_and_its_rewrite_loses_no_logged_turn(tmp_path: Path) -> None:
    store = _store(tmp_path)
    _record(store, "one")
    _record(store, "two")
    store.compact_all()  # engine shutdown
    base = store.current_path(CTX)
    # What a 2.0 engine sees after a clean shutdown: every turn, in the base.
    assert _prompts(json.loads(base.read_text(encoding="utf-8"))) == ["one", "two"]

    _record(store, "three")  # the new engine crashes before compacting this
    old = json.loads(base.read_text(encoding="utf-8"))
    old["turns"].append({"prompt": "written by 2.0", "response": "r"})  # 2.0's full rewrite
    base.write_text(json.dumps(old, indent=2, sort_keys=True), encoding="utf-8")

    assert _prompts(store._load_current(CTX)) == ["one", "two", "written by 2.0", "three"]


def test_partial_turn_recovery_is_idempotent_through_the_log(tmp_path: Path) -> None:
    store = _store(tmp_path)
    journal = tmp_path / "turn-1.jsonl"
    journal.write_text("{}\n", encoding="utf-8")
    assert store.record_partial_turn(CTX, provider="claude", prompt="p", response_text="r", journal_path=journal)
    journal.write_text("{}\n", encoding="utf-8")
    assert not store.record_partial_turn(CTX, provider="claude", prompt="p", response_text="r",
                                         journal_path=journal)
    assert _prompts(store._load_current(CTX)) == ["p"]


def _manager(tmp_path: Path) -> ProjectChatManager:
    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    config = CiaoConfig(pwa_auth_token="t", workspace_root=tmp_path, state_path=runtime / "state.json",
                        media_root=runtime / "media")
    return ProjectChatManager(config, state_store=StateStore(config.state_path, tmp_path, config.media_root),
                              transcript_store=TranscriptStore(runtime, tmp_path / "transcripts"),
                              path=runtime / "web_projects.json")


def test_fork_handover_and_archive_of_a_chat_with_a_pending_log(tmp_path: Path) -> None:
    from ciao.web.transcript_service import _assemble_chat_messages

    manager = _manager(tmp_path)
    project = manager.create_project("Logs", workspace="work")
    chat = manager.create_chat(project.project_id, title="Pending", provider="claude")
    ctx = ChatContext.for_web(chat.chat_id)
    _legacy_base(manager._transcripts, ["from the base"], ctx=ctx)
    _record(manager._transcripts, "from the log", ctx=ctx)
    assert turn_log_path(manager._transcripts.current_path(ctx)).exists()

    rows = asyncio.run(_assemble_chat_messages(manager, manager._config, chat))
    assert [row["content"] for row in rows if row["role"] == "user"] == ["from the base", "from the log"]

    fork = manager.fork_chat(chat.chat_id, messages=rows, turn_index=1)
    assert [m["content"] for m in fork.handover_messages if m["role"] == "user"] == [
        "from the base", "from the log"
    ]
    handed = manager.handover_chat(chat.chat_id, provider="opencode", model="opencode/big-pickle",
                                   messages=rows)
    assert handed is not None
    assert [m["content"] for m in handed.handover_messages if m["role"] == "user"] == [
        "from the base", "from the log"
    ]

    archive = manager._transcripts.archive_session(ctx=ctx, active_model="sonnet",
                                                   last_effective_model="sonnet", session_id="s")
    assert archive is not None
    assert [t["user"] for t in parse_archive_turns(archive.read_text(encoding="utf-8"))] == [
        "from the base", "from the log"
    ]
    assert not manager._transcripts.has_current(ctx)


@pytest.mark.parametrize("seed", range(25))
def test_random_record_compact_crash_sequences_match_a_simple_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, seed: int,
) -> None:
    rng = random.Random(seed)
    monkeypatch.setattr(transcripts_module, "TURN_LOG_COMPACT_MIN_BYTES", rng.choice([1, 2000, 10**9]))
    store = _store(tmp_path)
    model: list[str] = []
    base = store.current_path(CTX)
    log = turn_log_path(base)
    if rng.random() < 0.5:
        legacy = [f"legacy {i}" for i in range(rng.randint(1, 4))]
        _legacy_base(store, legacy)
        model.extend(legacy)
    for step in range(rng.randint(5, 40)):
        action = rng.random()
        if action < 0.55:
            prompt = f"turn {seed}-{step}"
            _record(store, prompt)
            model.append(prompt)
        elif action < 0.65:
            store.compact(CTX)
        elif action < 0.75 and log.exists() and log.stat().st_size:
            # A crash mid-append: a torn fragment of a record that never committed.
            with log.open("ab") as handle:
                handle.write(b'{"id": "x' + bytes(rng.randint(0, 30)))
        elif action < 0.8 and log.exists():
            # A crash after a compaction's replace, before its unlink.
            saved = log.read_bytes()
            store.compact(CTX)
            log.write_bytes(saved)
        elif action < 0.83:
            store._delete_current(CTX)
            model.clear()
        elif action < 0.9:
            store = _store(tmp_path)  # a restart
        assert _prompts(store._load_current(CTX)) == model, (seed, step)
    store.compact_all()
    assert not log.exists()
    assert _prompts(read_transcript_file(base)) == model
