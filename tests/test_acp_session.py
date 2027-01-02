"""ACP session owner: queue, permissions, config, late turns, journal (#3137)."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import stat
import sys
from datetime import UTC, datetime
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import acp
import pytest
from acp.exceptions import RequestError
from acp.schema import AllowedOutcome, DeniedOutcome, RequestPermissionResponse

from ciao.models import ContextCompactedEvent, PermissionRequestEvent, ResultEvent, ShellFinishedEvent, SystemStatusEvent
from ciao.providers.acp import connection as connection_module
from ciao.providers.acp.connection import AcpConnection
from ciao.web.chat_broker import event_to_json
from ciao.providers.acp.permissions import PermissionBroker
from ciao.providers.acp.session import AcpSession, ModeNotApplied, SessionJournal, journal_path
from ciao.providers.acp.shell_liveness import ShellLiveness
from ciao.providers.acp.spec import ModeChoice
from tests.acp_helpers import read_calls, write_scenario

_MODES = {
    "auto": (ModeChoice("mode", ("auto", "acceptEdits", "default")),),
    "normal": (ModeChoice("mode", ("default",)),),
    "plan": (ModeChoice("mode", ("plan",)),),
    "bypass": (ModeChoice("mode", ("bypassPermissions",)),),
}
_WAKE = "The agent continued after background work finished."


def _select(option_id: str, current: str, values: list[str]) -> dict[str, Any]:
    return {
        "id": option_id,
        "name": option_id,
        "type": "select",
        "currentValue": current,
        "options": [{"value": value, "name": value} for value in values],
    }


def _text(text: str) -> dict[str, Any]:
    return {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}


class _Client(acp.Client):
    def __init__(self, broker: PermissionBroker) -> None:
        self.broker = broker
        self.connection: AcpConnection | None = None
        self.session: AcpSession | None = None

    async def request_permission(
        self, session_id: str, tool_call: Any, options: Any, **kwargs: Any
    ) -> RequestPermissionResponse:
        call = tool_call.model_dump(by_alias=True, exclude_none=True)
        stored = [option.model_dump(by_alias=True, exclude_none=True) for option in options]
        outcome = await self.broker.request(session_id, call, stored)
        if outcome.get("outcome") == "selected":
            return RequestPermissionResponse(
                outcome=AllowedOutcome(option_id=str(outcome.get("optionId")))
            )
        return RequestPermissionResponse(outcome=DeniedOutcome())

    async def session_update(self, session_id: str, update: Any, **kwargs: Any) -> None:
        payload = update.model_dump(by_alias=True, exclude_none=True)
        payload["sessionId"] = session_id
        session = self.session
        if session is None and self.connection is not None:
            pending = getattr(self.connection, "_pending_session", None)
            if isinstance(pending, AcpSession):
                session = pending
        if session is not None:
            session.on_update(payload)


class _Harness:
    def __init__(
        self,
        connection: AcpConnection,
        session: AcpSession,
        broker: PermissionBroker,
        calls: Path,
        replaced: bool,
    ) -> None:
        self.connection = connection
        self.session = session
        self.broker = broker
        self.calls = calls
        self.replaced = replaced

    async def close(self) -> None:
        await self.session.close()
        await self.connection.close()


@pytest.fixture(autouse=True)
def _fast_shutdown(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(connection_module, "_SHUTDOWN_TIMEOUT", 0.5)


@asynccontextmanager
async def _started(
    directory: Path,
    *,
    resume: str | None = None,
    additional_dirs: tuple[str, ...] = (),
    session_meta: Mapping[str, Any] | None = None,
    **scenario: Any,
) -> AsyncIterator[_Harness]:
    directory.mkdir(parents=True, exist_ok=True)
    scenario.setdefault("spec_modes", _MODES)
    spec, calls = write_scenario(directory, **scenario)
    broker = PermissionBroker(lambda _event: None)
    client = _Client(broker)
    connection = await AcpConnection.open(spec, cwd=directory, env={}, client=client)
    client.connection = connection
    try:
        session, replaced = await AcpSession.open(
            connection,
            spec,
            cwd=directory,
            resume=resume,
            additional_dirs=additional_dirs,
            journal_dir=directory / "runtime",
            broker=broker,
            session_meta=session_meta,
        )
    except BaseException:
        await connection.close()
        raise
    client.session = session
    harness = _Harness(connection, session, broker, calls, replaced)
    try:
        yield harness
    finally:
        await harness.close()


async def _collect(
    harness: _Harness,
    text: str = "hello",
    *,
    approve: bool = False,
) -> list[Any]:
    events: list[Any] = []
    async for event in harness.session.prompt(
        [{"type": "text", "text": text}],
        display=text,
    ):
        events.append(event)
        if approve and isinstance(event, PermissionRequestEvent):
            harness.broker.respond(event.request_id, True, session_id=event.session_id)
    return events


def _methods(path: Path) -> list[str]:
    return [call["method"] for call in read_calls(path)]


@pytest.mark.asyncio
async def test_permission_round_trip_reaches_agent(tmp_path: Path) -> None:
    steps = [{
        "permission": {
            "toolCall": {
                "toolCallId": "call-1",
                "title": "Bash",
                "kind": "execute",
                "rawInput": {"command": "ls"},
            },
            "options": [
                {"optionId": "always", "name": "Always", "kind": "allow_always"},
                {"optionId": "once", "name": "Once", "kind": "allow_once"},
                {"optionId": "reject", "name": "Reject", "kind": "reject_once"},
            ],
        },
    }]
    async with _started(tmp_path, prompts=[{"steps": steps}]) as harness:
        events = await _collect(harness, approve=True)
        outcome = next(call for call in read_calls(harness.calls) if call["method"] == "permission_outcome")
        assert outcome["params"]["outcome"] == {"outcome": "selected", "optionId": "once"}
        assert any(isinstance(event, PermissionRequestEvent) for event in events)
        assert isinstance(events[-1], ResultEvent)
        assert events[-1].is_error is False


@pytest.mark.asyncio
async def test_shell_permission_command_is_not_written_to_acp_journal(tmp_path: Path) -> None:
    async with _started(tmp_path) as harness:
        before = SessionJournal.read(harness.session._journal.path)
        harness.session._journal_event(PermissionRequestEvent(
            type="permission_request",
            tool_name="Shell",
            tool_input="echo JOURNAL_SECRET",
            shell_command=True,
            message="JOURNAL_SECRET",
            request_id="journal-request",
            session_id=harness.session.session_id,
        ))
        assert SessionJournal.read(harness.session._journal.path) == before


@pytest.mark.asyncio
async def test_cancel_answers_pending_permission_cancelled_then_cancels_session(tmp_path: Path) -> None:
    steps = [{
        "permission": {
            "toolCall": {"toolCallId": "call-1", "title": "Tool"},
            "options": [
                {"optionId": "once", "name": "Once", "kind": "allow_once"},
                {"optionId": "reject", "name": "Reject", "kind": "reject_once"},
            ],
        },
    }]
    async with _started(tmp_path, prompts=[{"steps": steps}]) as harness:
        task = asyncio.create_task(_collect(harness))
        for _ in range(1000):
            request_id = harness.broker._tool_call_pending.get((harness.session.session_id, "call-1"), "")
            if request_id and harness.broker.has(request_id):
                break
            await asyncio.sleep(0.01)
        else:
            raise AssertionError("permission was never asked")
        await harness.session.cancel()
        await asyncio.wait_for(task, timeout=5)
        # The fake agent logs from its own process: wait until both calls are on disk.
        for _ in range(1000):
            methods = _methods(harness.calls)
            if "permission_outcome" in methods and "session/cancel" in methods:
                break
            await asyncio.sleep(0.01)
        calls = read_calls(harness.calls)
        outcome_at = next(i for i, call in enumerate(calls) if call["method"] == "permission_outcome")
        cancel_at = next(i for i, call in enumerate(calls) if call["method"] == "session/cancel")
        assert outcome_at < cancel_at
        assert calls[outcome_at]["params"]["outcome"]["outcome"] == "cancelled"


@pytest.mark.asyncio
async def test_cancel_yields_stopped_result(tmp_path: Path) -> None:
    async with _started(tmp_path, prompts=[{"steps": [{"await_cancel": True}]}]) as harness:
        task = asyncio.create_task(_collect(harness, "stop-me"))
        for _ in range(1000):
            if "session/prompt" in _methods(harness.calls):
                break
            await asyncio.sleep(0.01)
        else:
            raise AssertionError("prompt never started")
        await harness.session.cancel()
        events = await asyncio.wait_for(task, timeout=5)
        result = events[-1]
        assert isinstance(result, ResultEvent)
        assert result.stopped is True
        assert result.is_error is False


@pytest.mark.asyncio
async def test_abandoned_prompt_leaves_no_pending_queue_reader(tmp_path: Path) -> None:
    """A consumer cancelled mid-turn must not orphan the update-queue reader.

    An orphaned `Queue.get()` task is destroyed while pending later and logs
    "Task was destroyed but it is pending!" at ERROR in the engine log.
    """

    def queue_readers() -> list[asyncio.Task[Any]]:
        return [
            task for task in asyncio.all_tasks()
            if not task.done() and "Queue.get" in repr(task.get_coro())
        ]

    async with _started(tmp_path, prompts=[{"steps": [{"await_cancel": True}]}]) as harness:
        before = set(queue_readers())
        consumer = asyncio.create_task(_collect(harness, "abandon-me"))
        for _ in range(1000):
            if "session/prompt" in _methods(harness.calls) and set(queue_readers()) - before:
                break
            await asyncio.sleep(0.01)
        else:
            raise AssertionError("prompt never waited on the update queue")
        consumer.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await consumer
        await asyncio.sleep(0)
        assert set(queue_readers()) - before == set()


@pytest.mark.asyncio
async def test_prompts_are_serialized(tmp_path: Path) -> None:
    prompts = [
        {"steps": [{"sleep_ms": 400}, {"stop": "end_turn"}]},
        {"steps": [{"stop": "end_turn"}]},
    ]
    async with _started(tmp_path, prompts=prompts) as harness:
        first = asyncio.create_task(_collect(harness, "one"))
        await asyncio.sleep(0.05)
        second = asyncio.create_task(_collect(harness, "two"))
        await asyncio.sleep(0.05)
        assert _methods(harness.calls).count("session/prompt") == 1
        await asyncio.wait_for(first, timeout=5)
        await asyncio.wait_for(second, timeout=5)
        assert _methods(harness.calls).count("session/prompt") == 2


@pytest.mark.asyncio
async def test_prompt_normalizes_structured_quota_failure(tmp_path: Path) -> None:
    reset = 2_000_000_000
    async with _started(
        tmp_path,
        provider_id="claude",
        prompts=[
            {"steps": [{"prompt_error": {"message": "private adapter detail", "data": {
                "errorKind": "rate_limit", "rateLimit": {"status": "rejected", "resetsAt": reset},
            }}}]},
            {"steps": [{"stop": "end_turn"}]},
        ],
    ) as harness:
        first = (await _collect(harness))[-1]
        assert isinstance(first, ResultEvent)
        assert first.quota_limited is True
        assert first.quota_reset_at == datetime.fromtimestamp(reset, UTC)
        assert first.session_id == harness.session.session_id
        assert "private adapter detail" not in first.result
        assert "quota_limited" not in event_to_json(first)
        assert "quota_reset_at" not in event_to_json(first)
        journal = harness.session._journal.path.read_text(encoding="utf-8")
        assert "private adapter detail" not in journal
        assert "errorKind" not in journal and "resetsAt" not in journal
        second = (await _collect(harness, "again"))[-1]
        assert isinstance(second, ResultEvent)
        assert second.quota_limited is False
        assert second.quota_reset_at is None


@pytest.mark.parametrize(
    ("provider_id", "data", "expected_quota", "expected_reset"),
    [
        ("claude", {"errorKind": "rate_limit", "rateLimit": {"status": "allowed", "resetsAt": 2_000_000_000}}, True, None),
        ("claude", {"errorKind": "other", "rateLimit": {"status": "rejected", "resetsAt": 2_000_000_000}}, False, None),
        ("codex", {"codexErrorInfo": "other"}, False, None),
        ("codex", {"errorName": "provider.chatgpt-limit"}, False, None),
        ("codex", {"errorName": "provider.auth"}, False, None),
        ("claude", {"errorName": "provider.auth"}, False, None),
        ("claude", {"errorKind": "rate_limit", "rateLimit": {"status": "rejected", "resetsAt": True}}, True, None),
        ("claude", {"errorKind": "rate_limit", "rateLimit": {"status": "rejected", "resetsAt": 1e9}}, True, None),
        ("claude", {"errorKind": "rate_limit", "rateLimit": {"status": "rejected", "resetsAt": "not-a-timestamp"}}, True, None),
        ("claude", {"errorKind": "rate_limit", "rateLimit": {"status": "rejected", "resetsAt": 10**1000}}, True, None),
    ],
)
@pytest.mark.asyncio
async def test_prompt_quota_contracts_and_invalid_resets(
    tmp_path: Path, provider_id: str, data: dict[str, Any],
    expected_quota: bool, expected_reset: datetime | None,
) -> None:
    async with _started(
        tmp_path, provider_id=provider_id,
        prompts=[{"steps": [{"prompt_error": {"message": "private adapter detail", "data": data}}]}],
    ) as harness:
        if not expected_quota:
            with pytest.raises(RequestError) as caught:
                await _collect(harness)
            assert caught.value.data == data
            journal = harness.session._journal.path.read_text(encoding="utf-8")
            assert "private adapter detail" not in journal
            return
        event = (await _collect(harness))[-1]
        assert isinstance(event, ResultEvent)
        assert event.quota_limited is expected_quota
        assert event.quota_reset_at == expected_reset
        assert event.result == "Provider quota limit reached."
        assert "private adapter detail" not in event.result
        assert "private adapter detail" not in harness.session._journal.path.read_text(encoding="utf-8")


@pytest.mark.parametrize(
    ("data", "expected_reset"),
    [
        (None, None),
        ({"poolId": "plan", "private": "do not leak"}, None),
        ({"meterId": "primary", "resetsAt": "2033-05-18T03:33:20.000Z"}, datetime(2033, 5, 18, 3, 33, 20, tzinfo=UTC)),
        ({"resetsAt": "2033-05-18T03:33:20"}, None),
        ({"resetsAt": 2_000_000_000}, None),
        ({"resetsAt": "soon"}, None),
    ],
)
@pytest.mark.asyncio
async def test_codex_quota_exceeded_code_is_a_quota_limit(
    tmp_path: Path, data: dict[str, Any] | None, expected_reset: datetime | None,
) -> None:
    error = {"code": -32003, "message": "private adapter detail", "data": data}
    async with _started(tmp_path, provider_id="codex", prompts=[{"steps": [{"prompt_error": error}]}]) as harness:
        event = (await _collect(harness))[-1]
        assert isinstance(event, ResultEvent)
        assert event.is_error and event.quota_limited
        assert event.quota_reset_at == expected_reset
        assert event.result == "Provider quota limit reached."
        assert "private adapter detail" not in harness.session._journal.path.read_text(encoding="utf-8")


@pytest.mark.parametrize(
    ("error_name", "message", "expected_result", "expected_quota"),
    [
        (
            "provider.chatgpt-limit",
            "Internal error: ChatGPT usage limit reached. Check ChatGPT Settings → Usage for details.",
            "ChatGPT usage limit reached. Check ChatGPT Settings → Usage for details.",
            True,
        ),
        ("provider.content-filter", "Internal error: Blocked\n  by policy", "Blocked by policy", False),
        ("provider.quota", "Internal error:", "The model provider returned an error (provider.quota).", True),
        ("provider.rate-limit", "Too many requests", "Too many requests", False),
    ],
)
@pytest.mark.asyncio
async def test_opencode_provider_error_is_shown(
    tmp_path: Path, error_name: str, message: str, expected_result: str, expected_quota: bool,
) -> None:
    async with _started(
        tmp_path, provider_id="opencode",
        prompts=[{"steps": [{"prompt_error": {
            "code": -32603, "message": message,
            "data": {"service": "session", "errorName": error_name, "status": 200},
        }}]}],
    ) as harness:
        event = (await _collect(harness))[-1]
        assert isinstance(event, ResultEvent)
        assert event.is_error is True
        assert event.result == expected_result
        assert event.quota_limited is expected_quota
        assert event.session_id == harness.session.session_id


@pytest.mark.asyncio
async def test_opencode_provider_error_names_the_upstream_provider(tmp_path: Path) -> None:
    # Ollama Cloud's own sentence never says "Ollama"; the chat must, and the
    # labelled text must still arm the hourly quota retry.
    from ciao.web.chat_service import _is_retryable_quota_error

    sentence = (
        "you (someone) have reached your session usage limit, upgrade for higher limits: "
        "https://ollama.com/upgrade"
    )
    async with _started(
        tmp_path, provider_id="opencode",
        config_options=[_select("model", "ollama-cloud/kimi-k3.1-pro", ["ollama-cloud/kimi-k3.1-pro"])],
        prompts=[{"steps": [{"prompt_error": {
            "code": -32603, "message": f"Internal error: {sentence}",
            "data": {"service": "session", "errorName": "provider.rate-limit", "status": 429},
        }}]}],
    ) as harness:
        event = (await _collect(harness))[-1]
        assert isinstance(event, ResultEvent)
        assert event.is_error is True
        assert event.result == f"ollama-cloud: {sentence}"
        assert _is_retryable_quota_error(event.result)


@pytest.mark.asyncio
async def test_opencode_provider_error_is_redacted_and_bounded(tmp_path: Path) -> None:
    secret = "sk-proj-" + "a" * 40
    async with _started(
        tmp_path, provider_id="opencode",
        prompts=[{"steps": [{"prompt_error": {
            "code": -32603, "message": f"Internal error: bad key {secret} " + "word " * 300,
            "data": {"errorName": "provider.invalid-request"},
        }}]}],
    ) as harness:
        event = (await _collect(harness))[-1]
        assert isinstance(event, ResultEvent)
        assert secret not in event.result
        assert event.result.startswith("bad key ")
        assert len(event.result) <= 500
        assert secret not in harness.session._journal.path.read_text(encoding="utf-8")


@pytest.mark.parametrize(
    ("provider_id", "data"),
    [
        ("opencode", {"errorName": "session.busy"}),
        ("opencode", {"service": "session"}),
        ("codex", {"errorName": "provider.chatgpt-limit"}),
    ],
)
@pytest.mark.asyncio
async def test_non_provider_errors_keep_fixed_failure(
    tmp_path: Path, provider_id: str, data: dict[str, Any],
) -> None:
    async with _started(
        tmp_path, provider_id=provider_id,
        prompts=[{"steps": [{"prompt_error": {"message": "private adapter detail", "data": data}}]}],
    ) as harness:
        with pytest.raises(RequestError):
            await _collect(harness)


@pytest.mark.asyncio
async def test_opencode_auth_error_yields_fixed_sign_in_sentence(tmp_path: Path) -> None:
    data = {"service": "session", "errorName": "provider.auth"}
    async with _started(
        tmp_path, provider_id="opencode",
        prompts=[{"steps": [{"prompt_error": {"message": "private adapter detail", "data": data}}]}],
    ) as harness:
        event = (await _collect(harness))[-1]
        assert isinstance(event, ResultEvent)
        assert event.is_error is True
        assert event.quota_limited is False
        assert "opencode auth login" in event.result
        assert "private adapter detail" not in event.result
        assert event.session_id == harness.session.session_id


@pytest.mark.asyncio
async def test_updates_before_prompt_response_are_all_delivered(tmp_path: Path) -> None:
    steps = [{"update_detached": _text("x")} for _ in range(200)]
    steps.append({"stop": "end_turn"})
    async with _started(tmp_path, prompts=[{"steps": steps}]) as harness:
        events = await _collect(harness)
        texts = [event for event in events if getattr(event, "type", "") == "text"]
        assert len(texts) == 200
        assert isinstance(events[-1], ResultEvent)
        assert events[-1].result == "x" * 200


@pytest.mark.asyncio
async def test_late_updates_open_and_close_after_quiet_period(tmp_path: Path) -> None:
    async with _started(tmp_path, spec_quiet_period_s=0.2) as harness:
        await _collect(harness)
        harness.session.on_update({
            "sessionId": harness.session.session_id,
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": "still working"},
        })
        assert harness.session.late_turn_open

        async def watch() -> ResultEvent:
            async for event in harness.session.late_events():
                if isinstance(event, ResultEvent):
                    return event
            raise AssertionError("late stream ended")

        event = await asyncio.wait_for(watch(), timeout=1.5)
        assert event.origin == "task-notification"
        assert event.wake_notice == _WAKE
        assert event.result == "still working"
        assert harness.session.late_turn_open is False


@pytest.mark.asyncio
async def test_compaction_yields_one_context_compacted_event(tmp_path: Path) -> None:
    async with _started(tmp_path, spec_quiet_period_s=0.2) as harness:
        await _collect(harness)
        session_id = harness.session.session_id
        harness.session.on_update({
            "sessionId": session_id,
            "sessionUpdate": "compaction_update",
            "compactionId": "c",
            "status": "completed",
        })
        harness.session.on_update({
            "sessionId": session_id,
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": "after compaction"},
        })
        seen: list[Any] = []

        async def watch() -> None:
            async for event in harness.session.late_events():
                seen.append(event)
                if isinstance(event, ResultEvent):
                    return

        await asyncio.wait_for(watch(), timeout=1.5)
        # The flag resets after one yield: the text update after the compaction carries no second marker.
        assert len([e for e in seen if isinstance(e, ContextCompactedEvent)]) == 1


@pytest.mark.asyncio
async def test_result_usage_keeps_context_occupancy_beside_prompt_tokens(tmp_path: Path) -> None:
    """Claude answers a prompt with token counts; the usage_update before it must not be dropped.

    The frames are claude-agent-acp 0.108.1's, captured from a real haiku turn and then a /compact.
    """
    turn = [
        {"update": {"sessionUpdate": "usage_update", "used": 24992, "size": 1000000,
                    "cost": {"amount": 0.00037696, "currency": "USD"}}},
        {"stop": "end_turn", "usage": {"inputTokens": 2, "outputTokens": 4, "cachedReadTokens": 24986,
                                       "cachedWriteTokens": 0, "totalTokens": 24992}},
    ]
    compact = [
        {"update": {"sessionUpdate": "compaction_update", "compactionId": "c1", "status": "in_progress"}},
        {"update": {"sessionUpdate": "compaction_update", "compactionId": "c1", "status": "completed"}},
        {"update": {"sessionUpdate": "usage_update", "used": 10714, "size": 1000000}},
        {"stop": "end_turn", "usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}},
    ]
    async with _started(tmp_path, prompts=[{"steps": turn}, {"steps": compact}]) as harness:
        (result,) = [e for e in await _collect(harness) if isinstance(e, ResultEvent)]
        assert result.usage["context_pct"] == "2.5%"
        assert (result.usage["context_used"], result.usage["context_size"]) == ("24992", "1000000")
        assert (result.usage["input_tokens"], result.usage["output_tokens"]) == ("2", "4")
        assert result.usage["cost_usd"] == "0.00037696"

        events = await _collect(harness, "/compact")
        statuses = [e.status for e in events if isinstance(e, SystemStatusEvent)]
        assert statuses == ["Compacting context", "Compacted context"]
        (result,) = [e for e in events if isinstance(e, ResultEvent)]
        assert (result.usage["context_used"], result.usage["context_pct"]) == ("10714", "1.1%")


@pytest.mark.asyncio
async def test_late_turn_with_only_usage_closes_silently(tmp_path: Path) -> None:
    async with _started(tmp_path, spec_quiet_period_s=0.2) as harness:
        seen: list[Any] = []

        async def watch() -> None:
            async for event in harness.session.late_events():
                seen.append(event)

        watcher = asyncio.create_task(watch())
        harness.session.on_update({
            "sessionId": harness.session.session_id,
            "sessionUpdate": "usage_update",
            "used": 10,
            "size": 100,
        })
        assert harness.session.late_turn_open
        await asyncio.sleep(0.6)
        assert harness.session.late_turn_open is False
        assert not any(isinstance(event, ResultEvent) for event in seen)
        watcher.cancel()
        with_suppress = asyncio.CancelledError
        try:
            await watcher
        except with_suppress:
            pass


@pytest.mark.asyncio
@pytest.mark.parametrize("substantive", [False, True])
async def test_private_idle_checkpoint_follows_late_delivery(
    tmp_path: Path, substantive: bool
) -> None:
    async with _started(tmp_path, spec_quiet_period_s=0.02) as harness:
        session = harness.session
        seen: list[Any] = []
        checkpoint = asyncio.Event()
        session._idle_checkpoint_hook = lambda: (seen.append("idle"), checkpoint.set())

        async def watch() -> None:
            async for event in session.late_events():
                seen.append(event)

        watcher = asyncio.create_task(watch())
        update = _text("late") if substantive else {
            "sessionUpdate": "usage_update", "used": 10, "size": 100
        }
        session.on_update({"sessionId": session.session_id, **update})
        await asyncio.wait_for(checkpoint.wait(), 2)
        assert seen[-1] == "idle"
        assert bool([e for e in seen if isinstance(e, ResultEvent)]) is substantive
        assert all(event_to_json(e) is not None for e in seen[:-1])
        journal = session._journal.path.read_text() if session._journal.path.exists() else ""
        assert "idle" not in journal
        watcher.cancel()
        with pytest.raises(asyncio.CancelledError):
            await watcher


@pytest.mark.asyncio
async def test_private_idle_checkpoint_does_not_wait_for_background_work(tmp_path: Path, monkeypatch: Any) -> None:
    # Background work never holds the next prompt: the checkpoint fires while
    # the child still runs, and again after its end notice is consumed.
    async with _started(tmp_path, spec_quiet_period_s=0.02) as harness:
        session = harness.session
        entered = asyncio.Event()
        release = asyncio.Event()
        checkpoint = asyncio.Event()
        seen: list[Any] = []
        session._idle_checkpoint_hook = lambda: (seen.append("idle"), checkpoint.set())

        async def delayed(event: ShellFinishedEvent, path: str) -> None:
            entered.set()
            await release.wait()
            session._deliver_end(event)

        monkeypatch.setattr(session, "_read_tail_then_deliver", delayed)

        async def watch() -> None:
            async for event in session.late_events():
                seen.append(event)

        watcher = asyncio.create_task(watch())
        session._end_background_work("child", "child", "", 0, None, subagent=True)
        await entered.wait()
        session.on_update({"sessionId": session.session_id, "sessionUpdate": "usage_update", "used": 1, "size": 10})
        await asyncio.wait_for(checkpoint.wait(), 2)
        assert session.background_shells_running
        assert not session.late_followups_pending
        checkpoint.clear()
        release.set()
        await asyncio.wait_for(checkpoint.wait(), 2)
        assert any(isinstance(event, ShellFinishedEvent) for event in seen)
        assert seen[-1] == "idle"
        watcher.cancel()
        with pytest.raises(asyncio.CancelledError):
            await watcher


@pytest.mark.asyncio
async def test_checkpoint_rechecks_new_work_before_delivery(tmp_path: Path) -> None:
    async with _started(tmp_path, spec_quiet_period_s=0.02) as harness:
        session = harness.session
        reached = asyncio.Event()
        session._idle_checkpoint_hook = reached.set
        session.on_update({"sessionId": session.session_id, "sessionUpdate": "usage_update", "used": 1, "size": 10})
        session._close_late()
        session.on_update({"sessionId": session.session_id, **_text("new work")})
        seen: list[Any] = []

        async def watch() -> None:
            async for event in session.late_events():
                seen.append(event)

        watcher = asyncio.create_task(watch())
        await asyncio.wait_for(reached.wait(), 2)
        assert any(isinstance(event, ResultEvent) and event.result == "new work" for event in seen)
        watcher.cancel()
        with pytest.raises(asyncio.CancelledError):
            await watcher


@pytest.mark.asyncio
async def test_checkpoint_registration_on_idle_waits_for_late_reader(tmp_path: Path) -> None:
    async with _started(tmp_path) as harness:
        session = harness.session
        reached = asyncio.Event()
        session._set_idle_checkpoint_hook(reached.set)
        assert not reached.is_set()
        reader = session.late_events()
        pending = asyncio.create_task(anext(reader))
        await asyncio.wait_for(reached.wait(), 2)
        assert not pending.done()
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending


@pytest.mark.asyncio
@pytest.mark.parametrize("teardown", ["stop", "close", "replacement", "disconnect", "exit"])
async def test_checkpoint_fenced_by_session_teardown(
    tmp_path: Path, teardown: str, monkeypatch: Any
) -> None:
    from ciao.providers.acp.agents import OpencodeAcpProvider

    async with _started(tmp_path, spec_quiet_period_s=0.02) as harness:
        session = harness.session
        seen = asyncio.Event()
        session._set_idle_checkpoint_hook(seen.set)
        entered = asyncio.Event()

        async def blocked(event: ShellFinishedEvent, path: str) -> None:
            entered.set()
            await asyncio.Event().wait()

        monkeypatch.setattr(session, "_read_tail_then_deliver", blocked)
        session._end_background_work("child", "child", "", 0, None, subagent=True)
        await entered.wait()
        provider = OpencodeAcpProvider(tmp_path)
        provider._session = session
        provider._client.session = session
        if teardown == "stop":
            await session.cancel()
        elif teardown == "close":
            await session.close()
        elif teardown == "replacement":
            await provider._close_session()
        elif teardown == "disconnect":
            await provider.disconnect()
        else:
            session.on_agent_exit()
            session._drop_background_shells()

        async def watch() -> None:
            async for _ in session.late_events():
                pass

        watcher = asyncio.create_task(watch())
        await asyncio.sleep(0.05)
        assert not seen.is_set()
        if teardown == "stop":
            await _collect(harness)
            await asyncio.wait_for(seen.wait(), 2)
        watcher.cancel()
        with pytest.raises(asyncio.CancelledError):
            await watcher


@pytest.mark.asyncio
async def test_foreground_stop_old_end_task_does_not_hold_the_checkpoint(
    tmp_path: Path, monkeypatch: Any
) -> None:
    async with _started(tmp_path) as harness:
        session = harness.session
        checkpoint = asyncio.Event()
        entered = asyncio.Event()
        release = asyncio.Event()
        session._set_idle_checkpoint_hook(checkpoint.set)
        session._prompt_active = True

        async def held_end(event: ShellFinishedEvent, path: str) -> None:
            entered.set()
            await release.wait()

        monkeypatch.setattr(session, "_read_tail_then_deliver", held_end)
        session._end_background_work("old", "old", "", 0, None)
        await entered.wait()
        await session.cancel()

        async def drain() -> None:
            async for _ in session.late_events():
                pass

        reader = asyncio.create_task(drain())
        session._prompt_active = False
        await _collect(harness)
        assert session.background_shells_running
        await asyncio.wait_for(checkpoint.wait(), 2)
        release.set()
        await asyncio.sleep(0)
        reader.cancel()
        with pytest.raises(asyncio.CancelledError):
            await reader


@pytest.mark.asyncio
async def test_foreground_stop_old_end_task_does_not_signal_stopped_generation(
    tmp_path: Path, monkeypatch: Any
) -> None:
    async with _started(tmp_path) as harness:
        session = harness.session
        checkpoint = asyncio.Event()
        entered = asyncio.Event()
        release = asyncio.Event()
        finished = asyncio.Event()
        session._set_idle_checkpoint_hook(checkpoint.set)
        session._prompt_active = True

        async def held_end(event: ShellFinishedEvent, path: str) -> None:
            entered.set()
            await release.wait()

        monkeypatch.setattr(session, "_read_tail_then_deliver", held_end)
        session._end_background_work("old", "old", "", 0, None)
        await entered.wait()
        next(iter(session._end_tasks)).add_done_callback(lambda _: finished.set())
        await session.cancel()
        session._prompt_active = False

        async def drain() -> None:
            async for _ in session.late_events():
                pass

        reader = asyncio.create_task(drain())
        release.set()
        await asyncio.wait_for(finished.wait(), 2)
        await asyncio.sleep(0)
        assert not checkpoint.is_set()
        reader.cancel()
        with pytest.raises(asyncio.CancelledError):
            await reader


@pytest.mark.asyncio
async def test_replacement_session_has_independent_checkpoint_lifetime(tmp_path: Path) -> None:
    from ciao.providers.acp.agents import OpencodeAcpProvider

    (tmp_path / "old").mkdir()
    (tmp_path / "new").mkdir()
    async with _started(tmp_path / "old") as old, _started(tmp_path / "new") as new:
        old_signal = asyncio.Event()
        new_signal = asyncio.Event()
        old.session._set_idle_checkpoint_hook(old_signal.set)
        provider = OpencodeAcpProvider(tmp_path)
        provider._session = old.session
        provider._client.session = old.session
        await provider._close_session()
        provider._session = new.session
        provider._client.session = new.session
        new.session._set_idle_checkpoint_hook(new_signal.set)

        async def drain(session: AcpSession) -> None:
            async for _ in session.late_events():
                pass

        old_reader = asyncio.create_task(drain(old.session))
        new_reader = asyncio.create_task(drain(new.session))
        await asyncio.wait_for(new_signal.wait(), 2)
        assert not old_signal.is_set()
        for reader in (old_reader, new_reader):
            reader.cancel()
            with pytest.raises(asyncio.CancelledError):
                await reader


@pytest.mark.asyncio
async def test_update_while_result_is_consumed_opens_late_turn(tmp_path: Path) -> None:
    """An update or permission that lands while the result is consumed must not sit unread."""
    async with _started(tmp_path, spec_quiet_period_s=0.2) as harness:
        permission: asyncio.Task[dict[str, Any]] | None = None
        async for event in harness.session.prompt(
            [{"type": "text", "text": "hello"}],
            display="hello",
        ):
            if isinstance(event, ResultEvent):
                harness.session.on_update({
                    "sessionId": harness.session.session_id,
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "after"},
                })
                permission = asyncio.create_task(harness.broker.request(
                    harness.session.session_id,
                    {"toolCallId": "late-call", "title": "Tool"},
                    [{"optionId": "once", "kind": "allow_once", "name": "Once"}],
                ))
                # Run the permission emit while the prompt generator is still
                # suspended on the result, which is the stranded-queue window.
                await asyncio.sleep(0)
        assert permission is not None
        assert harness.session._queue.empty()
        assert harness.session.late_turn_open

        async def watch() -> ResultEvent:
            async for event in harness.session.late_events():
                if isinstance(event, PermissionRequestEvent):
                    harness.broker.respond(event.request_id, True, session_id=event.session_id)
                if isinstance(event, ResultEvent):
                    return event
            raise AssertionError("late stream ended")

        event = await asyncio.wait_for(watch(), timeout=1.5)
        assert event.origin == "task-notification"
        assert event.wake_notice == _WAKE
        assert event.result == "after"
        assert await permission == {"outcome": "selected", "optionId": "once"}
        assert harness.session.late_turn_open is False


@pytest.mark.asyncio
async def test_close_finishes_open_late_turn(tmp_path: Path) -> None:
    async with _started(tmp_path, spec_quiet_period_s=30) as harness:
        harness.session.on_update({
            "sessionId": harness.session.session_id,
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": "background"},
        })
        assert harness.session.late_turn_open

        async def watch() -> ResultEvent:
            async for event in harness.session.late_events():
                if isinstance(event, ResultEvent):
                    return event
            raise AssertionError("late stream ended")

        watcher = asyncio.create_task(watch())
        await asyncio.sleep(0)
        await harness.session.close()
        event = await asyncio.wait_for(watcher, timeout=1)
        assert event.origin == "task-notification"
        assert event.wake_notice == _WAKE
        assert event.result == "background"
        assert harness.session.late_turn_open is False


@pytest.mark.asyncio
@pytest.mark.parametrize("late_open", [True, False])
async def test_stop_clears_monitor_without_a_terminal_tool_update(tmp_path: Path, late_open: bool) -> None:
    async with _started(tmp_path, spec_quiet_period_s=30) as harness:
        session = harness.session
        session.on_update({"sessionId": session.session_id, "sessionUpdate": "tool_call",
                           "toolCallId": "monitor", "title": "Monitor"})
        if late_open:
            session._shells.track_unpolled("shell", command="sleep 3600")
        else:
            session._close_late()
        assert session._normalizer.monitor_open and session.result_work_pending
        await session.cancel()
        assert not session._normalizer.monitor_open
        assert not session.result_work_pending
        assert any(isinstance(event, ResultEvent) and not event.is_error for event in await _collect(harness, "next"))
        assert not session.result_work_pending
        session.on_update({"sessionId": session.session_id, **_text("The next reply is complete.")})
        session._close_late()
        result = await asyncio.wait_for(_late_result(session), 1)
        assert result.result == "The next reply is complete." and not result.background_progress


@pytest.mark.asyncio
async def test_cancel_ends_an_open_late_turn_and_its_shells_without_a_wake(tmp_path: Path) -> None:
    # Stop (cancel) ends the late turn and the shells it was tracking; neither may wake the chat.
    async with _started(tmp_path, spec_quiet_period_s=30) as harness:
        session = harness.session
        session.on_update({
            "sessionId": session.session_id,
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": "background"},
        })
        session._shells.track_unpolled("call-1", command="sleep 60")
        assert session.late_turn_open and session.background_shells_running

        partial = await session.cancel()

        # The partial reply comes back as a stopped wake result, not queued for a drain.
        assert partial is not None
        assert partial.stopped is True and partial.result == "background"
        assert partial.origin == "task-notification" and partial.wake_notice
        assert session.late_turn_open is False
        assert session.background_shells_running is False
        # An adapter can finish reporting its killed background task after
        # session/cancel. The old drain is gone; do not wedge the next send.
        session.on_update({"sessionId": session.session_id, **_text("stopped")})
        hook, _ = _recording_hook([_text_event("stopped child")])
        session.on_ext("opencode/session/child_update", {"rootSessionId": session.session_id}, hook)
        assert not session.late_followups_pending
        # The fake agent logs from its own process: wait until the cancel is on disk.
        for _ in range(1000):
            if "session/cancel" in _methods(harness.calls):
                break
            await asyncio.sleep(0.01)
        assert _methods(harness.calls).count("session/cancel") == 1
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(_late_result(session), timeout=0.3)
        assert any(isinstance(event, ResultEvent) and not event.is_error
                   for event in await _collect(harness, "next"))
        session.on_update({"sessionId": session.session_id, **_text("new background work")})
        assert session.late_turn_open


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("text", "shell_running", "monitor", "progress"),
    [
        # A Monitor event's status line while the replay shell still runs: progress.
        ("Second 8.7.2 run done. 3 runs left.", True, True, True),
        ("Both reviews are complete.", True, False, False),
        # The reply once nothing runs any more is the result.
        ("All six replays finished. 8.9.0 is faster.", False, False, False),
        # A question needs the person even while the work runs.
        ("The third run crashed. Should I rerun it?", True, True, False),
    ],
)
async def test_late_turn_is_background_progress_only_while_work_runs(
    tmp_path: Path, text: str, shell_running: bool, monitor: bool, progress: bool
) -> None:
    async with _started(tmp_path, spec_quiet_period_s=0.2) as harness:
        await _collect(harness)
        session = harness.session
        if shell_running:
            session._shells.track_unpolled("call-replay", command="./replay.sh")
        if monitor:
            session.on_update({"sessionId": session.session_id, "sessionUpdate": "tool_call",
                               "toolCallId": "monitor", "title": "Monitor"})
        session.on_update({"sessionId": session.session_id, **_text(text)})
        event = await asyncio.wait_for(_late_result(session), timeout=1.5)
        assert event.origin == "task-notification"
        assert event.background_progress is progress
        payload = event_to_json(event)
        assert payload is not None and payload.get("background_progress", False) is progress
        # The journal holds the same flag, so a reload draws what the live view drew.
        results = [record for record in SessionJournal.read(session._journal.path) if record.get("type") == "result"]
        assert results[-1].get("background_progress", False) is progress


async def _late_result(session: AcpSession) -> ResultEvent:
    # Only a result wakes the chat; the text chunk queued before Stop is not one.
    async for event in session.late_events():
        if isinstance(event, ResultEvent):
            return event
    raise AssertionError("late stream ended")


async def _next_late_event(session: AcpSession) -> object:
    async for event in session.late_events():
        return event
    raise AssertionError("late stream ended")


@pytest.mark.asyncio
async def test_cancel_empties_the_late_queue_so_a_new_drain_replays_nothing(tmp_path: Path) -> None:
    async with _started(tmp_path, spec_quiet_period_s=30) as harness:
        session = harness.session
        session.on_update({
            "sessionId": session.session_id,
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": "background"},
        })
        # A shell end and a chunk are queued but not drained when the user presses Stop.
        session._late_queue.put_nowait(ShellFinishedEvent(type="shell_finished", tool_use_id="call-1", ended_at=0.0))

        await session.cancel()

        # A new drain starts with nothing to replay: no stale chunk, no shell notice.
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(_next_late_event(session), timeout=0.3)


@pytest.mark.asyncio
async def test_cancel_with_nothing_running_sends_nothing(tmp_path: Path) -> None:
    async with _started(tmp_path) as harness:
        assert await harness.session.cancel() is None
        await asyncio.sleep(0.3)
        assert "session/cancel" not in _methods(harness.calls)


@pytest.mark.asyncio
async def test_foreground_cancel_keeps_tracked_shells_and_their_end_still_notifies(tmp_path: Path) -> None:
    # Stopping the foreground reasoning leaves the running shell tracked; its end is still a notice.
    async with _started(tmp_path, prompts=[{"steps": [{"await_cancel": True}]}]) as harness:
        session = harness.session

        async def run_turn() -> None:
            async for _event in session.prompt([{"type": "text", "text": "go"}], display="go"):
                pass

        turn = asyncio.create_task(run_turn())
        for _ in range(1000):
            if session.turn_running:
                break
            await asyncio.sleep(0.01)
        session._shells.track_unpolled("call-1", command="make dev")

        await session.cancel()
        assert session.background_shells_running is True
        await asyncio.wait_for(turn, timeout=5)

        session._end_shell("call-1", session._shells.release("call-1"), None)  # type: ignore[arg-type]

        async def first_shell_end() -> ShellFinishedEvent:
            async for event in session.late_events():
                if isinstance(event, ShellFinishedEvent):
                    return event
            raise AssertionError("late stream ended")

        end = await asyncio.wait_for(first_shell_end(), timeout=5)
        assert end.tool_use_id == "call-1"


@pytest.mark.asyncio
async def test_close_forgets_tracked_shells_and_pending_launch_commands(tmp_path: Path) -> None:
    async with _started(tmp_path) as harness:
        session = harness.session
        session._shells.track_unpolled("call-1", command="make dev")
        session._shell_commands["call-2"] = "sleep 60"

        await session.close()

        assert session._shells.tracking is False
        assert session._shell_commands == {}
        assert session.background_shells_running is False


@pytest.mark.asyncio
async def test_close_reports_zero_running_shells_to_the_host(tmp_path: Path) -> None:
    async with _started(tmp_path) as harness:
        session = harness.session
        counts: list[int] = []
        session.shells_hook = lambda: counts.append(session.running_shells)
        session._shells.track_unpolled("call-1", command="make dev")
        session._shells.track_unpolled("call-2", command="sleep 60")
        session._report_shells()
        assert counts == [2]

        await session.close()

        # The closed session runs nothing the chat row may keep showing.
        assert counts == [2, 0]
        assert session.running_shells == 0


@pytest.mark.asyncio
async def test_background_cancel_reports_zero_running_shells(tmp_path: Path) -> None:
    async with _started(tmp_path) as harness:
        session = harness.session
        counts: list[int] = []
        session.shells_hook = lambda: counts.append(session.running_shells)
        session._shells.track_unpolled("call-1", command="make dev")
        session._report_shells()

        await session.cancel()

        assert counts == [1, 0]


def test_shell_liveness_clear_stops_watching_every_shell() -> None:
    shells = ShellLiveness()
    assert shells.track_unpolled("call-1", command="make dev") is True
    shells.clear()
    assert shells.tracking is False
    assert shells.polling is False


@pytest.mark.asyncio
async def test_foreground_prompt_closes_open_late_turn_first(tmp_path: Path) -> None:
    async with _started(tmp_path, spec_quiet_period_s=5) as harness:
        harness.session.on_update({
            "sessionId": harness.session.session_id,
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": "background"},
        })
        assert harness.session.late_turn_open

        async def watch() -> ResultEvent:
            async for event in harness.session.late_events():
                if isinstance(event, ResultEvent):
                    return event
            raise AssertionError("late stream ended")

        watcher = asyncio.create_task(watch())
        await asyncio.sleep(0)
        events = await asyncio.wait_for(_collect(harness, "next"), timeout=5)
        late = await asyncio.wait_for(watcher, timeout=1)
        assert late.origin == "task-notification"
        assert late.wake_notice == _WAKE
        assert late.result == "background"
        assert harness.session.late_turn_open is False
        assert isinstance(events[-1], ResultEvent)
        assert events[-1].origin == ""


@pytest.mark.asyncio
async def test_update_for_other_session_is_ignored(tmp_path: Path) -> None:
    async with _started(tmp_path) as harness:
        harness.session.on_update({
            "sessionId": "someone-else",
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": "secret"},
        })
        assert harness.session.late_turn_open is False
        harness.session.on_update({
            "sessionId": harness.session.session_id,
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": "mine"},
        })
        assert harness.session.late_turn_open is True


@pytest.mark.asyncio
async def test_apply_sets_only_changed_options(tmp_path: Path) -> None:
    config = [
        _select("mode", "default", ["default", "acceptEdits", "plan"]),
        _select("model", "m1", ["m1", "m2"]),
    ]
    async with _started(tmp_path, config_options=config) as harness:
        await harness.session.apply(mode="auto", model="m2", thinking="")
        changed = [call for call in read_calls(harness.calls) if call["method"] == "session/set_config_option"]
        assert {(call["params"]["configId"], call["params"]["value"]) for call in changed} == {
            ("mode", "acceptEdits"),
            ("model", "m2"),
        }
        await harness.session.apply(mode="auto", model="m2", thinking="")
        again = [call for call in read_calls(harness.calls) if call["method"] == "session/set_config_option"]
        assert again == changed


@pytest.mark.asyncio
async def test_apply_unoffered_strict_mode_raises_and_sends_nothing(tmp_path: Path) -> None:
    config = [_select("mode", "default", ["default", "acceptEdits"])]
    async with _started(tmp_path, config_options=config) as harness:
        with pytest.raises(ModeNotApplied):
            await harness.session.apply(mode="plan", model="", thinking="")
        assert not any(call["method"] == "session/set_config_option" for call in read_calls(harness.calls))


@pytest.mark.asyncio
async def test_apply_unoffered_bypass_reports_status_and_keeps_current(tmp_path: Path) -> None:
    config = [_select("mode", "default", ["default", "acceptEdits"])]
    async with _started(tmp_path, config_options=config) as harness:
        events = await harness.session.apply(mode="bypass", model="", thinking="")
        assert events == [SystemStatusEvent(
            type="system",
            status="fake does not offer a mode for 'bypass'.",
        )]
        assert not any(call["method"] == "session/set_config_option" for call in read_calls(harness.calls))


@pytest.mark.asyncio
async def test_warm_session_mode_switch_failure_raises_before_any_prompt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A chat moved from bypass to normal must never run in bypass when the switch fails."""
    config = [_select("mode", "default", ["default", "bypassPermissions"])]
    async with _started(tmp_path, config_options=config) as harness:
        assert await harness.session.apply(mode="bypass", model="", thinking="") == []

        async def refuse(config_id: str, session_id: str, value: str, **_kwargs: Any) -> None:
            raise RequestError(-32602, "adapter says /Users/alice/settings.json is bad")

        monkeypatch.setattr(harness.connection.conn, "set_config_option", refuse)
        with pytest.raises(ModeNotApplied) as raised:
            await harness.session.apply(mode="normal", model="", thinking="")
        assert "alice" not in str(raised.value)
        # The adapter's error is not chained: a traceback logged for this would carry it.
        assert raised.value.__context__ is None
        assert not any(call["method"] == "session/prompt" for call in read_calls(harness.calls))


@pytest.mark.asyncio
async def test_failed_bypass_switch_reports_status_only(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    secret = "SECRET_CONFIG_789"
    caplog.set_level(logging.WARNING, logger="ciao.providers.acp.session")
    config = [_select("mode", "default", ["default", "bypassPermissions"])]
    async with _started(
        tmp_path,
        config_options=config,
        config_error=f"bad value {secret} in /Users/alice/settings.json",
    ) as harness:
        events = await harness.session.apply(mode="bypass", model="", thinking="")
        assert events == [SystemStatusEvent(type="system", status="fake could not set mode.")]
        assert secret not in repr(events)
        assert "/Users/alice" not in repr(events)
        assert secret not in caplog.text
        assert "could not set mode (RequestError)" in caplog.text


@pytest.mark.asyncio
async def test_failed_strict_switch_on_a_fresh_session_raises_with_no_adapter_text(
    tmp_path: Path,
) -> None:
    secret = "SECRET_CONFIG_790"
    # The adapter starts in bypass; auto resolves to default, which is a real switch.
    config = [_select("mode", "bypassPermissions", ["default", "bypassPermissions"])]
    async with _started(
        tmp_path,
        config_options=config,
        config_error=f"bad value {secret} in /Users/alice/settings.json",
    ) as harness:
        with pytest.raises(ModeNotApplied) as raised:
            await harness.session.apply(mode="auto", model="", thinking="")
        assert secret not in str(raised.value)
        assert "alice" not in str(raised.value)


_LEGACY_MODELS = [
    {"value": "claude-sonnet-4-6", "name": "Sonnet"},
    {"value": "claude-opus-4-8", "name": "Opus"},
]


def _model_select(options: list[dict[str, str]]) -> dict[str, Any]:
    return {
        "id": "model", "name": "model", "type": "select", "currentValue": "claude-sonnet-4-6",
        "options": options,
    }


def _model_set_calls(calls: Path) -> list[tuple[str, str]]:
    return [
        (c["params"]["configId"], c["params"]["value"])
        for c in read_calls(calls)
        if c["method"] == "session/set_config_option" and c["params"]["configId"] == "model"
    ]


@pytest.mark.asyncio
async def test_bare_tier_name_maps_to_its_offered_model(tmp_path: Path) -> None:
    config = [_select("mode", "default", ["default", "bypassPermissions"]), _model_select(_LEGACY_MODELS)]
    async with _started(tmp_path, config_options=config) as harness:
        events = await harness.session.apply(mode="normal", model="opus", thinking="")
        assert _model_set_calls(harness.calls) == [("model", "claude-opus-4-8")]
        assert events == []


@pytest.mark.asyncio
async def test_offered_full_id_is_set_exactly_even_with_a_bracket_variant(tmp_path: Path) -> None:
    offered = [*_LEGACY_MODELS, {"value": "claude-opus-4-8[1m]", "name": "Opus 1M"}]
    config = [_select("mode", "default", ["default", "bypassPermissions"]), _model_select(offered)]
    async with _started(tmp_path, config_options=config) as harness:
        events = await harness.session.apply(mode="normal", model="claude-opus-4-8[1m]", thinking="")
        assert _model_set_calls(harness.calls) == [("model", "claude-opus-4-8[1m]")]
        assert events == []


@pytest.mark.asyncio
async def test_unoffered_full_id_is_not_guessed_to_a_tier_variant(tmp_path: Path) -> None:
    """A full id the agent does not offer is never mapped to a tier's model: nothing is set."""
    config = [_select("mode", "default", ["default", "bypassPermissions"]), _model_select(_LEGACY_MODELS)]
    async with _started(tmp_path, config_options=config) as harness:
        events = await harness.session.apply(mode="normal", model="claude-opus-4-8[1m]", thinking="")
        assert _model_set_calls(harness.calls) == []
        assert [e.status for e in events] == ["fake does not offer the model 'claude-opus-4-8[1m]'."]


@pytest.mark.asyncio
async def test_unoffered_model_status_echoes_at_most_80_characters(tmp_path: Path) -> None:
    """The chat's model string is user-controlled, so the PWA-visible status line is capped."""
    config = [_select("mode", "default", ["default", "bypassPermissions"]), _model_select(_LEGACY_MODELS)]
    long_model = "z" * 300
    async with _started(tmp_path, config_options=config) as harness:
        events = await harness.session.apply(mode="normal", model=long_model, thinking="")
        assert _model_set_calls(harness.calls) == []
        assert [e.status for e in events] == [f"fake does not offer the model '{'z' * 80}'."]


@pytest.mark.asyncio
async def test_bare_tier_with_only_a_variant_offered_is_not_set(tmp_path: Path) -> None:
    """A bare tier is never mapped to a long-context variant: the default stands and one line says so."""
    config = [_select("mode", "default", ["default", "bypassPermissions"]),
              _model_select([{"value": "sonnet[1m]", "name": "Sonnet 1M"}])]
    async with _started(tmp_path, config_options=config) as harness:
        events = await harness.session.apply(mode="normal", model="sonnet", thinking="")
        assert _model_set_calls(harness.calls) == []
        assert [e.status for e in events] == ["fake does not offer the model 'sonnet'."]


@pytest.mark.asyncio
async def test_unoffered_model_is_reported_once_per_session(tmp_path: Path) -> None:
    config = [_select("mode", "default", ["default", "bypassPermissions"]), _model_select(_LEGACY_MODELS)]
    async with _started(tmp_path, config_options=config) as harness:
        first = await harness.session.apply(mode="normal", model="gpt-5.6", thinking="")
        second = await harness.session.apply(mode="normal", model="gpt-5.6", thinking="")
        assert first == [SystemStatusEvent(type="system", status="fake does not offer the model 'gpt-5.6'.")]
        assert second == []


@pytest.mark.asyncio
async def test_unoffered_models_share_one_status_line_per_session(tmp_path: Path) -> None:
    config = [_select("mode", "default", ["default", "bypassPermissions"]), _model_select(_LEGACY_MODELS)]
    async with _started(tmp_path, config_options=config) as harness:
        first = await harness.session.apply(mode="normal", model="haiku", thinking="")
        second = await harness.session.apply(mode="normal", model="gpt-5.6", thinking="")
        third = await harness.session.apply(mode="normal", model="claude-opus-4-1", thinking="")
        assert [e.status for e in first] == ["fake does not offer the model 'haiku'."]
        assert second == []
        assert third == []
        assert _model_set_calls(harness.calls) == []


@pytest.mark.asyncio
async def test_tier_without_an_offered_match_is_reported_once_and_not_sent(tmp_path: Path) -> None:
    config = [_select("mode", "default", ["default", "bypassPermissions"]), _model_select(_LEGACY_MODELS)]
    async with _started(tmp_path, config_options=config) as harness:
        first = await harness.session.apply(mode="normal", model="haiku", thinking="")
        second = await harness.session.apply(mode="normal", model="haiku", thinking="")
        assert [e.status for e in first] == ["fake does not offer the model 'haiku'."]
        assert second == []
        assert not any(c["method"] == "session/set_config_option" for c in read_calls(harness.calls))


@pytest.mark.asyncio
async def test_load_failure_creates_new_session_and_reports_replaced(tmp_path: Path) -> None:
    async with _started(
        tmp_path,
        resume="gone",
        initialize={"loadSession": True},
        load_error="missing",
        sessions=["fresh-1"],
    ) as harness:
        assert harness.replaced is True
        assert harness.session.session_id == "fresh-1"
        methods = _methods(harness.calls)
        assert methods.index("session/load") < methods.index("session/new")


@pytest.mark.asyncio
async def test_load_replay_rebuilds_missing_journal_but_not_live_queue(tmp_path: Path) -> None:
    async with _started(
        tmp_path,
        resume="old-session",
        initialize={"loadSession": True},
        load_replay=[_text("from-before-the-switch")],
    ) as harness:
        assert harness.replaced is False
        assert harness.session.session_id == "old-session"
        assert harness.session.late_turn_open is False
        path = journal_path(tmp_path / "runtime", "fake", "old-session")
        rows = SessionJournal.read(path)
        assert any(row.get("text") == "from-before-the-switch" for row in rows)
        events = await _collect(harness, "now")
        assert all(getattr(event, "text", None) != "from-before-the-switch" for event in events)


@pytest.mark.asyncio
async def test_a_load_replay_is_not_kept_when_the_journal_already_exists(tmp_path: Path) -> None:
    """A long session replays hundreds of MB; only a missing journal needs any of it."""
    path = journal_path(tmp_path / "runtime", "fake", "old-session")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('{"type":"user","text":"typed earlier"}\n', encoding="utf-8")
    before = path.read_text(encoding="utf-8")
    kept: list[int] = []
    original = AcpSession._try_load

    async def spy(self: AcpSession, *args: Any) -> Any:
        response, replay = await original(self, *args)
        kept.append(len(replay))
        return response, replay

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(AcpSession, "_try_load", spy)
        async with _started(
            tmp_path, resume="old-session", initialize={"loadSession": True},
            load_replay=[_text("replayed")] * 5,
        ) as harness:
            assert harness.session.session_id == "old-session"
    assert kept == [0]
    assert path.read_text(encoding="utf-8") == before


def _user_chunk(text: str, message_id: str | None = None, **extra: Any) -> dict[str, Any]:
    update: dict[str, Any] = {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": text}}
    if message_id is not None:
        update["messageId"] = message_id
    update.update(extra)
    return update


_CAPSULE = '[CIAO_CONTEXT_BEGIN]\n[Chat ID: "chat-1"]\n[CONTEXT] /secret/ws\n[CIAO_CONTEXT_END]\n\n'
_REPLAYED_TOOLS = [
    {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "thinking it over"}},
    {
        "sessionUpdate": "tool_call",
        "toolCallId": "call-1",
        "title": "Read notes.md",
        "kind": "read",
        "status": "pending",
        "rawInput": {"file_path": "notes.md"},
    },
    {"sessionUpdate": "tool_call_update", "toolCallId": "call-1", "status": "completed"},
]


@pytest.mark.asyncio
async def test_load_replay_journals_each_replayed_prompt_in_order(tmp_path: Path) -> None:
    """A journal rebuilt from a load replay holds the prompts the person typed, one row per
    message, in place among the replayed events, and none of the records the CLI wrote for
    itself (an envelope, a /model echo) nor the context capsule. A hidden continuation is
    journaled as the live path journals it."""
    from ciao.cli_envelopes import RELOAD_CONTINUE_PROMPT

    replay = [
        _user_chunk(_CAPSULE + "first question", "m1"),
        *_REPLAYED_TOOLS,
        _text("first answer"),
        _user_chunk("<task-notification><task-id>t1</task-id><status>completed</status></task-notification>"),
        _text(" noted"),
        # One message sent as two blocks is one prompt, its blocks joined by a newline.
        _user_chunk("second", "m3"),
        _user_chunk("question", "m3"),
        _text("second answer"),
        _user_chunk(RELOAD_CONTINUE_PROMPT, "m4"),
        _text("continued"),
        _user_chunk("/model opus", "m5"),
        _text("Set model to opus"),
        # Claude's slash command: the capsule went as a resource, which the adapter saved as a
        # link block and a <context ref> block; the load replays all three.
        _user_chunk("/review", "m6"),
        _user_chunk("ciaobot://context", "m6"),
        _user_chunk('\n<context ref="ciaobot://context">\n' + _CAPSULE + "\n</context>", "m6"),
        _text("third answer"),
        # A subagent's prompt is not the person's.
        _user_chunk("child prompt", "m7", _meta={"claudeCode": {"parentToolUseId": "call-1"}}),
        # Two messages back to back stay two prompts.
        _user_chunk("again", "m8"),
        _user_chunk("and again", "m9"),
        _text("last answer"),
    ]
    async with _started(
        tmp_path,
        resume="old-session",
        initialize={"loadSession": True},
        load_replay=replay,
    ) as harness:
        rows = SessionJournal.read(journal_path(tmp_path / "runtime", "fake", "old-session"))

    flow = [(row["type"], row.get("text")) for row in rows if row["type"] in ("user", "text_delta")]
    assert flow == [
        ("user", "first question"),
        ("text_delta", "first answer"),
        ("text_delta", " noted"),
        ("user", "second\nquestion"),
        ("text_delta", "second answer"),
        # Journaled as the live path journals it; the renderer hides it.
        ("user", RELOAD_CONTINUE_PROMPT),
        ("text_delta", "continued"),
        ("text_delta", "Set model to opus"),
        ("user", "/review"),
        ("text_delta", "third answer"),
        ("user", "again"),
        ("user", "and again"),
        ("text_delta", "last answer"),
    ]
    assert all(row == {"type": "user", "text": row["text"], "turn_origin": ""} for row in rows if row["type"] == "user")
    assert not any("CIAO_CONTEXT" in json.dumps(row) or "/secret/ws" in json.dumps(row) for row in rows)
    # The replayed thought and tool call are journaled as before, between the first prompt and its answer.
    kinds = [row["type"] for row in rows]
    first_user, first_answer = kinds.index("user"), kinds.index("text_delta")
    between = rows[first_user + 1 : first_answer]
    assert [row["type"] for row in between] == ["thinking", "tool_use", "tool_result"]
    assert between[0]["text"] == "thinking it over"
    assert between[1]["tool_use_id"] == between[2]["tool_use_id"] == "call-1"
    assert harness.replaced is False


@pytest.mark.asyncio
async def test_load_replay_groups_chunks_by_message_id_and_filters_each_block(tmp_path: Path) -> None:
    """Grouping relies on messageId (both real adapters stamp it): chunks without one are one
    message only while nothing else came between them. A CLI block in a message is dropped on
    its own and does not take the person's block with it."""
    replay = [
        _user_chunk("<system-reminder>x</system-reminder>"),
        _user_chunk("<bash-stdout>ok</bash-stdout>"),
        _user_chunk("typed after an envelope"),
        _text("one"),
        _user_chunk("again"),
        _text("two"),
        _user_chunk("and again"),
        _user_chunk("with an id", "m1"),
        _user_chunk(_CAPSULE + "slash plain capsule", "m2"),
        _text("three"),
    ]
    async with _started(
        tmp_path,
        resume="old-session",
        initialize={"loadSession": True},
        load_replay=replay,
    ):
        rows = SessionJournal.read(journal_path(tmp_path / "runtime", "fake", "old-session"))
    assert [(row["type"], row["text"]) for row in rows] == [
        ("user", "typed after an envelope"),
        ("text_delta", "one"),
        ("user", "again"),
        ("text_delta", "two"),
        ("user", "and again"),
        ("user", "with an id"),
        ("user", "slash plain capsule"),
        ("text_delta", "three"),
    ]


@pytest.mark.asyncio
async def test_load_replay_with_no_typed_prompt_journals_only_events(tmp_path: Path) -> None:
    async with _started(
        tmp_path,
        resume="old-session",
        initialize={"loadSession": True},
        load_replay=[_user_chunk("<bash-input>ls</bash-input>"), *_REPLAYED_TOOLS, _text("done")],
    ):
        rows = SessionJournal.read(journal_path(tmp_path / "runtime", "fake", "old-session"))
    assert [row["type"] for row in rows] == ["thinking", "tool_use", "tool_result", "text_delta"]


@pytest.mark.asyncio
async def test_session_meta_sent_on_new_load_and_resume(tmp_path: Path) -> None:
    meta = {"claudeCode": {"options": {"disallowedTools": ["CronCreate"]}}}
    expected_key = json.dumps(meta, sort_keys=True)

    async def meta_of(directory: Path, method: str, **kwargs: Any) -> None:
        async with _started(directory, session_meta=meta, **kwargs) as harness:
            assert harness.session.meta_key == expected_key
            logged = next(call["params"]["_meta"] for call in read_calls(harness.calls) if call["method"] == method)
            assert logged == meta

    await meta_of(tmp_path / "new", "session/new")
    await meta_of(
        tmp_path / "load",
        "session/load",
        resume="old",
        initialize={"loadSession": True},
    )
    await meta_of(
        tmp_path / "resume",
        "session/resume",
        resume="old",
        initialize={"loadSession": False, "sessionCapabilities": {"resume": {}}},
    )


@pytest.mark.asyncio
async def test_resume_when_load_is_unsupported(tmp_path: Path) -> None:
    async with _started(
        tmp_path,
        resume="kept",
        initialize={"loadSession": False, "sessionCapabilities": {"resume": {}}},
    ) as harness:
        assert harness.replaced is False
        assert harness.session.session_id == "kept"
        methods = _methods(harness.calls)
        assert "session/resume" in methods
        assert "session/new" not in methods
        assert "session/load" not in methods


@pytest.mark.asyncio
async def test_additional_directories_sent_only_when_advertised(tmp_path: Path) -> None:
    async with _started(
        tmp_path / "yes",
        additional_dirs=("/work/extra",),
        initialize={"sessionCapabilities": {"additionalDirectories": {}}},
    ) as harness:
        params = next(call["params"] for call in read_calls(harness.calls) if call["method"] == "session/new")
        assert params["additionalDirectories"] == ["/work/extra"]
    async with _started(tmp_path / "no", additional_dirs=("/work/extra",), initialize={}) as harness:
        params = next(call["params"] for call in read_calls(harness.calls) if call["method"] == "session/new")
        assert params["additionalDirectories"] is None


@pytest.mark.asyncio
async def test_crash_mid_turn_yields_fixed_error_and_logs_stderr(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    secret = "SECRET_CRASH_TOKEN_456"
    caplog.set_level(logging.WARNING, logger="ciao.providers.acp.session")
    steps = [{"update": _text("partial")}, {"crash": True}]
    async with _started(
        tmp_path,
        stderr=[f"adapter {secret} read /Users/alice/.config/agent.toml"],
        prompts=[{"steps": steps}],
    ) as harness:
        events = await _collect(harness)
        assert any(getattr(event, "text", None) == "partial" for event in events)
        result = events[-1]
        assert isinstance(result, ResultEvent)
        assert result.is_error is True
        # Raw adapter stderr never reaches a stream event; the event is a fixed sentence.
        assert result.result == "fake stopped unexpectedly."
        for event in events:
            assert secret not in repr(event)
            assert "/Users/alice" not in repr(event)
        # ...and the tail stays diagnosable in the log.
        assert secret in caplog.text


@pytest.mark.asyncio
async def test_failed_config_set_logs_exception_and_reports_fixed_status(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    secret = "SECRET_CONFIG_789"
    caplog.set_level(logging.WARNING, logger="ciao.providers.acp.session")
    config = [_select("mode", "default", ["default", "bypassPermissions"])]
    async with _started(
        tmp_path,
        config_options=config,
        config_error=f"bad value {secret} in /Users/alice/settings.json",
    ) as harness:
        events = await harness.session.apply(mode="bypass", model="", thinking="")
        assert events == [SystemStatusEvent(type="system", status="fake could not set mode.")]
        assert secret not in repr(events)
        assert "/Users/alice" not in repr(events)
        assert secret not in caplog.text
        assert "could not set mode (RequestError)" in caplog.text


def test_journal_skips_torn_last_line(tmp_path: Path) -> None:
    path = tmp_path / "journal.jsonl"
    journal = SessionJournal(path)
    journal.user("one")
    journal.event({"type": "text_delta", "text": "two"})
    assert SessionJournal.read(path) == [
        {"type": "user", "text": "one", "turn_origin": ""},
        {"type": "text_delta", "text": "two"},
    ]
    with path.open("ab") as handle:
        handle.write(b'{"type": "user", "text": "torn"}')
    assert SessionJournal.read(path) == [
        {"type": "user", "text": "one", "turn_origin": ""},
        {"type": "text_delta", "text": "two"},
    ]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX permission bits")
def test_journal_path_is_hashed_and_private(tmp_path: Path) -> None:
    session_id = "session/1"
    path = journal_path(tmp_path, "claude", session_id)
    digest = hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:32]
    assert path.name == f"{digest}.jsonl"
    assert path.parent.name == "claude"
    assert path.parent.parent.name == "acp-journal"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
    assert stat.S_IMODE(path.parent.parent.stat().st_mode) == 0o700


# -- AcpSession.on_ext and discard, without a live agent ------------------------------------------

class _NoConnection:
    alive = True
    agent_capabilities: Mapping[str, Any] = {}


def _bare_session(tmp_path: Path, spec: Any = None) -> AcpSession:
    from ciao.providers.acp.agents import OPENCODE

    return AcpSession(
        _NoConnection(),  # type: ignore[arg-type]
        spec or OPENCODE,
        session_id="ses_root",
        config_options=[],
        journal=SessionJournal(tmp_path / "journal.jsonl"),
        broker=PermissionBroker(lambda _event: None),
    )


@pytest.mark.asyncio
async def test_checkpoint_does_not_wait_for_reassigned_child_without_transcript_result(tmp_path: Path) -> None:
    from dataclasses import replace
    from ciao.providers.acp.agents import OPENCODE, OpencodeAcpProvider
    from ciao.providers.acp.normalize import UpdateNormalizer

    session = _bare_session(tmp_path, replace(OPENCODE, quiet_period_s=0.02))
    root = "ses_e0815d817ffeh7L7ocNuPWytBu"
    session.session_id = root
    session._normalizer = UpdateNormalizer(OPENCODE, root)
    provider = OpencodeAcpProvider(tmp_path)
    checkpoint = asyncio.Event()
    session._idle_checkpoint_hook = checkpoint.set
    seen: list[Any] = []

    async def watch() -> None:
        async for event in session.late_events():
            seen.append(event)

    watcher = asyncio.create_task(watch())
    fixture = Path(__file__).parent / "fixtures" / "acp" / "opencode_subagent_run.jsonl"
    lines = [json.loads(line) for line in fixture.read_text().splitlines()]
    created = next(line for line in lines if line.get("params", {}).get("status") == "created")
    launch = next(line for line in lines if line.get("params", {}).get("update", {}).get("status") == "completed")

    def feed(frame: dict[str, Any]) -> None:
        if frame.get("method") == "session/update":
            session.on_update(frame["params"])
        elif frame.get("method") == "opencode/session/child_update":
            session.on_ext(frame["method"], frame["params"], provider.ext_update)

    for frame in lines[:lines.index(created) + 1]:
        feed(frame)
    child_b = {**created["params"], "childSessionId": "ses_b", "title": "Other title"}
    feed({**created, "params": child_b})
    launch["params"]["update"]["rawOutput"]["metadata"]["sessionID"] = "ses_b"
    feed(launch)
    session._close_late()
    feed({**created, "params": {**created["params"], "status": "completed"}})
    await asyncio.sleep(0.1)
    assert session.running_agents == 1
    assert checkpoint.is_set()
    checkpoint.clear()
    feed({**created, "params": {**child_b, "status": "completed"}})
    await asyncio.wait_for(checkpoint.wait(), 2)
    ends = [event for event in seen if isinstance(event, ShellFinishedEvent)]
    assert len(ends) == 2
    assert any(event.tool_use_id == f"child:{created['params']['childSessionId']}" for event in ends)
    watcher.cancel()
    with pytest.raises(asyncio.CancelledError):
        await watcher


def _recording_hook(events: list[Any] | None = None):
    calls: list[tuple[str, Any]] = []

    def hook(_normalizer: Any, method: str, payload: Any) -> list[Any]:
        calls.append((method, payload))
        return list(events or [])

    return hook, calls


def _text_event(text: str) -> Any:
    from ciao.models import AssistantTextDelta

    return AssistantTextDelta(type="text", text=text, parent_tool_use_id=None)


@pytest.mark.asyncio
async def test_on_ext_during_replay_is_not_delivered(tmp_path: Path) -> None:
    session = _bare_session(tmp_path)
    hook, calls = _recording_hook([_text_event("replayed")])
    session._replaying = True
    session.on_ext("opencode/session/child_update", {"rootSessionId": "ses_root"}, hook)
    assert calls == []
    assert session._queue.empty() and session._late_queue.empty()
    assert session.late_turn_open is False
    session._replaying = False
    session.on_ext("opencode/session/child_update", {"rootSessionId": "ses_root"}, hook)
    assert len(calls) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [["not", "a", "mapping"], "text", None, 7])
async def test_on_ext_non_mapping_payload_is_ignored(tmp_path: Path, payload: Any) -> None:
    session = _bare_session(tmp_path)
    hook, calls = _recording_hook([_text_event("x")])
    session.on_ext("opencode/session/child_update", payload, hook)
    assert calls == []
    assert session._queue.empty() and session._late_queue.empty()
    assert session.late_turn_open is False


@pytest.mark.asyncio
async def test_on_ext_during_a_prompt_goes_to_the_turn_queue(tmp_path: Path) -> None:
    session = _bare_session(tmp_path)
    hook, _calls = _recording_hook([_text_event("in turn")])
    session._prompt_active = True
    session.on_ext("opencode/session/child_update", {"rootSessionId": "ses_root"}, hook)
    assert session._queue.get_nowait().text == "in turn"
    assert session._late_queue.empty()
    assert session.late_turn_open is False


@pytest.mark.asyncio
async def test_on_ext_after_a_turn_opens_a_late_turn(tmp_path: Path) -> None:
    session = _bare_session(tmp_path)
    hook, _calls = _recording_hook([_text_event("late")])
    session.on_ext("opencode/session/child_update", {"rootSessionId": "ses_root"}, hook)
    assert session.late_turn_open is True
    assert session._queue.empty()
    assert session._late_queue.get_nowait().text == "late"
    session._close_late()


def _codex_session(tmp_path: Path) -> tuple[AcpSession, Any]:
    from ciao.providers.acp.agents import CODEX, CodexAcpProvider

    provider = CodexAcpProvider(tmp_path)
    session = _bare_session(tmp_path, CODEX)
    provider._session = session  # type: ignore[assignment]
    return session, provider


def _late_state(session: AcpSession) -> tuple[bool, int]:
    return session.late_turn_open, session._late_queue.qsize()


@pytest.mark.asyncio
@pytest.mark.parametrize("prompt_active", [False, True])
async def test_auth_status_update_leaves_the_late_turn_alone(tmp_path: Path, prompt_active: bool) -> None:
    session, provider = _codex_session(tmp_path)
    session._prompt_active = prompt_active
    before = _late_state(session)
    session.on_ext("auth/status_update", {"state": "authenticated", "accounts": []}, provider.ext_update)
    assert _late_state(session) == before
    assert session._queue.qsize() == 0
    assert provider.background_work_outstanding is False


@pytest.mark.asyncio
async def test_child_update_with_output_still_opens_a_substantive_late_turn(tmp_path: Path) -> None:
    from ciao.providers.acp.agents import OpencodeAcpProvider

    provider = OpencodeAcpProvider(tmp_path)
    session = _bare_session(tmp_path)
    child = {
        "rootSessionId": "ses_root", "childSessionId": "ses_child", "parentSessionId": "ses_root",
        "depth": 1, "type": "update",
        "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "child says"}},
    }
    session.on_ext("opencode/session/child_update", child, provider.ext_update)
    assert session.late_turn_open is True
    session._close_late()
    # Substantive: the close emits the late turn's own result, which a bare notification never does.
    assert any(isinstance(event, ResultEvent) for event in _drain(session._late_queue))


@pytest.mark.asyncio
async def test_child_update_that_yields_no_events_does_not_open_a_late_turn(tmp_path: Path) -> None:
    from ciao.providers.acp.agents import OpencodeAcpProvider

    provider = OpencodeAcpProvider(tmp_path)
    session = _bare_session(tmp_path)
    # A child of another session is not this chat's: the provider drops it.
    other = {"rootSessionId": "ses_other", "childSessionId": "ses_c", "parentSessionId": "ses_other", "type": "status", "status": "created"}
    session.on_ext("opencode/session/child_update", other, provider.ext_update)
    assert session.late_turn_open is False
    assert session._late_queue.qsize() == 0


def _drain(queue: Any) -> list[Any]:
    items = []
    while not queue.empty():
        items.append(queue.get_nowait())
    return items


@pytest.mark.asyncio
async def test_child_compaction_through_on_ext_is_not_reported_by_the_parent(tmp_path: Path) -> None:
    from ciao.models import ContextCompactedEvent
    from ciao.providers.acp.agents import OpencodeAcpProvider

    provider = OpencodeAcpProvider(tmp_path)
    session = _bare_session(tmp_path)
    session._prompt_active = True
    compaction = {
        "rootSessionId": "ses_root", "childSessionId": "ses_child", "parentSessionId": "ses_root",
        "depth": 1, "type": "update",
        "update": {"sessionUpdate": "compaction_update", "compactionId": "c1", "status": "completed"},
    }
    session.on_ext("opencode/session/child_update", compaction, provider.ext_update)
    # The parent's next update must not report the child's compaction.
    session.on_update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "p"}})
    queued = []
    while not session._queue.empty():
        queued.append(session._queue.get_nowait())
    assert not any(isinstance(event, ContextCompactedEvent) for event in queued)


@pytest.mark.asyncio
async def test_discard_deletes_when_the_agent_advertises_delete(tmp_path: Path) -> None:
    deleted: list[str] = []
    closed: list[str] = []

    class _Conn:
        alive = True
        agent_capabilities = {"sessionCapabilities": {"delete": {}, "close": {}}}

        class conn:  # noqa: N801 — stands in for the SDK connection
            @staticmethod
            async def delete_session(session_id: str, **_kwargs: Any) -> None:
                deleted.append(session_id)

            @staticmethod
            async def close_session(session_id: str, **_kwargs: Any) -> None:
                closed.append(session_id)

    session = _bare_session(tmp_path)
    session._connection = _Conn()  # type: ignore[assignment]
    await session.discard()
    assert (deleted, closed) == (["ses_root"], [])


@pytest.mark.asyncio
async def test_discard_closes_when_delete_is_not_advertised_and_never_raises(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    closed: list[str] = []

    class _Conn:
        alive = True
        agent_capabilities = {"sessionCapabilities": {"close": {}}}

        class conn:  # noqa: N801
            @staticmethod
            async def close_session(session_id: str, **_kwargs: Any) -> None:
                closed.append(session_id)

            @staticmethod
            async def delete_session(session_id: str, **_kwargs: Any) -> None:  # pragma: no cover
                raise AssertionError("delete is not advertised")

    session = _bare_session(tmp_path)
    session._connection = _Conn()  # type: ignore[assignment]
    await session.discard()
    assert closed == ["ses_root"]

    class _Failing:
        alive = True
        agent_capabilities = {"sessionCapabilities": {"delete": {}}}

        class conn:  # noqa: N801
            @staticmethod
            async def delete_session(session_id: str, **_kwargs: Any) -> None:
                raise RuntimeError("/private/secret-path failed with token sk-123")

    session._connection = _Failing()  # type: ignore[assignment]
    caplog.set_level(logging.WARNING)
    await session.discard()  # no raise
    assert "secret-path" not in caplog.text and "sk-123" not in caplog.text
    assert "RuntimeError" in caplog.text


@pytest.mark.asyncio
async def test_a_prompt_closes_a_progress_only_late_turn_with_no_result_row(tmp_path: Path) -> None:
    from ciao.models import AssistantTextDelta

    session = _bare_session(tmp_path)
    # A background subagent's nested reply between turns: progress, not the agent's own reply.
    session._touch_late([AssistantTextDelta(type="text_delta", text="child says", parent_tool_use_id="call")],
                        substantive=True)
    assert session.late_turn_open and not session.own_late_turn_open
    session._begin_prompt("person")
    assert not session.late_turn_open
    queued = []
    while not session._late_queue.empty():
        queued.append(session._late_queue.get_nowait())
    assert not any(isinstance(event, ResultEvent) for event in queued)
    assert "task-notification" not in session._journal.path.read_text()


@pytest.mark.asyncio
async def test_a_prompt_still_closes_the_agents_own_late_reply_with_its_result(tmp_path: Path) -> None:
    from ciao.models import AssistantTextDelta

    session = _bare_session(tmp_path)
    session._touch_late([AssistantTextDelta(type="text_delta", text="my own reply")], substantive=True)
    assert session.own_late_turn_open
    session._begin_prompt("person")
    queued = []
    while not session._late_queue.empty():
        queued.append(session._late_queue.get_nowait())
    assert any(isinstance(event, ResultEvent) and event.origin == "task-notification" for event in queued)


@pytest.mark.asyncio
async def test_a_request_queued_while_a_turn_starts_joins_that_turn(tmp_path: Path) -> None:
    """Nothing reads the late queue during a prompt, so a background agent's request would wait it out."""
    options = [{"optionId": "once", "kind": "allow_once", "name": "Once"}]
    async with _started(tmp_path) as harness:
        def ask(call_id: str) -> asyncio.Task[dict[str, Any]]:
            return asyncio.create_task(harness.broker.request(
                harness.session.session_id, {"toolCallId": call_id, "title": "Tool"}, options))

        answered, waiting = ask("answered"), ask("waiting")
        await asyncio.sleep(0)
        first, second = harness.broker.pending_events()
        harness.broker.respond(first.request_id, True)
        events = await _collect(harness, approve=True)
        shown = [event.request_id for event in events if isinstance(event, PermissionRequestEvent)]
        assert shown == [second.request_id]
        assert await answered == await waiting == {"outcome": "selected", "optionId": "once"}
