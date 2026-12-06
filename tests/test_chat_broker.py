"""Chat broker serialization + replay behaviour."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from ciao.models import (
    AssistantTextDelta,
    PermissionRequestEvent,
    ResultEvent,
    SystemStatusEvent,
    ThinkingEvent,
    ToolUseEvent,
)
from ciao.web.chat_broker import (
    ChatStream,
    ChatStreamBroker,
    event_to_json,
)


def test_event_to_json_carries_the_denied_tool_on_a_status() -> None:
    """The schedule dispatcher reads denied_tool off the payload; dropping it here
    would turn a denied approval back into a silent success."""
    payload = event_to_json(SystemStatusEvent(type="system", status="Denied X", denied_tool="execute"))
    assert payload == {"type": "status", "message": "Denied X", "denied_tool": "execute"}
    plain = event_to_json(SystemStatusEvent(type="system", status="Compacted context"))
    assert plain == {"type": "status", "message": "Compacted context"}


def test_dispatch_watch_is_owned_bounded_and_never_replays_into_next_dispatch() -> None:
    broker = ChatStreamBroker()
    watch = broker.watch_dispatch("chat-1")
    assert watch is not None
    assert broker.watch_dispatch("chat-1") is None
    broker.register("chat-2", ChatStream(background=True))
    assert watch.settled

    for index in range(32):
        stream = ChatStream(background=index % 2 == 0)
        broker.register("chat-1", stream)
        stream.finish()
        broker.clear("chat-1", stream)
    assert watch.ambiguous and watch.take() is None
    broker.release_dispatch_watch("chat-1", watch)

    successor = broker.watch_dispatch("chat-1")
    assert successor is not None and successor.settled
    broker.release_dispatch_watch("chat-1", watch)
    assert broker.watch_dispatch("chat-1") is None  # stale release cannot detach the new owner
    broker.register("chat-1", ChatStream(background=True))
    broker.register("chat-1", ChatStream())
    assert successor.ambiguous and successor.take() is None
    broker.release_dispatch_watch("chat-1", successor)


def test_event_to_json_text_delta() -> None:
    assert event_to_json(AssistantTextDelta(type="assistant", text="hi")) == {
        "type": "text_delta",
        "text": "hi",
    }


def test_event_to_json_text_delta_includes_message_phase() -> None:
    assert event_to_json(AssistantTextDelta(
        type="assistant",
        text="Checking now.",
        phase="commentary",
    )) == {
        "type": "text_delta",
        "text": "Checking now.",
        "phase": "commentary",
    }


def test_event_to_json_tool_use_omits_empty_input() -> None:
    assert event_to_json(ToolUseEvent(type="assistant", tool_name="Read")) == {
        "type": "tool_use",
        "tool_name": "Read",
    }


def test_event_to_json_tool_use_includes_input_when_present() -> None:
    payload = event_to_json(
        ToolUseEvent(type="assistant", tool_name="Bash", tool_input="ls")
    )
    assert payload == {"type": "tool_use", "tool_name": "Bash", "tool_input": "ls"}


def test_event_to_json_tool_result_is_its_own_frame() -> None:
    assert event_to_json(ToolUseEvent(
        type="tool_result",
        tool_name="shell",
        tool_use_id="c1",
        tool_input="boom",
        is_error=True,
    )) == {
        "type": "tool_result",
        "tool_name": "shell",
        "tool_use_id": "c1",
        "is_error": True,
        "detail": "boom",
    }


def test_event_to_json_tool_result_omits_absent_fields_and_touches() -> None:
    assert event_to_json(ToolUseEvent(
        type="tool_result",
        tool_name="Write",
        tool_use_id="c2",
        is_error=False,
    )) == {
        "type": "tool_result",
        "tool_name": "Write",
        "tool_use_id": "c2",
    }


def test_event_to_json_tool_use_tags_file_writes() -> None:
    """Write/Edit/MultiEdit/NotebookEdit tool calls carry a `file_touch`
    payload so the PWA can render an inline preview card. Non-mutating tools
    (Read/Grep/Bash) and unrelated tools must not get tagged."""
    payload = event_to_json(
        ToolUseEvent(
            type="assistant",
            tool_name="Write",
            tool_input="memory-vault/personal/Ideas/foo.md",
        )
    )
    assert payload["file_touch"] == {
        "file_path": "memory-vault/personal/Ideas/foo.md",
        "action": "written",
    }

    edit_payload = event_to_json(
        ToolUseEvent(type="assistant", tool_name="Edit", tool_input="/tmp/x.py")
    )
    assert edit_payload["file_touch"] == {
        "file_path": "/tmp/x.py",
        "action": "edited",
    }

    read_payload = event_to_json(
        ToolUseEvent(type="assistant", tool_name="Read", tool_input="/tmp/x.py")
    )
    assert "file_touch" not in read_payload


def test_extract_file_touches_from_bash_creates() -> None:
    """Shell redirects / touch / tee / cp surface as Outputs file chips."""
    from ciao.web.chat_broker import extract_file_touches

    assert extract_file_touches(
        "Bash", {"command": "echo hi > guests.csv", "description": "Create CSV"}
    ) == [{"file_path": "guests.csv", "action": "created"}]
    assert extract_file_touches(
        "Bash", {"command": "touch a.md b.md"}
    ) == [
        {"file_path": "a.md", "action": "created"},
        {"file_path": "b.md", "action": "created"},
    ]
    assert extract_file_touches(
        "Bash", {"command": "cp src/template.csv memory-vault/guests.csv"}
    ) == [{"file_path": "memory-vault/guests.csv", "action": "created"}]
    # A trailing redirection is not the destination argument.
    assert extract_file_touches(
        "Bash", {"command": "cp src/a.md out/b.md 2>/dev/null"}
    ) == [{"file_path": "out/b.md", "action": "created"}]
    assert extract_file_touches(
        "Bash", {"command": "mv a.md b.md > log.txt"}
    ) == [
        {"file_path": "log.txt", "action": "created"},
        {"file_path": "b.md", "action": "created"},
    ]
    assert extract_file_touches("Bash", {"command": "touch x.md 2>/dev/null"}) == [
        {"file_path": "x.md", "action": "created"}
    ]
    # Descriptions alone (live summary without the command) must not invent paths.
    assert extract_file_touches("Bash", "Create the guest CSV") == []
    assert extract_file_touches("Bash", {"command": "ls -la /tmp"}) == []
    # Bare English after `>` must not become a file chip / linkify target.
    assert extract_file_touches("Bash", {"command": "echo hi > There"}) == []
    assert extract_file_touches(
        "Bash", {"command": "echo hi > memory-vault/notes/there.md"}
    ) == [{"file_path": "memory-vault/notes/there.md", "action": "created"}]


def test_extract_file_touches_from_cli_file_surface() -> None:
    """The CLI surface's `ciao file surface <path>` surfaces as the pinned-panel
    `surfaced` touch (the same signal the MCP file_surface tool carried)."""
    from ciao.web.chat_broker import extract_file_touches

    assert extract_file_touches(
        "Bash", {"command": "ciao file surface out/report.md"}
    ) == [{"file_path": "out/report.md", "action": "surfaced"}]
    assert extract_file_touches(
        "Bash", {"command": "; ciao file surface memory-vault/People/Sofia.md"}
    ) == [{"file_path": "memory-vault/People/Sofia.md", "action": "surfaced"}]
    # A newline is a real command boundary too: a later line surfacing a file
    # is a genuine request, while `echo ciao file surface` stays a false hit.
    assert extract_file_touches(
        "Bash", {"command": "echo done\nciao file surface out/report.md"}
    ) == [{"file_path": "out/report.md", "action": "surfaced"}]
    # An explicit `ciao file surface` argument bypasses the shell heuristic, so
    # valid viewable files (.htm etc.) the heuristic would drop still surface.
    assert extract_file_touches(
        "Bash", {"command": "ciao file surface report.htm"}
    ) == [{"file_path": "report.htm", "action": "surfaced"}]
    # `ciao` must sit at a real command position (start or after a separator),
    # never mid-argument: a string that merely contains the words is not an
    # explicit surfacing request and must not auto-pin the panel.
    assert extract_file_touches("Bash", {"command": "echo ciao file surface out/report.md"}) == []
    assert extract_file_touches("Bash", {"command": "file surface memory-vault/People/Sofia.md"}) == []
    assert extract_file_touches("Bash", {"command": "echo file surface out/report.md"}) == []
    # Other `ciao` commands are not surfacing.
    assert extract_file_touches("Bash", {"command": "ciao vault search x"}) == []


def test_event_to_json_prefers_precomputed_file_touches() -> None:
    payload = event_to_json(
        ToolUseEvent(
            type="assistant",
            tool_name="Bash",
            tool_input="Create guest CSV",
            file_touches=[
                {"file_path": "guests.csv", "action": "created"},
                {"file_path": "notes.md", "action": "created"},
            ],
        )
    )
    assert payload["file_touch"] == {
        "file_path": "guests.csv",
        "action": "created",
    }
    assert payload["file_touches"] == [
        {"file_path": "guests.csv", "action": "created"},
        {"file_path": "notes.md", "action": "created"},
    ]


def test_refine_file_touch_actions_marks_new_writes_created(tmp_path) -> None:
    from ciao.web.chat_broker import refine_file_touch_actions

    existing = tmp_path / "old.md"
    existing.write_text("x", encoding="utf-8")
    refined = refine_file_touch_actions(
        [
            {"file_path": "old.md", "action": "written"},
            {"file_path": "new.md", "action": "written"},
            {"file_path": "edited.md", "action": "edited"},
        ],
        workspace_root=tmp_path,
    )
    assert refined == [
        {"file_path": "old.md", "action": "written"},
        {"file_path": "new.md", "action": "created"},
        {"file_path": "edited.md", "action": "edited"},
    ]


def test_file_touch_payloads_use_one_workspace_relative_path(tmp_path) -> None:
    """Absolute writes and relative surfaces for one file must produce the
    same path string, while a failed surface request produces no card."""
    from ciao.web.chat_broker import apply_file_touches_to_payload

    readme = tmp_path / "memory-vault" / "work" / "project" / "README.md"
    readme.parent.mkdir(parents=True)
    readme.write_text("# Project", encoding="utf-8")

    write_payload = {
        "type": "tool_use",
        "tool_name": "Write",
        "file_touch": {"file_path": str(readme), "action": "written"},
    }
    apply_file_touches_to_payload(write_payload, workspace_root=tmp_path)
    assert write_payload["file_touch"] == {
        "file_path": "memory-vault/work/project/README.md",
        "action": "written",
    }

    surface_payload = {
        "type": "tool_use",
        "tool_name": "mcp__ciaobot__file_surface",
        "file_touch": {
            "file_path": "memory-vault/work/project/README.md",
            "action": "surfaced",
        },
    }
    apply_file_touches_to_payload(surface_payload, workspace_root=tmp_path)
    assert surface_payload["file_touch"]["file_path"] == write_payload["file_touch"]["file_path"]

    failed_surface_payload = {
        "type": "tool_use",
        "tool_name": "mcp__ciaobot__file_surface",
        "file_touch": {
            "file_path": "work/project/README.md",
            "action": "surfaced",
        },
    }
    apply_file_touches_to_payload(failed_surface_payload, workspace_root=tmp_path)
    assert "file_touch" not in failed_surface_payload
    assert "file_touches" not in failed_surface_payload

    absolute_surface_payload = {
        "type": "tool_use",
        "tool_name": "mcp__ciaobot__file_surface",
        "file_touch": {"file_path": str(readme), "action": "surfaced"},
    }
    apply_file_touches_to_payload(absolute_surface_payload, workspace_root=tmp_path)
    assert "file_touch" not in absolute_surface_payload


def test_event_to_json_permission_request_includes_request_id() -> None:
    """Client needs ``request_id`` to reply with the matching
    ``permission_response`` — otherwise it can't correlate approvals to
    prompts and late answers could resolve a stale request."""
    payload = event_to_json(
        PermissionRequestEvent(
            type="system",
            message="Allow Bash?",
            tool_name="Bash",
            tool_input="rm -rf /tmp/x",
            request_id="req-123",
        )
    )
    assert payload == {
        "type": "permission_request",
        "tool_name": "Bash",
        "tool_input": "rm -rf /tmp/x",
        "message": "Allow Bash?",
        "request_id": "req-123",
    }


def test_event_to_json_marks_an_exact_shell_command() -> None:
    command = 'printf "{\\"x\\":1}"\n' + "# " + "x" * 300 + " tail-unique"
    payload = event_to_json(PermissionRequestEvent(
        type="permission_request",
        tool_name="shell",
        tool_input=command,
        shell_command=True,
        shell_cwd="/workspace/project",
        message="Approve shell?",
        request_id="shell-1",
    ))
    assert payload is not None
    assert payload["tool_input"] == command
    assert payload["shell_command"] is True
    assert payload["shell_cwd"] == "/workspace/project"


def test_event_to_json_result_includes_session_id() -> None:
    assert event_to_json(
        ResultEvent(
            type="result",
            result="done",
            session_id="sess-1",
            is_error=False,
            effective_model="sonnet",
            usage={"input_tokens": "10"},
        )
    ) == {
        "type": "result",
        "text": "done",
        "is_error": False,
        "effective_model": "sonnet",
        "usage": {"input_tokens": "10"},
        "session_id": "sess-1",
    }


def test_event_to_json_thinking() -> None:
    assert event_to_json(ThinkingEvent(type="assistant", text="hmm")) == {
        "type": "thinking",
        "text": "hmm",
    }


def test_event_to_json_model_changed() -> None:
    from ciao.models import ModelChangedEvent

    assert event_to_json(
        ModelChangedEvent(type="model_changed", model="minimax-m3:cloud")
    ) == {
        "type": "model_changed",
        "model": "minimax-m3:cloud",
    }


def test_event_to_json_threads_subagent_attribution_fields() -> None:
    """Stream events fired from inside a Task subagent must round-trip
    parent_tool_use_id (and tool_use_id for tool calls) so the client can
    label the activity line in the trace. Missing the IDs would collapse
    parent and subagent work into one ambiguous timeline.
    """
    text = event_to_json(
        AssistantTextDelta(
            type="assistant",
            text="from subagent",
            parent_tool_use_id="toolu_parent_42",
        )
    )
    assert text == {
        "type": "text_delta",
        "text": "from subagent",
        "parent_tool_use_id": "toolu_parent_42",
    }

    tool = event_to_json(
        ToolUseEvent(
            type="assistant",
            tool_name="Bash",
            tool_input="ls",
            tool_use_id="toolu_child_99",
            parent_tool_use_id="toolu_parent_42",
        )
    )
    assert tool == {
        "type": "tool_use",
        "tool_name": "Bash",
        "tool_input": "ls",
        "tool_use_id": "toolu_child_99",
        "parent_tool_use_id": "toolu_parent_42",
    }

    thinking = event_to_json(
        ThinkingEvent(
            type="assistant",
            text="reasoning",
            parent_tool_use_id="toolu_parent_42",
        )
    )
    assert thinking == {
        "type": "thinking",
        "text": "reasoning",
        "parent_tool_use_id": "toolu_parent_42",
    }

    # Parent's own events must not gain the field — the wire payload should
    # match the legacy two-key shape so older clients keep working.
    parent_only = event_to_json(
        ToolUseEvent(type="assistant", tool_name="Read", tool_input="/etc/hosts")
    )
    assert parent_only == {
        "type": "tool_use",
        "tool_name": "Read",
        "tool_input": "/etc/hosts",
    }


@pytest.mark.asyncio
async def test_stream_replay_and_live_events() -> None:
    stream = ChatStream("hi")
    stream.publish({"type": "text_delta", "text": "one"})

    received: list[dict] = []

    async def consume() -> None:
        async for payload in stream.subscribe():
            received.append(payload)

    task = asyncio.create_task(consume())
    await asyncio.sleep(0)  # let the subscriber register

    stream.publish({"type": "text_delta", "text": "two"})
    stream.finish()

    await task

    assert received == [
        {"type": "text_delta", "text": "one"},
        {"type": "text_delta", "text": "two"},
    ]


@pytest.mark.asyncio
async def test_subscriber_count_tracks_attached_clients() -> None:
    """Basic accounting: `subscribe()` adds a queue, `finish()` drains it.

    `file_surface` no longer reads this to report client presence: it can
    undercount a client stuck relaying a stream that was superseded in the
    broker without `finish()` being called on it (see the orphaned-stream
    note on `ChatStreamBroker.register` below). `control_plane.py` now
    sources `viewers` from the connection tracker instead. This property
    still needs to track attach/detach correctly for its own contract.
    """
    stream = ChatStream("hi")
    assert stream.subscriber_count == 0

    async def consume() -> None:
        async for _ in stream.subscribe():
            pass

    task = asyncio.create_task(consume())
    await asyncio.sleep(0)  # let the subscriber register
    assert stream.subscriber_count == 1

    stream.finish()
    await task
    assert stream.subscriber_count == 0


def test_broker_get_returns_none_when_stream_done() -> None:
    broker = ChatStreamBroker()
    stream = ChatStream("hi")
    broker.register("c1", stream)
    assert broker.get("c1") is stream
    stream.finish()
    assert broker.get("c1") is None


def test_resolve_permission_strips_event_from_replay_buffer() -> None:
    """A subscriber connecting after the user has answered must NOT replay
    the prompt — otherwise reopening the chat re-shows an Approve/Deny
    card for an already-resolved request."""
    stream = ChatStream("hi")
    stream.publish({"type": "text_delta", "text": "thinking..."})
    stream.publish({
        "type": "permission_request",
        "tool_name": "Shell",
        "tool_input": 'printf "{\\"x\\":1}"\n' + "# " + "x" * 300 + " unique-tail",
        "shell_command": True,
        "message": "Shell command needs approval",
        "request_id": "req-A",
    })
    assert stream.buffered_events()[1]["tool_input"].endswith("unique-tail")
    stream.publish({"type": "text_delta", "text": "more"})

    removed = stream.resolve_permission("req-A")
    assert removed is True

    replay = stream.buffered_events()
    assert all(
        ev.get("type") != "permission_request" for ev in replay
    ), f"permission_request leaked into replay: {replay}"
    assert all(
        ev.get("type") != "permission_resolved" for ev in replay
    ), "ephemeral resolution control polluted replay"
    # The surrounding text events still replay so the trace stays intact.
    assert {"type": "text_delta", "text": "thinking..."} in replay
    assert {"type": "text_delta", "text": "more"} in replay


def test_resolve_permission_returns_false_for_unknown_id() -> None:
    stream = ChatStream("hi")
    stream.publish({
        "type": "permission_request",
        "tool_name": "Bash",
        "tool_input": "",
        "message": "?",
        "request_id": "req-X",
    })
    assert stream.resolve_permission("req-Y") is False
    # Original event still present.
    assert any(
        ev.get("type") == "permission_request"
        for ev in stream.buffered_events()
    )


def test_resolve_permission_handles_empty_id() -> None:
    """Empty id is the "stale reply, no provider" path — it must be a no-op
    rather than wiping every buffered permission_request."""
    stream = ChatStream("hi")
    stream.publish({
        "type": "permission_request",
        "tool_name": "Bash",
        "tool_input": "",
        "message": "?",
        "request_id": "req-X",
    })
    assert stream.resolve_permission("") is False
    assert len(stream.buffered_events()) == 1


def test_subscribe_emits_keepalive_during_idle_gap(monkeypatch) -> None:
    """A stream with no events for the keepalive interval yields a keepalive
    frame so the WebSocket has traffic and a dead socket surfaces promptly.
    Regression: a background tool (e.g. a dynamic workflow) can leave the
    parent turn silent for tens of seconds, killing an idle socket."""
    import ciao.web.chat_broker as broker

    monkeypatch.setattr(broker, "STREAM_KEEPALIVE_SECONDS", 0.05)

    async def _run() -> None:
        stream = ChatStream("hi")
        agen = stream.subscribe()
        # No event published yet: the first yield must be a keepalive,
        # emitted after the (patched, tiny) idle timeout.
        first = await asyncio.wait_for(agen.__anext__(), timeout=1.0)
        assert first == {"type": "keepalive"}
        # A real event still flows through afterwards.
        stream.publish({"type": "text_delta", "text": "yo"})
        nxt = await asyncio.wait_for(agen.__anext__(), timeout=1.0)
        assert nxt == {"type": "text_delta", "text": "yo"}
        # finish() ends iteration even though keepalives were interleaving.
        stream.finish()
        with pytest.raises(StopAsyncIteration):
            # Drain any pending keepalive, then expect the sentinel stop.
            for _ in range(50):
                item = await asyncio.wait_for(agen.__anext__(), timeout=1.0)
                if item != {"type": "keepalive"}:
                    raise AssertionError(f"unexpected post-finish item: {item}")

    asyncio.run(_run())


def test_events_hub_subscribe_emits_keepalive(monkeypatch) -> None:
    """The global events hub also keepalives so /ws/events doesn't die idle
    and miss the chat_streaming_done recovery signal."""
    import ciao.web.chat_broker as broker

    monkeypatch.setattr(broker, "STREAM_KEEPALIVE_SECONDS", 0.05)

    async def _run() -> None:
        hub = broker.EventsHub()
        sub = hub.attach()
        agen = sub.__aiter__()
        first = await asyncio.wait_for(agen.__anext__(), timeout=1.0)
        assert first == {"type": "keepalive"}
        hub.publish({"type": "chat_streaming_done", "chat_id": "c1"})
        # Skip any interleaved keepalives to find the real event.
        for _ in range(50):
            item = await asyncio.wait_for(agen.__anext__(), timeout=1.0)
            if item.get("type") == "chat_streaming_done":
                break
        else:
            raise AssertionError("never received chat_streaming_done")
        await agen.aclose()
        sub.close()

    asyncio.run(_run())


def test_deny_tool_use_retracts_the_file_card() -> None:
    """A refused Write never reached disk, so the file card it painted on
    *request* must not survive: it made a permission-denied snapshot file look
    created. The activity line stays; only the touch is stripped."""
    stream = ChatStream("hi")
    stream.publish({
        "type": "tool_use",
        "tool_name": "Write",
        "tool_use_id": "toolu-1",
        "file_touch": {"file_path": "notes.md", "action": "written"},
    })
    stream.publish({
        "type": "tool_use",
        "tool_name": "Write",
        "tool_use_id": "toolu-2",
        "file_touch": {"file_path": "kept.md", "action": "written"},
    })

    stream.deny_tool_use("toolu-1")

    buffered = stream.buffered_events()
    denied = next(ev for ev in buffered if ev.get("tool_use_id") == "toolu-1")
    survivor = next(ev for ev in buffered if ev.get("tool_use_id") == "toolu-2")
    assert "file_touch" not in denied
    assert "file_touches" not in denied
    assert denied["tool_name"] == "Write"  # the attempt is still in the trace
    assert survivor["file_touch"]["file_path"] == "kept.md"
    # Live clients already rendered the chip, so they need an explicit retraction.
    assert {"type": "tool_denied", "tool_use_id": "toolu-1"} in buffered


def test_deny_tool_use_ignores_empty_id() -> None:
    stream = ChatStream("hi")
    stream.publish({"type": "text_delta", "text": "x"})
    stream.deny_tool_use("")
    assert all(ev.get("type") != "tool_denied" for ev in stream.buffered_events())


def test_relative_touch_resolves_against_agent_root_but_stays_install_relative(
    tmp_path: Path,
) -> None:
    from ciao.web.chat_broker import normalize_file_touch_paths

    install = tmp_path / "install"
    agent = install / "personal"
    agent.mkdir(parents=True)
    out = normalize_file_touch_paths(
        [
            {"file_path": "notes/a.md", "action": "written"},
            {"file_path": str(install / "top.md"), "action": "written"},
        ],
        install,
        agent_root=agent,
    )
    assert [t["file_path"] for t in out] == [
        Path("personal/notes/a.md").as_posix(),
        "top.md",
    ]


def test_relative_touch_in_a_linked_repo_is_absolute_and_refined_there(
    tmp_path: Path,
) -> None:
    from ciao.web.chat_broker import (
        normalize_file_touch_paths,
        refine_file_touch_actions,
    )

    install = tmp_path / "install"
    repo = tmp_path / "repo"
    install.mkdir()
    (repo / "src").mkdir(parents=True)
    expected = str((repo / "src/a.py").resolve())
    touch = [{"file_path": "src/a.py", "action": "written"}]

    out = normalize_file_touch_paths(touch, install, agent_root=repo)
    assert [t["file_path"] for t in out] == [expected]

    refined = refine_file_touch_actions(touch, install, agent_root=repo)
    assert refined[0]["action"] == "created"

    (repo / "src/a.py").write_text("x")
    refined = refine_file_touch_actions(touch, install, agent_root=repo)
    assert refined[0]["action"] == "written"
