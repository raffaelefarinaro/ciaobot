import json

import pytest
from ag_ui.core import Event
from pydantic import TypeAdapter

from ciao.web.chat_broker import ChatStream, ChatStreamBroker, frame_execution
from ciao.web.conversation_events import Conversation, run_message


def test_nested_conversation_and_usage():
    conversation = Conversation("chat")
    frames = []
    for event in [
        dict(type="user_echo", text="go", send_id="run"),
        dict(type="thinking", text="why"),
        dict(type="text_delta", text="one"),
        dict(type="text_delta", text="two"),
        dict(type="tool_use", tool_name="Agent", tool_use_id="a", tool_input="research"),
        dict(type="tool_use", tool_name="Agent", tool_use_id="b", parent_tool_use_id="a"),
        dict(type="text_delta", text="nested", parent_tool_use_id="b"),
        dict(type="tool_result", tool_use_id="b", parent_tool_use_id="a", detail="oops",
             subagent_status="failed", is_error=True),
        dict(type="tool_result", tool_use_id="a", detail="done", subagent_status="completed"),
        dict(type="token_usage", input_tokens=3, output_tokens=2),
        dict(type="result", text="ok", usage={"output_tokens": "5"}),
    ]:
        frames.extend(conversation.publish(event))
    schema = TypeAdapter(Event)
    for frame in frames:
        schema.validate_python(frame)
    assert [f["type"] for f in frames] == [
        "RUN_STARTED", "CUSTOM", "REASONING_START", "REASONING_MESSAGE_START",
        "REASONING_MESSAGE_CONTENT", "REASONING_MESSAGE_END", "REASONING_END",
        "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END",
        "TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "SUBAGENT_STARTED",
        "TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "SUBAGENT_STARTED",
        "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END",
        "SUBAGENT_ERROR", "TOOL_CALL_RESULT", "SUBAGENT_FINISHED", "TOOL_CALL_RESULT",
        "CUSTOM", "RUN_FINISHED",
    ]
    assert frames[0]["runId"] == frames[-1]["runId"] == "run"
    assert frames[1]["name"] == "ciao.user_echo"
    assert len({f["messageId"] for f in frames[7:11]}) == 1
    assert json.loads(frames[12]["delta"]) == {"input": "research"}
    assert frames[18]["parentSubagentRunId"] == frames[14]["subagentRunId"]
    assert frames[20]["subagentRunId"] == frames[18]["subagentRunId"]
    assert frames[20]["ciao"]["parent_tool_use_id"] == "b"
    assert frames[23]["content"] == "oops"
    assert frames[-1]["usage"] == [{"inputTokens": 3, "outputTokens": 5}]


def test_run_input_is_scoped_to_this_chat_and_user_text():
    run = dict(threadId="chat", runId="run", messages=[dict(role="user", id="m", content="hello")],
               forwardedProps={"ciao": {"images": ["a"], "text": "spoof", "type": "stop"}})
    assert run_message(run, "chat")["text"] == "hello"
    assert run_message(run, "chat")["images"] == ["a"]
    for invalid in [dict(type="message", text="hello"), dict(run, threadId="other"), dict(run, type="message"),
                    dict(run, protocolVersion="0.1"),
                    dict(run, messages=[dict(role="system", id="m", content="go")])]:
        with pytest.raises(ValueError):
            run_message(invalid, "chat")


def test_parallel_tools_remain_attributed_when_provider_omits_result_parent():
    conversation = Conversation("chat")
    for speaker in ("a", "b"):
        started = conversation.publish(dict(type="tool_use", tool_name="subagent", tool_use_id=speaker))
        assert started[-1]["type"] == "SUBAGENT_STARTED"
        conversation.publish(dict(type="tool_use", tool_name="Read", tool_use_id="read-" + speaker,
                                  parent_tool_use_id=speaker))
    for speaker in ("b", "a"):
        result = conversation.publish(dict(type="tool_result", tool_use_id="read-" + speaker))[-1]
        assert result["subagentRunId"] == result["ciao"]["parent_tool_use_id"] == speaker
    stopped = conversation.publish(dict(type="result", stopped=True, usage={"cache_read_input_tokens": "4"}))
    assert [e["type"] for e in stopped] == ["SUBAGENT_FINISHED", "SUBAGENT_FINISHED", "RUN_FINISHED"]
    assert stopped[-1]["outcome"] == {"type": "cancelled"}
    assert stopped[-1]["usage"] == [{"cachedInputTokens": 4}]


@pytest.mark.asyncio
async def test_canonical_log_precedes_fanout_and_replay_is_stable(monkeypatch):
    from ciao.web import conversation_log

    written = []
    monkeypatch.setattr(conversation_log, "append_events", lambda chat, batch: written.extend(batch))
    stream = ChatStream()
    ChatStreamBroker().register("chat", stream)
    stream.publish({"type": "text_delta", "text": "hello"})
    assert [f["type"] for f in written] == ["RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT"]
    stream.publish({"type": "error", "message": "failed"})
    stream.finish()
    replay = [f async for f in stream.conversation_events(mark_buffered_text=True)]
    assert replay[2]["ciao"]["buffered"] is True
    assert "buffered" not in written[2].get("ciao", {})
    assert [f async for f in stream.conversation_events()] == written
    assert [f async for f in stream.conversation_events()] == written
    assert [f["type"] for f in written[-2:]] == ["TEXT_MESSAGE_END", "RUN_ERROR"]


@pytest.mark.asyncio
async def test_log_failure_does_not_abort_admission_or_prevent_finish(monkeypatch, caplog):
    from ciao.web import conversation_log

    def full(chat_id, events):
        raise OSError("disk full")

    monkeypatch.setattr(conversation_log, "append_events", full)
    stream = ChatStream(chat_id="chat")
    stream.publish({"type": "user_echo", "text": "private"})
    stream.finish()
    assert [e["type"] async for e in stream.conversation_events()] == ["RUN_STARTED", "CUSTOM", "RUN_FINISHED"]
    assert "conversation" in caplog.text and "private" not in caplog.text


@pytest.mark.asyncio
async def test_failed_result_retains_dispatch_identity_and_retry_starts_clean():
    stream = ChatStream()
    first = stream.start_execution((1, "original"))
    stream.publish({"type": "user_echo", "text": "first", "send_id": "client"})
    stream.publish({"type": "thinking", "text": "plan"}, execution=first)
    result = {"type": "result", "is_error": True, "text": "quota", "session_id": "provider",
              "quota": {"reset": "later"}, "usage": {"output_tokens": "7"}, "effective_model": "model"}
    stream.publish(result, execution=first)
    stream.publish({"type": "chat_retry", "status": "pending"}, execution=first)
    second = stream.start_execution((2, "retry"))
    stream.publish({"type": "user_echo", "text": "again", "origin": "retry"})
    stream.publish({"type": "result", "text": "done", "is_error": False}, execution=second)
    stream.finish()
    frames = [e async for e in stream.conversation_events()]
    terminals = [e for e in frames if e["type"].startswith("RUN_")]
    assert [e["type"] for e in terminals] == ["RUN_STARTED", "RUN_ERROR", "RUN_STARTED", "RUN_FINISHED"]
    assert terminals[0]["runId"] == "client" != terminals[2]["runId"] == terminals[3]["runId"]
    assert terminals[1]["ciao"] == {k: v for k, v in result.items() if k != "type"}
    assert terminals[1]["message"] == "quota"
    assert terminals[1]["usage"] == [{"model": "model", "outputTokens": 7}]
    assert "usage" not in terminals[3]
    assert frames[frames.index(terminals[1]) - 1]["type"] == "REASONING_END"
    facts = [f async for f in stream.subscribe()]
    assert facts == stream.buffered_events()
    assert facts[2] == result and frame_execution(facts[2]) == first
    assert facts[3]["type"] == "chat_retry" and frame_execution(facts[3]) == first
    assert frame_execution(facts[-1]) == second


def test_stopped_result_wins_over_provider_error_flag():
    terminal = Conversation("chat").publish(dict(type="result", is_error=True, stopped=True, text="partial"))[-1]
    assert terminal["type"] == "RUN_FINISHED" and terminal["outcome"]["type"] == "cancelled"


def test_failed_result_without_provider_text_has_a_display_message():
    terminal = Conversation("chat").publish(dict(type="result", is_error=True, text=""))[-1]
    assert terminal["type"] == "RUN_ERROR" and terminal["message"].strip()
    assert terminal["ciao"]["text"] == ""


def test_followup_cannot_inherit_an_unterminated_run():
    conversation = Conversation("chat")
    conversation.publish(dict(type="user_echo", send_id="first", text="first"))
    conversation.publish(dict(type="text_delta", text="partial"))
    conversation.next_run_id = "retry"
    events = conversation.publish(dict(type="user_echo", text="again", origin="retry"))
    assert [e["type"] for e in events] == ["TEXT_MESSAGE_END", "RUN_FINISHED", "RUN_STARTED", "CUSTOM"]
    assert events[1]["runId"] == "first" and events[1]["outcome"]["type"] == "cancelled"
    assert events[2]["runId"] == "retry"
