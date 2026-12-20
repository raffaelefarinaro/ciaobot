"""AG-UI 1.0: validate inputs and produce one canonical event sequence per run."""

from __future__ import annotations

import json
import time
from typing import Any
from uuid import uuid4

from ag_ui.core import PROTOCOL_VERSION, BaseEvent, Event, RunAgentInput, TokenUsage, UserMessage
from pydantic import TypeAdapter

_EVENT: TypeAdapter[BaseEvent] = TypeAdapter(Event)
_USAGE_KEYS = {
    "input_tokens": ("input_tokens",),
    "output_tokens": ("output_tokens",),
    "total_tokens": ("total_tokens",),
    "reasoning_tokens": ("reasoning_tokens", "thought_tokens"),
    "cached_input_tokens": ("cached_input_tokens", "cache_read_input_tokens", "cached_read_tokens"),
    "cache_write_input_tokens": ("cache_write_input_tokens", "cache_creation_input_tokens", "cached_write_tokens"),
}


def run_message(frame: dict, chat_id: str) -> dict:
    """Only the last user message supplies a prompt. History and authority stay server-side."""
    run = RunAgentInput.model_validate(frame, by_alias=True, by_name=False)
    if "type" in frame or run.protocol_version not in (None, PROTOCOL_VERSION):
        raise ValueError("unsupported run")
    if run.thread_id != chat_id or not run.run_id or not run.messages:
        raise ValueError("invalid run")
    user = run.messages[-1]
    if not isinstance(user, UserMessage) or not isinstance(user.content, str):
        raise ValueError("expected user text")
    props = run.forwarded_props if run.forwarded_props is not None else {}
    if not isinstance(props, dict) or not isinstance(props.get("ciao", {}), dict):
        raise ValueError("invalid forwardedProps")
    options = props.get("ciao", {})
    send_id = options.get("send_id", run.run_id)
    if not isinstance(send_id, str) or not send_id:
        raise ValueError("invalid send_id")
    return {**options, "text": user.content, "run_id": run.run_id, "send_id": send_id}


def _event(kind: str, **fields: Any) -> dict:
    model = _EVENT.validate_python({"type": kind, "timestamp": time.time_ns() // 1_000_000, **fields})
    return model.model_dump(mode="json", by_alias=True, exclude_none=True)


def control(payload: dict) -> dict:
    value = dict(payload)
    kind = value.pop("type")
    if kind == "error":
        return _event("RUN_ERROR", message=value.pop("message"), ciao=value)
    return _event("CUSTOM", name=f"ciao.{kind}", value=value)


def _arguments(summary: str) -> str:
    # ACP often exposes only a display summary. Do not claim it is structured input.
    if summary:
        try:
            if isinstance(json.loads(summary), dict):
                return summary
        except (ValueError, RecursionError):
            pass
    return json.dumps({"input": summary} if summary else {}, ensure_ascii=False)


def _usage(counts: dict, model: str = "") -> list[TokenUsage] | None:
    tokens = {}
    for key, aliases in _USAGE_KEYS.items():
        value = next((counts[k] for k in aliases if k in counts), None)
        try:
            if value is not None and 0 <= int(value) <= 2**53 - 1:
                tokens[key] = int(value)
        except (ValueError, TypeError, OverflowError):
            continue
    return [TokenUsage.model_validate({**tokens, "model": model or None})] if tokens else None


class Conversation:
    """One stream can run several queued turns. Messages are local to their speaker."""

    def __init__(self, chat_id: str = "", run_id: str = "", *, activity_only: bool = False) -> None:
        self.chat_id = chat_id
        self.activity_only = activity_only
        self.next_run_id = run_id
        self.run_id = ""
        self.messages: dict[str, tuple[str, str, str]] = {}
        self.children: dict[str, str] = {}
        self.calls: dict[tuple[str, str], str] = {}
        self.call_parents: dict[str, str] = {}
        self.counts: dict = {}

    def _close_message(self, speaker: str) -> list[dict]:
        current = self.messages.pop(speaker, None)
        if current is None:
            return []
        kind, message, _ = current
        args = dict(messageId=message, subagentRunId=speaker or None)
        if kind == "thinking":
            return [_event("REASONING_MESSAGE_END", **args), _event("REASONING_END", **args)]
        return [_event("TEXT_MESSAGE_END", **args)]

    def _child(self, call: str, parent: str = "", name: str = "Agent") -> list[dict]:
        if not call or call in self.children:
            return []
        self.children[call] = parent
        return [_event("SUBAGENT_STARTED", subagentRunId=call, name=name,
                       parentToolCallId=call, parentSubagentRunId=parent or None)]

    def _end_child(self, call: str, error: str = "", *, suspended: bool = False) -> list[dict]:
        events = []
        self.children.pop(call)
        for child, parent in list(self.children.items()):
            if parent == call and child in self.children:
                events.extend(self._end_child(child, error, suspended=suspended))
        events.extend(self._close_message(call))
        if error:
            events.append(_event("SUBAGENT_ERROR", subagentRunId=call, message=error))
        else:
            events.append(_event("SUBAGENT_FINISHED", subagentRunId=call,
                                 outcome={"type": "suspended" if suspended else "success"}))
        return events

    def finish(self) -> list[dict]:
        """A cancelled stream or activity batch can end without a provider result."""
        if not self.run_id and not self.activity_only:
            return []
        return self._terminal(None)

    def _terminal(self, value: dict | None, *, error: bool = False) -> list[dict]:
        events = self._close_message("")
        while self.children:
            events.extend(self._end_child(next(iter(self.children)), suspended=True))
        if self.activity_only:
            return events
        result = value or {}
        usage = _usage({**self.counts, **(result.get("usage") or {})}, result.get("effective_model", ""))
        if error:
            events.append(_event("RUN_ERROR", message=result.pop("message"), ciao=result, usage=usage))
        elif result.get("is_error") and not result.get("stopped"):
            # A provider may flag a user cancellation as an error. Match the
            # drive loop's precedence and keep that case out of failure/retry.
            text = result.get("text") or ""
            events.append(_event("RUN_ERROR", message=text if text.strip() else "The turn failed.",
                                 ciao=result, usage=usage))
        else:
            cancelled = value is None or result.get("stopped")
            events.append(_event("RUN_FINISHED", threadId=self.chat_id, runId=self.run_id,
                                 result=value, usage=usage, outcome={"type": "cancelled" if cancelled else "success"}))
        self.run_id = ""
        self.calls.clear()
        self.call_parents.clear()
        self.counts.clear()
        return events

    def publish(self, payload: dict) -> list[dict]:
        value = dict(payload)
        kind = value.pop("type")
        events: list[dict] = []
        if kind not in {"user_echo", "wake_notice", "thinking", "text_delta", "tool_use",
                        "tool_result", "token_usage", "result", "error"}:
            return [control(payload)]
        if kind == "user_echo" and self.run_id:
            # A pass that ended without a result must not borrow the queued
            # turn's terminal, message IDs, or accumulated usage.
            events.extend(self.finish())
        if not self.run_id and not self.activity_only:
            self.run_id = self.next_run_id or value.get("send_id") or uuid4().hex
            self.next_run_id = ""
            events.append(_event("RUN_STARTED", threadId=self.chat_id, runId=self.run_id,
                                 protocolVersion=PROTOCOL_VERSION))
        if kind in {"result", "error"}:
            return events + self._terminal(value, error=kind == "error")
        if kind in {"user_echo", "wake_notice", "token_usage"}:
            if kind == "token_usage":
                self.counts.update(value)
            return events + [control(payload)]

        parent = value.get("parent_tool_use_id") or ""
        if kind == "tool_result" and not parent:
            parent = self.call_parents.get(value.get("tool_use_id", ""), "")
            if parent:
                value["parent_tool_use_id"] = parent
        events.extend(self._child(parent))
        if kind in {"thinking", "text_delta"}:
            phase = value.get("phase", "")
            current = self.messages.get(parent)
            prefix = "REASONING_MESSAGE" if kind == "thinking" else "TEXT_MESSAGE"
            if not current or current[0] != kind or current[2] != phase:
                events.extend(self._close_message(parent))
                message = uuid4().hex
                self.messages[parent] = kind, message, phase
                if kind == "thinking":
                    events.append(_event("REASONING_START", messageId=message, subagentRunId=parent or None))
                events.append(_event(prefix + "_START", messageId=message, subagentRunId=parent or None,
                                     role="reasoning" if kind == "thinking" else "assistant"))
            message = self.messages[parent][1]
            events.append(_event(prefix + "_CONTENT", messageId=message, subagentRunId=parent or None,
                                 delta=value.pop("text"), ciao=value))
            return events

        events.extend(self._close_message(parent))
        name = value.get("tool_name", "")
        call = value.pop("tool_use_id", "")
        if not call and kind == "tool_result":
            call = self.calls.pop((parent, name), "")
        call = call or uuid4().hex
        args = dict(toolCallId=call, subagentRunId=parent or None)
        if kind == "tool_use":
            self.calls[parent, name] = call
            if parent:
                self.call_parents[call] = parent
            value.pop("tool_name", None)
            events.extend([
                _event("TOOL_CALL_START", **args, toolCallName=name or "tool", ciao=value),
                _event("TOOL_CALL_ARGS", **args, delta=_arguments(value.get("tool_input", ""))),
                _event("TOOL_CALL_END", **args),
            ])
            if name.strip().lower() in {"agent", "task", "subagent"}:
                events.extend(self._child(call, parent, name))
        else:
            detail = value.pop("detail", "")
            status = value.get("subagent_status")
            if status:
                events.extend(self._child(call, parent, name or "Agent"))
            if call in self.children and (status or not value.get("background")):
                failed = value.get("is_error") or status in {"failed", "interrupted", "cancelled"}
                events.extend(self._end_child(call, (detail or status or "failed") if failed else ""))
            events.append(_event("TOOL_CALL_RESULT", **args, messageId=uuid4().hex,
                                 role="tool", content=detail, ciao=value))
        return events
