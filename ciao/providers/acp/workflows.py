"""Claude Code's local Workflow journals, joined to calls in one ACP session.

The adapter reports only the wrapper. Its CLI records the launch in the root
session and writes the actual child rounds to a separate append-only journal.
Neither transcriptDir nor any other value in a response is a path to open.
"""

from __future__ import annotations

import json
import os
import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterator

from ciao import claude_sessions, cli_envelopes
from ciao.models import ToolUseEvent
from ciao.os_support.folder_io import open_chain, read_regular
from ciao.providers.acp.normalize import bounded_text

POLL_SECONDS = 1.0
LAUNCH_POLLS = 60
TERMINAL_POLLS = 3
MAX_POLLS = 24 * 60 * 60
MAX_RUNS = 32
RECENT_CALLS = 256
_MAX_CHILDREN = 256
_HISTORY_BYTES = 32 << 20
_POLL_BYTES = 4 << 20
_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")


def _id(value: object) -> str:
    return value if isinstance(value, str) and _ID.fullmatch(value) else ""


@dataclass
class _Cursor:
    offset: int = 0
    modified: float = 0.0

    def rows(self, project: Path, *parts: str, limit: int = _POLL_BYTES) -> Iterator[dict[str, Any]]:
        """Only new complete lines, from a bounded tail of a regular file in this project."""
        def seek(fd: int, info: os.stat_result) -> None:
            if info.st_nlink != 1:
                raise OSError
            self.modified = info.st_mtime
            self.offset = max(self.offset if self.offset <= info.st_size else 0, info.st_size - limit)
            os.lseek(fd, self.offset, os.SEEK_SET)

        try:
            directory, _ = open_chain(str(project.parent), (project.name, *parts))
            try:
                data, _ = read_regular(directory, parts[-1], limit, validate_open=seek)
            finally:
                os.close(directory)
        except (OSError, NotImplementedError):
            return
        end = data.rfind(b"\n") + 1
        self.offset += end
        for line in data[:end].splitlines():
            if len(parts) == 1 and b"local_workflow" not in line and b"task_notification" not in line:
                continue
            try:
                row = json.loads(line)
            except (ValueError, RecursionError):
                continue
            if isinstance(row, dict):
                yield row


def child_event(call: str, child: str, *, label: str = "", status: str = "") -> ToolUseEvent:
    return ToolUseEvent(
        type="tool_result" if status else "tool_use",
        tool_use_id=f"workflow:{call}:{child}", parent_tool_use_id=call, workflow_tool_use_id=call,
        tool_name="" if status else "Agent", tool_input="" if status else f"[Workflow] {label}",
        subagent_status=status, is_error=status != "completed" if status else None,
    )


@dataclass
class _Run:
    task: str
    run: str
    cursor: _Cursor = field(default_factory=_Cursor)
    children: dict[str, str] = field(default_factory=dict)
    ended: bool = False

    def events(self, project: Path, session: str, call: str, *, history: bool) -> Iterator[ToolUseEvent]:
        for row in self.cursor.rows(project, session, "subagents", "workflows", self.run, "journal.jsonl"):
            kind = row.get("type")
            child = _id(row.get("agentId"))
            if (not child or row.get("sessionId", session) != session or self.children.get(child)
                    or kind not in ("started", "result", "error", "failed")):
                continue
            if child not in self.children:
                if len(self.children) >= _MAX_CHILDREN:
                    continue
                self.children[child] = ""
                label = bounded_text(row.get("label")).strip() if kind == "started" else ""
                yield child_event(call, child, label=label or f"Agent {len(self.children)}")
            if kind != "started":
                failed = (kind != "result" or row.get("isError") or row.get("is_error")
                          or row.get("error") or row.get("status") == "failed")
                self.children[child] = "failed" if failed else "completed"
                yield child_event(call, child, status=self.children[child])
        if history and self.ended:
            # A wrapper completion without a child's own outcome cannot prove success.
            for child, status in self.children.items():
                if not status:
                    self.children[child] = "interrupted"
                    yield child_event(call, child, status="interrupted")


class WorkflowLog:
    def __init__(self, cwd: Path, session: str):
        self.project = claude_sessions._get_project_dir(claude_sessions._canonicalize_path(str(cwd)))
        self.session = session
        self.parent = _Cursor()
        self.runs: dict[str, _Run] = {}

    def poll(self, calls: set[str], *, history: bool = False) -> list[ToolUseEvent]:
        if not claude_sessions.validate_uuid(self.session):
            return []
        limit = _HISTORY_BYTES if history else _POLL_BYTES
        for row in self.parent.rows(self.project, self.session + ".jsonl", limit=limit):
            if row.get("type") != "user" or row.get("sessionId") != self.session or row.get("isSidechain"):
                continue
            message = row.get("message")
            content = message.get("content") if isinstance(message, dict) else None
            if row.get("turnOrigin") == "task_notification" and isinstance(content, str):
                for fields, _ in cli_envelopes.envelope_notifications(content):
                    owner = self.runs.get(fields.get("tool-use-id", ""))
                    if (owner and fields.get("task-id") == owner.task
                            and fields.get("status") in ("completed", "failed", "killed", "stopped")):
                        owner.ended = True
                continue
            result = row.get("toolUseResult")
            if (not isinstance(result, dict) or result.get("taskType") != "local_workflow"
                    or result.get("status") != "async_launched" or not isinstance(content, list)):
                continue
            run, task = _id(result.get("runId")), _id(result.get("taskId"))
            expected = self.project / self.session / "subagents" / "workflows" / run
            if not run or not task or result.get("transcriptDir", str(expected)) != str(expected):
                continue
            for block in content:
                if isinstance(block, dict) and block.get("type") == "tool_result" and not block.get("is_error"):
                    call = _id(block.get("tool_use_id"))
                    if call and call in calls:
                        self.runs.setdefault(call, _Run(task, run))
        return [event for call, owner in self.runs.items() if call in calls
                for event in owner.events(self.project, self.session, call, history=history)]


def history_rows(cwd: Path, session: str, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Backfill older wrappers. Keep persisted outcomes even after native files disappear."""
    from ciao.web.chat_broker import event_to_json

    wrappers: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        if row.get("type") == "tool_use" and row.get("tool_name") == "Workflow":
            row.pop("tool_input", None)
            if call := _id(row.get("tool_use_id")):
                wrappers.setdefault(call, [])
    if not wrappers:
        return rows
    stopped = {_id(row.get("tool_use_id")) for row in rows if row.get("type") == "workflow_stopped"}
    recorded = {}
    ordinary = []
    for row in rows:
        owner = _id(row.get("workflow_tool_use_id"))
        if owner in wrappers:
            recorded[row.get("type"), row.get("tool_use_id")] = len(wrappers[owner])
            wrappers[owner].append(row)
        else:
            ordinary.append(row)
    recover = set(list(wrappers)[-MAX_RUNS:]) - stopped
    log = WorkflowLog(cwd, session)
    updates = log.poll(recover, history=True) if recover else []
    reconciling = 0 <= time.time() - log.parent.modified < TERMINAL_POLLS * POLL_SECONDS
    for event in updates:
        if (reconciling and event.subagent_status == "interrupted"
                and ("tool_use", event.tool_use_id) in recorded):
            # A live reader already owns the card. Give it its final polls before inferring a
            # missing result here, too. An abandoned journal still settles after the grace period.
            continue
        payload = event_to_json(event)
        if payload and event.workflow_tool_use_id:
            group = wrappers[event.workflow_tool_use_id]
            at = recorded.get((event.type, event.tool_use_id))
            if at is None:
                group.append(payload)
            elif (group[at].get("subagent_status") == "interrupted"
                  and event.subagent_status in ("completed", "failed")):
                # A late provider verdict supersedes an inferred interruption, never an explicit Stop.
                group[at] = payload
    # Group under the launch even when a child first appeared during a later prompt.
    ordered = []
    for row in ordinary:
        ordered.append(row)
        if row.get("type") == "tool_use" and row.get("tool_name") == "Workflow":
            ordered.extend(wrappers.pop(_id(row.get("tool_use_id")), []))
    return ordered
