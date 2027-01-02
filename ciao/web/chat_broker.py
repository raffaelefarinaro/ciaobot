"""In-memory broker for per-chat streaming responses.

Purpose: decouple the SDK streaming task from the WebSocket lifecycle so that
closing the app (or a flaky network) does not abort an in-flight response. Any
number of WS clients can subscribe to the same chat's stream; new subscribers
receive a replay of buffered events (so the UI can re-attach seamlessly).
"""

from __future__ import annotations

import asyncio
import logging
import re
import shlex
import threading
import time
import uuid
from collections import deque
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Callable, Coroutine, NamedTuple

from ciao.execution_modes import MODE_RANK
from ciao.web.commands import RepoSkillScope
from ciao.web.conversation_events import Conversation, control
from ciao.models import (
    ManagedMcpAttachment,
    AssistantTextDelta,
    ChildRoundEvent,
    ContextCompactedEvent,
    ModelCapabilityQuestionEvent,
    ShellFinishedEvent,
    WakeNoticeEvent,
    ModelChangedEvent,
    PermissionRequestEvent,
    PromptParts,
    PromptCancelledEvent,
    ResultEvent,
    StreamEvent,
    SystemStatusEvent,
    ThinkingEvent,
    TokenUsageEvent,
    ToolUseEvent,
    verified_prompt_parts,
)

logger = logging.getLogger(__name__)


# Shared by ChatStream's live `_pending` list and ProjectChatManager's
# persisted `chat.pending_queue` (the parked queue used once a stream tears
# down mid-error/question-pause/retry) so reorder/edit/remove behave
# identically whether or not a live stream exists for the chat.
def reorder_pending_list(
    items: list[dict], entry_id: str, before_id: str | None = None
) -> bool:
    """Move the entry with ``entry_id`` just before ``before_id`` in ``items``.

    If ``before_id`` is None, move to the end. Returns True on success.
    """
    src_idx = next((i for i, p in enumerate(items) if p.get("id") == entry_id), -1)
    if src_idx == -1:
        return False
    item = items.pop(src_idx)
    if before_id is None:
        items.append(item)
        return True
    dst_idx = next((i for i, p in enumerate(items) if p.get("id") == before_id), -1)
    if dst_idx == -1:
        # Target vanished; keep the item at the end rather than dropping it.
        items.append(item)
        return False
    items.insert(dst_idx, item)
    return True


def edit_pending_list(
    items: list[dict], entry_id: str, text: str, images: list[str] | None = None
) -> bool:
    """Update text and images of the entry with ``entry_id`` in ``items``."""
    for item in items:
        if item.get("id") == entry_id:
            # An edited wake may still contain its original text. Clearing its
            # display origin must not promote it to human archive evidence.
            item["evidence_excluded"] = excludes_queue_evidence(item)
            item["text"] = text
            item["images"] = list(images or [])
            item.pop("origin", None)
            item.pop("prompt_parts", None)
            # The person rewrote it, so it is their message now.
            item.pop("unattended", None)
            item.pop("hops", None)
            return True
    return False


def remove_pending_list(items: list[dict], entry_id: str) -> bool:
    """Remove the entry with ``entry_id`` from ``items``."""
    for i, item in enumerate(items):
        if item.get("id") == entry_id:
            items.pop(i)
            return True
    return False


def take_pending_list(items: list[dict], entry_id: str) -> dict | None:
    """Remove and return a pending entry by id."""
    for i, item in enumerate(items):
        if item.get("id") == entry_id:
            return items.pop(i)
    return None


#: An engine-injected turn's source, or ``retry`` for a user-requested retry.
#: Recorded per turn in ``ChatInfo.user_turn_origin`` and sent on
#: ``user_echo`` / ``/messages`` so the PWA draws a notice card instead of a
#: user bubble. Empty string = typed by the person. ``restart_resume`` is the
#: one turn the engine sends into a chat whose turn a restart cut off (#2128).
#: ``chat_action`` is the wake a Needs-you card's Continue sends. ``loop_stop``
#: is the note the engine leaves when it stops a loop after failed runs (#3509).
#: ``agent_send`` is a turn another chat's agent started with ``chat_send``.
TURN_ORIGINS = frozenset({
    "agent_send", "background_run", "chat_action", "cli_task_wake", "loop", "loop_stop", "retry",
    "restart_resume", "schedule", "task_delegation", "task_resume", "webhook",
})
# Origins of a turn the engine starts to carry on the chat's current run (a
# shell or task wake, a resume after a restart). Such a turn keeps the run's
# spent turn-start budget; any other turn starts it over.
CONTINUATION_ORIGINS = frozenset({"background_run", "cli_task_wake", "restart_resume"})
def _flushed_entry(entry: dict) -> dict:
    """A drained entry as it flushes or parks."""
    flushed = {
        "id": entry.get("id", ""),
        "text": entry.get("text", ""),
        "images": list(entry.get("images") or []),
    }
    if entry.get("origin"):
        flushed["origin"] = str(entry["origin"])
    if isinstance(entry.get("evidence_excluded"), bool):
        flushed["evidence_excluded"] = entry["evidence_excluded"]
    if parts := verified_prompt_parts(entry.get("prompt_parts"), str(flushed["text"])):
        flushed["prompt_parts"] = parts
    if entry.get("send_id"):
        flushed["send_id"] = str(entry["send_id"])
    if entry.get("run_id"):
        flushed["run_id"] = str(entry["run_id"])
    if entry.get("send_ids"):
        flushed["send_ids"] = list(entry["send_ids"])
    if entry.get("unattended") is True:
        flushed["unattended"] = True
    if hops := entry_hops(entry):
        flushed["hops"] = hops
    if isinstance(entry.get("mode_ceiling"), str) and entry["mode_ceiling"]:
        flushed["mode_ceiling"] = entry["mode_ceiling"]
    return flushed


def entry_hops(entry: dict) -> int:
    """How many agent hops the queued text is from a person's own message (0 = typed)."""
    hops = entry.get("hops")
    return hops if isinstance(hops, int) and not isinstance(hops, bool) and hops > 0 else 0


def over_mode_ceiling(ceiling: object, mode: object) -> bool:
    """Whether a chat now in *mode* ranks above the *ceiling* its queued agent work was sent under.

    No ceiling (a person's entry, or the chat's own) is never over. An
    unrecognised chat mode is over: it carries no rank to compare.
    """
    if not isinstance(ceiling, str) or not ceiling:
        return False
    limit = MODE_RANK.get(ceiling, MODE_RANK["normal"])
    return MODE_RANK.get(str(mode or "normal"), len(MODE_RANK)) > limit


def excludes_queue_evidence(entry: dict) -> bool:
    """Only a current, explicitly human queue entry is eligible as evidence."""
    return bool(entry.get("origin")) or entry.get("evidence_excluded") is not False


def transcript_input_origin(origin: str, *, excluded: bool) -> str:
    """A Retry card describes delivery, not who authored the saved input."""
    if origin == "retry":
        return "excluded"
    return origin or ("excluded" if excluded else "")


def queued_prompt_text(entry: dict) -> str:
    """Skip blank parts but preserve Markdown indentation and hard breaks."""
    text = str(entry.get("text") or "")
    return text if text.strip() else ""


def queued_prompt_parts(entries: list[dict]) -> PromptParts:
    """Preserve the exact parked send boundaries, including unknown legacy entries."""
    parts: list[tuple[str, str]] = []
    for entry in entries:
        text = queued_prompt_text(entry)
        if not text:
            continue
        stored = verified_prompt_parts(entry.get("prompt_parts"), text)
        origin = str(entry.get("origin") or ("excluded" if excludes_queue_evidence(entry) else ""))
        parts.extend(stored or ((origin, text),))
    return tuple(parts)


def shared_origin(entries: list[dict]) -> str:
    """The origin every entry carries, or "" if any entry lacks it or they differ.

    A combined message retains an engine origin or user-requested
    retry tag only when every entry shares it. Mixed-in ordinary typed words
    must stay a visible bubble.
    """
    origins = {str(e.get("origin") or "") for e in entries}
    if len(origins) != 1:
        return ""
    return origins.pop()


def public_queue(entries: list[dict], waiting: list[dict] | None = None) -> list[dict]:
    """The ``queue_state`` shape of queue entries.

    ``waiting`` entries are parked on the chat (Stop, an error, a question
    pause): they come first and carry ``waiting: true``, so a client never has
    to infer which chips are held. ``held`` marks a waiting entry that will not
    run on its own after the current reply (see ``ChatInfo.waiting_view``).
    """
    return [
        {
            "id": entry.get("id", ""),
            "text": entry.get("text", ""),
            "images": list(entry.get("images") or []),
            "waiting": is_waiting,
            **({"settling": True} if is_waiting and entry.get("background_batch") else {}),
            **({"held": True} if is_waiting and entry.get("held") else {}),
        }
        for is_waiting, group in ((True, waiting or []), (False, entries))
        for entry in group
        # An automatic notice never becomes an editable chip, even during
        # a long native reply. Manual holds still need recovery controls.
        if entry.get("origin") != "background_run" or (is_waiting and not entry.get("background_batch"))
    ]


# Heartbeat cadence for an idle stream subscription. A background tool (e.g. a
# dynamic workflow or a long Bash) can leave the parent turn with no events to
# publish for tens of seconds. Without traffic the per-chat WebSocket goes
# silent and can die half-open (readyState OPEN, nothing flowing), so events
# published when the gap ends never reach the client. Yielding a lightweight
# keepalive frame every few seconds keeps the socket warm and makes a dead
# socket surface promptly (the send raises, the forwarder stops). Clients
# ignore the `keepalive` type but may use it as a liveness signal.
#
# Keep this short: the PWA's half-open watchdog treats ~2 missed keepalives as
# stale, so 5s here → recovery in ~12s instead of ~45s with a 15s cadence.
# `_attach_streams` sends it too while a chat is idle.
STREAM_KEEPALIVE_SECONDS = 5.0


# Tool names that mutate a file on disk and carry the target path in their input.
# `Write` and `Edit` both use `file_path`; `MultiEdit` does too. `NotebookEdit`
# stores the path under `notebook_path`. Lowercase variants seen in some
# providers (`write`, `edit`) are mirrored for safety. Some tool calls use
# `path` instead of `file_path`, so path extraction accepts aliases.
_FILE_TOUCH_TOOLS: dict[str, tuple[str, ...]] = {
    "Write": ("file_path", "path"),
    "write": ("file_path", "path"),
    "Edit": ("file_path", "path"),
    "edit": ("file_path", "path"),
    "MultiEdit": ("file_path", "path"),
    "NotebookEdit": ("notebook_path", "path"),
    "generate_image": ("ImageName", "image_path", "path", "file_path"),
    "generateImage": ("ImageName", "image_path", "path", "file_path"),
    "write_file": ("path", "file_path"),
    "writeFile": ("path", "file_path"),
    # The model's deliberate "show this to the user" signal (ciao/mcp_server.py
    # file_surface), not a mutation — reuses the file-touch pipeline so it gets
    # the same inline card, with a distinct action the frontend auto-pins on.
    "mcp__ciaobot__file_surface": ("path",),
}

# Shell tools whose command text may create or overwrite files. Parsed
# conservatively — false negatives are preferable to inventing paths from
# descriptions like "Create the guest CSV".
_SHELL_FILE_TOOLS = frozenset({"Bash", "bash", "run_command", "exec_command"})

# Action labels surfaced on the inline file card. Keep these short — the
# frontend renders them next to the basename.
_FILE_TOUCH_ACTIONS: dict[str, str] = {
    "Write": "written",
    "write": "written",
    "Edit": "edited",
    "edit": "edited",
    "MultiEdit": "edited",
    "NotebookEdit": "edited",
    "generate_image": "generated",
    "generateImage": "generated",
    "write_file": "written",
    "writeFile": "written",
    "mcp__ciaobot__file_surface": "surfaced",
}

_SHELL_REDIRECT_RE = re.compile(
    r"(?:^|[\s;|&])(?:\d*)(>>?)\s*['\"]?([^\s'\"<>&|;]+)['\"]?"
)
_SHELL_HEREDOC_RE = re.compile(
    r"(?:^|[\s;|&])(?:\w+)?\s*(>>?)\s*['\"]?([^\s'\"<>&|;]+)['\"]?\s*<<"
)
_SHELL_TOUCH_RE = re.compile(r"(?:^|[\s;|&])touch\s+([^\n;&|]+)")
_SHELL_TEE_RE = re.compile(
    r"(?:^|[\s;|&])tee(\s+-a)?\s+['\"]?([^\s'\"<>&|;]+)['\"]?"
)
_SHELL_COPY_RE = re.compile(r"(?:^|[\s;|&])(?:cp|mv|install)\s+([^\n;&|]+)")

# Bare words after `>` are often English ("echo hi > There"), not files.
# Require a path separator, a dotfile, an allow-listed extension, or a
# conventional extensionless filename before promoting a shell target to an
# Outputs chip. Dedicated Write/Edit tools still accept any explicit path.
_SHELL_PATH_EXT_RE = re.compile(
    r"\.(?:md|markdown|txt|py|ts|tsx|js|jsx|vue|css|html|json|yaml|yml|toml|"
    r"sh|bash|zsh|rs|go|java|xml|sql|cfg|ini|log|csv|tsv|env|example|"
    r"pdf|pptx|png|jpe?g|gif|webp|svg|avif|bmp|ico|lock|sum)$",
    re.IGNORECASE,
)
_EXTENSIONLESS_SHELL_NAMES = frozenset({
    "makefile",
    "dockerfile",
    "containerfile",
    "license",
    "licence",
    "readme",
    "changelog",
    "gemfile",
    "rakefile",
    "procfile",
    "vagrantfile",
    "gitignore",
    "dockerignore",
    "editorconfig",
    "npmrc",
    "browserslist",
})


def _looks_like_shell_path(path: str) -> bool:
    if not path or path in {".", "..", "-", "/dev/null", "/dev/stdout", "/dev/stderr"}:
        return False
    if path.startswith("/dev/") or path.startswith("-"):
        return False
    # Expansions / globs are too ambiguous to surface as Outputs chips.
    if any(ch in path for ch in "*?$`\n"):
        return False
    base = path.rstrip("/").rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
    if not base or base in {".", ".."}:
        return False
    if "/" in path or "\\" in path or path.startswith("."):
        return True
    if _SHELL_PATH_EXT_RE.search(base):
        return True
    if base.lower() in _EXTENSIONLESS_SHELL_NAMES:
        return True
    return False


def _bash_command_text(tool_input: object) -> str:
    if isinstance(tool_input, dict):
        for key in ("command", "cmd"):
            value = tool_input.get(key)
            if isinstance(value, str) and value.strip():
                return value
        return ""
    if isinstance(tool_input, str):
        return tool_input
    return ""


# `2>/dev/null`, `>log`, `<in`: a redirection, not an argument. shlex keeps it
# in the token list, so a `cp a b 2>/dev/null` would otherwise take the
# redirect as the destination.
_SHELL_REDIRECT_TOKEN_RE = re.compile(r"^\d*(?:[<>]|&>)")


def _argv_before_redirect(tokens: list[str]) -> list[str]:
    for i, token in enumerate(tokens):
        if _SHELL_REDIRECT_TOKEN_RE.match(token):
            return tokens[:i]
    return tokens


def _paths_from_shell_command(command: str) -> list[dict]:
    """Best-effort paths a shell command creates or overwrites."""
    results: list[dict] = []
    seen: set[str] = set()

    def add(raw: str, action: str) -> None:
        path = raw.strip().strip("'\"")
        if not _looks_like_shell_path(path) or path in seen:
            return
        seen.add(path)
        results.append({"file_path": path, "action": action})

    for match in _SHELL_HEREDOC_RE.finditer(command):
        add(match.group(2), "created" if match.group(1) == ">" else "written")
    for match in _SHELL_REDIRECT_RE.finditer(command):
        add(match.group(2), "created" if match.group(1) == ">" else "written")
    for match in _SHELL_TOUCH_RE.finditer(command):
        try:
            tokens = _argv_before_redirect(shlex.split(match.group(1)))
        except ValueError:
            continue
        for token in tokens:
            if token.startswith("-"):
                continue
            add(token, "created")
    for match in _SHELL_TEE_RE.finditer(command):
        add(match.group(2), "written" if match.group(1) else "created")
    for match in _SHELL_COPY_RE.finditer(command):
        try:
            argv = _argv_before_redirect(shlex.split(match.group(1)))
            tokens = [t for t in argv if not t.startswith("-")]
        except ValueError:
            continue
        if len(tokens) >= 2:
            add(tokens[-1], "created")
    return results


def extract_file_touches(tool_name: str, tool_input: object) -> list[dict]:
    """If this tool mutates files, return ``[{file_path, action}, …]``.

    Accepts both shapes of ``tool_input``:

    - ``dict``: the raw SDK input as persisted in the session JSONL. We pick
      the path out of ``file_path``, ``path``, or ``notebook_path``
      (NotebookEdit). For shell tools we parse ``command``.
    - ``str``: the live stream summary produced by
      ``summarize_claude_tool_input`` in ``ciao/tool_summary.py``. For the
      dedicated file-touch tools it already collapses the dict into the path
      string itself. For Bash the summary is often a description, so callers
      that have the raw input should prefer
      ``ToolUseEvent.file_touches`` computed before summarisation.

    The classification is advisory: it tells the PWA "render an inline card
    for this write". The actual read goes through ``/api/workspace-file``.
    That endpoint has no workspace sandbox — it serves any allowlisted file
    on disk — so a card pointing at ``/etc/passwd`` would render but the
    extension allowlist still refuses to return its contents.
    """
    if tool_name in _SHELL_FILE_TOOLS:
        return _paths_from_shell_command(_bash_command_text(tool_input))
    if tool_name not in _FILE_TOUCH_TOOLS:
        return []
    action = _FILE_TOUCH_ACTIONS.get(tool_name, "touched")
    if isinstance(tool_input, dict):
        fields = _FILE_TOUCH_TOOLS[tool_name]
        for field in fields:
            path = tool_input.get(field)
            if isinstance(path, str) and path.strip():
                return [{"file_path": path.strip(), "action": action}]
        return []
    if isinstance(tool_input, str):
        path = tool_input.strip()
        if not path:
            return []
        return [{"file_path": path, "action": action}]
    return []


def normalize_file_touch_paths(
    touches: list[dict],
    workspace_root: Path | None = None,
    *,
    agent_root: Path | None = None,
    resolved_paths: dict[str, Path] | None = None,
) -> list[dict]:
    """Canonicalise file-card paths and discard invalid surface requests.

    Providers can refer to the same workspace file using an absolute path or
    a workspace-relative path. The PWA deduplicates file cards by path string,
    so normalise both forms to one workspace-relative spelling before they
    reach the client.

    ``file_surface`` is different from Write/Edit: it promises that an
    existing artifact was deliberately selected for preview. Its tool-use
    event arrives before the structured MCP result, so reject a missing target
    here instead of briefly painting a card for a request that will fail.

    A relative tool path is the agent's cwd-relative path, so it resolves
    against ``agent_root`` when given (else ``workspace_root``). The canonical
    spelling stays relative to ``workspace_root``, which is what the viewer
    endpoints anchor relative paths to.
    """
    if not touches:
        return touches

    def resolve(path: Path) -> Path:
        # History replays many edits in one synchronous render. Never retain
        # resolutions between renders or across live tool events.
        if resolved_paths is None:
            return path.resolve()
        key = str(path)
        if key not in resolved_paths:
            resolved_paths[key] = path.resolve()
        return resolved_paths[key]

    root = resolve(workspace_root) if workspace_root is not None else None
    base = resolve(agent_root) if agent_root is not None else root
    normalized: list[dict] = []
    seen: set[str] = set()
    for touch in touches:
        item = dict(touch)
        path_text = item.get("file_path")
        if not isinstance(path_text, str) or not path_text.strip():
            continue
        raw_path = Path(path_text.strip())
        target = raw_path
        if not raw_path.is_absolute() and base is not None:
            target = base / raw_path
        try:
            resolved = resolve(target)
        except (OSError, RuntimeError):
            resolved = target

        if item.get("action") == "surfaced" and base is not None:
            # Match CiaoControlPlane._safe_relative: file_surface accepts only
            # existing files whose path, relative or absolute, resolves inside
            # the active workspace.
            try:
                if not resolved.is_relative_to(base) or not resolved.is_file():
                    continue
            except OSError:
                continue

        canonical = path_text.strip()
        if root is not None:
            try:
                canonical = resolved.relative_to(root).as_posix()
            except ValueError:
                canonical = str(resolved)
        item["file_path"] = canonical
        if canonical in seen:
            continue
        seen.add(canonical)
        normalized.append(item)
    return normalized


def refine_file_touch_actions(
    touches: list[dict],
    workspace_root: Path | None = None,
    *,
    agent_root: Path | None = None,
) -> list[dict]:
    """Upgrade ``written`` → ``created`` when the path does not yet exist.

    Tool-use events fire before the CLI executes the write, so a missing
    file at this moment means the tool is creating it.
    """
    if not touches:
        return touches
    root = workspace_root.resolve() if workspace_root is not None else None
    refined: list[dict] = []
    for touch in normalize_file_touch_paths(
        touches, workspace_root, agent_root=agent_root
    ):
        item = dict(touch)
        action = item.get("action")
        path_text = item.get("file_path")
        if (
            action in {"written", "touched"}
            and isinstance(path_text, str)
            and path_text.strip()
        ):
            path = Path(path_text.strip())
            if not path.is_absolute() and root is not None:
                path = root / path
            try:
                if not path.exists():
                    item["action"] = "created"
            except OSError:
                pass
        refined.append(item)
    return refined


def apply_file_touches_to_payload(
    payload: dict,
    *,
    workspace_root: Path | None = None,
    agent_root: Path | None = None,
) -> None:
    """Normalise ``file_touch`` / ``file_touches`` on a tool_use WS payload."""
    if payload.get("type") != "tool_use":
        return
    raw = payload.get("file_touches")
    touches: list[dict]
    if isinstance(raw, list) and raw:
        touches = [t for t in raw if isinstance(t, dict) and t.get("file_path")]
    elif isinstance(payload.get("file_touch"), dict):
        touches = [payload["file_touch"]]
    else:
        return
    touches = refine_file_touch_actions(
        touches, workspace_root, agent_root=agent_root
    )
    if not touches:
        payload.pop("file_touch", None)
        payload.pop("file_touches", None)
        return
    payload["file_touch"] = touches[0]
    if len(touches) > 1:
        payload["file_touches"] = touches
    else:
        payload.pop("file_touches", None)


def event_to_json(event: StreamEvent) -> dict | None:
    """Extract provider facts for enrichment before conversation publication."""
    if isinstance(event, PromptCancelledEvent):
        # Host bookkeeping only: the drive loop parks the prompt in the
        # chat's waiting queue.
        return None
    if isinstance(event, ContextCompactedEvent):
        # Host bookkeeping only: the drive loop clears the stable-context marker.
        return None
    if isinstance(event, (ShellFinishedEvent, WakeNoticeEvent)):
        # Host bookkeeping only: the drive loop wakes the chat with one notice (not journaled).
        return None
    if isinstance(event, AssistantTextDelta):
        payload: dict = {"type": "text_delta", "text": event.text}
        if event.parent_tool_use_id:
            payload["parent_tool_use_id"] = event.parent_tool_use_id
        if event.phase:
            payload["phase"] = event.phase
        return payload
    if isinstance(event, ChildRoundEvent):
        return {"type": "child_round", "round_id": event.round_id, "status": event.status}
    if isinstance(event, ToolUseEvent):
        if event.type == "tool_result":
            # A call's completion is its own frame (#1416). OpenCode sends
            # one after every call; Claude never does. It marks the call's
            # existing trace line instead of painting a second one, so it
            # must not go through the call path below (no file_touch, no
            # file-touch extraction).
            payload = {"type": "tool_result", "tool_name": event.tool_name}
            if event.tool_use_id:
                payload["tool_use_id"] = event.tool_use_id
            if event.is_error:
                payload["is_error"] = True
            if event.background:
                payload["background"] = True
            if event.subagent_status:
                payload["subagent_status"] = event.subagent_status
            # A shell call's facts: each key only when set, so older rows and frames are unchanged.
            if event.shell_id:
                payload["shell_id"] = event.shell_id
            if event.shell_pid is not None:
                payload["shell_pid"] = event.shell_pid
            if event.output_path:
                payload["output_path"] = event.output_path
            if event.exit_code is not None:
                payload["exit_code"] = event.exit_code
            if event.output_tail:
                payload["output_tail"] = event.output_tail
            if event.schedule:
                # A schedule the call saved: the chat's schedule card (transcript_service `_schedule`).
                payload["schedule"] = dict(event.schedule)
            if event.artifact and not event.is_error and not event.parent_tool_use_id:
                payload["artifact"] = dict(event.artifact)
            if event.tool_input:
                payload["detail"] = event.tool_input
            if event.workflow_tool_use_id:
                payload["workflow_tool_use_id"] = event.workflow_tool_use_id
            elif event.parent_tool_use_id:
                payload["parent_tool_use_id"] = event.parent_tool_use_id
            if event.session_id:
                payload["session_id"] = event.session_id
            return payload
        payload = {"type": "tool_use", "tool_name": event.tool_name}
        if event.background:
            payload["background"] = True
        if event.tool_input:
            payload["tool_input"] = event.tool_input
        if event.tool_use_id:
            payload["tool_use_id"] = event.tool_use_id
        if event.shell:
            payload["shell"] = True
            if event.shell_background:
                payload["shell_background"] = True
        if event.workflow_tool_use_id:
            payload["workflow_tool_use_id"] = event.workflow_tool_use_id
        elif event.parent_tool_use_id:
            payload["parent_tool_use_id"] = event.parent_tool_use_id
        if event.request_id:
            payload["request_id"] = event.request_id
        if event.session_id:
            payload["session_id"] = event.session_id
        touches: list[dict] = []
        if event.file_touches:
            touches = [
                t for t in event.file_touches
                if isinstance(t, dict) and t.get("file_path")
            ]
        if not touches:
            touches = extract_file_touches(event.tool_name, event.tool_input)
        if touches:
            payload["file_touch"] = touches[0]
            if len(touches) > 1:
                payload["file_touches"] = touches
        return payload
    if isinstance(event, ThinkingEvent):
        payload = {"type": "thinking", "text": event.text}
        if event.parent_tool_use_id:
            payload["parent_tool_use_id"] = event.parent_tool_use_id
        return payload
    if isinstance(event, SystemStatusEvent):
        payload = {"type": "status", "message": event.status or ""}
        if event.denied_tool:
            payload["denied_tool"] = event.denied_tool
        return payload
    if isinstance(event, ModelChangedEvent):
        return {"type": "model_changed", "model": event.model}
    if isinstance(event, TokenUsageEvent):
        return {
            "type": "token_usage",
            "input_tokens": event.input_tokens,
            "output_tokens": event.output_tokens,
        }
    if isinstance(event, ResultEvent):
        payload = {
            "type": "result",
            "text": event.result,
            "is_error": event.is_error,
            "effective_model": event.effective_model,
            "usage": event.usage,
            "session_id": event.session_id or "",
        }
        if event.stopped:
            payload["stopped"] = True
        if event.fallback_final:
            payload["fallback_final"] = True
        if event.recovered_with_pending:
            payload["recovered_with_pending"] = True
        if event.background_progress:
            payload["background_progress"] = True
        if event.warning:
            payload["warning"] = event.warning
        if event.quota:
            payload["quota"] = event.quota
        return payload
    if isinstance(event, PermissionRequestEvent):
        payload = {
            "type": "permission_request",
            "tool_name": event.tool_name,
            "tool_input": event.tool_input,
            "message": event.message,
            "request_id": event.request_id,
        }
        if event.shell_command:
            payload["shell_command"] = True
            if event.shell_cwd:
                payload["shell_cwd"] = event.shell_cwd
        if event.session_id:
            payload["session_id"] = event.session_id
        return payload
    if isinstance(event, ModelCapabilityQuestionEvent):
        return {
            "type": "model_capability_question",
            "request_id": event.request_id,
            "missing": event.missing,
            "current_model": event.current_model,
            "candidates": event.candidates,
            "timeout_s": event.timeout_s,
        }
    return None


TurnReference = tuple[int, str]


class BackgroundFollowupScope(NamedTuple):
    chat_identity: int
    project_identity: int
    workspace: str
    workspace_lifetime: str | None
    provider: str
    session_id: str
    mode: str
    model: str
    thinking_level: str
    memory_draft: tuple[str, str] | None
    stop_count: int


class ExecutionIdentity(NamedTuple):
    sequence: int
    turn: TurnReference | None


class _ExecutionFrame(dict):
    """Private provenance carried through buffering without changing the wire payload."""

    __slots__ = ("execution",)

    def __init__(self, payload: dict, execution: ExecutionIdentity) -> None:
        super().__init__(payload)
        self.execution = execution


def frame_execution(payload: dict) -> ExecutionIdentity | None:
    return payload.execution if isinstance(payload, _ExecutionFrame) else None


def _dispatch_fact(event: dict) -> dict | None:
    """Project canonical replay into the facts used by schedule and control-plane observers."""
    kind = event["type"]
    extra = event.get("ciao", {})
    fact: dict
    if kind == "CUSTOM":
        fact = {"type": event["name"].removeprefix("ciao."), **event["value"]}
    elif kind == "RUN_FINISHED" and "result" in event:
        fact = {"type": "result", **event["result"]}
    elif kind == "RUN_ERROR":
        # Failed provider terminals still settle a scheduled execution with
        # a result. A stream error has no such evidence.
        if extra.get("is_error"):
            fact = {"type": "result", **extra}
        else:
            fact = {"type": "error", "message": event["message"], **extra}
    elif kind in {"TEXT_MESSAGE_CONTENT", "REASONING_MESSAGE_CONTENT"}:
        fact = {"type": "thinking" if kind == "REASONING_MESSAGE_CONTENT" else "text_delta",
                "text": event["delta"], **extra}
    elif kind == "TOOL_CALL_START":
        fact = {"type": "tool_use", "tool_name": event["toolCallName"], "tool_use_id": event["toolCallId"], **extra}
    elif kind == "TOOL_CALL_RESULT":
        fact = {"type": "tool_result", "tool_use_id": event["toolCallId"], **extra}
        if event["content"]:
            fact["detail"] = event["content"]
    else:
        return None
    execution = frame_execution(event)
    return _ExecutionFrame(fact, execution) if execution is not None else fact


FIRST_EXECUTION = 1


class CareDispatchToken(NamedTuple):
    """Engine-owned provenance captured before the canonical Care admission."""

    workspace: str
    workspace_lifetime: str
    owner: object
    turn_index: int
    stops: int


@dataclass(slots=True)
class TurnTiming:
    """Monotonic observations for one admitted turn. Only durations leave the engine."""

    context: float | None = None
    memory: float | None = None
    provider_lookup: float = 0.0
    provider_start: float | None = None
    written: float | None = None
    first_text: float | None = None
    calls: dict[tuple[str, str], float] = field(default_factory=dict)
    intervals: list[tuple[float, float]] = field(default_factory=list)

    def add_context(self, start: float, *, memory: bool = False) -> None:
        elapsed = time.perf_counter() - start
        self.context = (self.context or 0) + elapsed
        if memory:
            self.memory = (self.memory or 0) + elapsed

    def observe(self, event: StreamEvent) -> None:
        if isinstance(event, AssistantTextDelta):
            if self.first_text is None and not event.parent_tool_use_id and event.text.strip():
                self.first_text = time.perf_counter()
        elif isinstance(event, ToolUseEvent) and event.tool_use_id:
            key = (event.parent_tool_use_id or "", event.tool_use_id)
            if event.type == "tool_result":
                start = self.calls.pop(key, None)
                if start is not None:
                    self.intervals.append((start, time.perf_counter()))
            elif event.type == "tool_use":
                self.calls.setdefault(key, time.perf_counter())

    def finish(self, start: float, end: float) -> dict[str, int]:
        # Memory is part of context. First text is a milestone, and the
        # prompt-write-to-result window includes tools, reasoning and waits.
        seconds = {"total_ms": end - start}
        if self.context is not None:
            seconds["context_ms"] = self.context
        if self.memory is not None:
            seconds["memory_ms"] = self.memory
        if self.written is not None and self.provider_start is not None:
            seconds["provider_init_ms"] = self.provider_lookup + (self.written - self.provider_start)
            seconds["stream_ms"] = end - self.written
        if self.first_text is not None:
            seconds["first_text_ms"] = self.first_text - start
        if self.intervals:
            # Union of observed start/result pairs; never guess an end for
            # an abandoned call or count simultaneous calls twice.
            cursor = start
            tools = 0.0
            for left, right in sorted(self.intervals):
                tools += max(0.0, right - max(cursor, left))
                cursor = max(cursor, right)
            seconds["tools_ms"] = tools
        return {key: int(value * 1000) for key, value in seconds.items()}


class ChatStream:
    """A single in-flight chat response, buffered for replay."""

    __slots__ = (
        "conversation",
        "_events",
        "_subs",
        "_done",
        "prompt_text",
        "_pending",
        "_draining",
        "_pending_id_seq",
        # The user-turn index of the turn now running.
        "running_turn_index",
        "turn_timing",
        # Serializes the human Stop/stream-finish transition with a managed
        # proposal's final queue replacement. Held only across os.replace.
        "publish_lock",
        "publish_generation",
        "publish_turn_index",
        "publish_active",
        # Returns the chat's waiting (parked) entries, which stay visible in
        # this stream's ``queue_state`` but are never flushed by it.
        "waiting",
        "user_stopped",
        "background",
        "foreground_origin",
        "archive_prompt_parts",
        "include_memory_draft",
        "followup_scope",
        "opening_scope",
        "followup_entry",
        "followup_position",
        "exclude_queue_starter",
        "care_dispatch_token",
        "loop_dispatch",
        "loop_not_started",
        "admitted_turn",
        "pending_budget_reset",
        "admitted_chat_identity",
        "activity_only",
        "execution",
        "completed_execution",
        "archive_requested_by",
        "archive_receipt_silenced",
        "archive_suggestion",
        "reply_suggestions",
        "interaction_history",
        "interaction_annotation",
        "previous_archive_suggestion",
        "_managed_mcp",
        # The asyncio.Task currently iterating this stream's turn events.
        # Set by the drive loop before awaiting the turn; cleared when the
        # turn ends. `stop_chat` cancels it after the provider-level stop
        # fails to end the turn within its grace window, so Stop always
        # reacts immediately instead of waiting on a hung provider.
        "turn_task",
        # Set by `stop_chat` immediately before it cancels `turn_task`, so the
        # drive loop can tell "the turn we were awaiting was force-closed" from
        # "this drive task is itself being cancelled" (shutdown). `user_stopped`
        # cannot: it stays true until the end of the turn, so a shutdown
        # cancellation landing anywhere in that stretch was swallowed and the
        # drive loop carried on past its own cancellation.
        "force_closing",
        "accepting_queue",
        # Open capability questions keyed by request_id, each
        # {"event": asyncio.Event(), "answer": None}. Populated by the
        # image-capability pre-flight, resolved via `resolve_capability`.
        "pending_capability",
        "reload_continue",
        "reload_continue_unattended",
        "network_retry_turn",
        "network_retry_armed",
        "retry_generation",
    )

    def __init__(self, prompt_text: str = "", *, background: bool = False,
                 chat_id: str = "", run_id: str = "", activity_only: bool = False) -> None:
        self.conversation = Conversation(chat_id, run_id, activity_only=activity_only)
        self._managed_mcp: ManagedMcpAttachment | None = None
        self.loop_dispatch: tuple[str, str] | None = None
        self.loop_not_started = False
        self.retry_generation: int = 0
        self._events: list[dict] = []
        self._subs: set[asyncio.Queue[dict | None]] = set()
        self._done: bool = False
        # Original user prompt (kept so auto-title can run after clients reconnect).
        self.prompt_text: str = prompt_text
        # Messages queued by the user while this stream was running. Flushed
        # one at a time into follow-up turns after this one finishes. Each
        # entry is {"id": str, "text": str, "images": list[str]} where images
        # are ref strings (resolved back to ImageAttachments at flush time).
        self._pending: list[dict] = []
        # Entry currently removed by drain_one but not yet echoed, parked, or
        # intentionally skipped. It remains an owner for WS idempotency while
        # the drive loop awaits work such as a provider reload.
        self._draining: list[dict] = []
        self._pending_id_seq = 0
        self.running_turn_index: int | None = None
        self.turn_timing = TurnTiming()
        self.publish_lock = threading.Lock()
        self.publish_generation = 0
        self.publish_turn_index: int | None = None
        self.publish_active = False
        self.waiting: Callable[[], list[dict]] | None = None
        # Set by `stop_chat()` when the user hits the Stop button. Stop holds
        # the whole queue: the drive loop parks every queued message on the
        # chat (chips stay) instead of flushing it, so nothing is sent after
        # the user said stop. A queued message goes out only when the user
        # sends it (Send now) or sends a new message.
        self.user_stopped: bool = False
        # True for streams carrying between-turns background-subagent events
        # (no user prompt drove them). A background stream must never absorb
        # queued user messages — a user send while one is active
        # starts a real turn instead (the drain is cancelled first).
        self.background: bool = background
        # The foreground driver carries this through persistence and parked
        # prompts, including mixed-origin sends whose public echo is untagged.
        self.foreground_origin = ""
        self.archive_prompt_parts: PromptParts = ()
        self.include_memory_draft = False
        self.followup_scope: BackgroundFollowupScope | None = None
        # Admission before ACP has opened or reconnected. Never owns a queued batch.
        self.opening_scope: BackgroundFollowupScope | None = None
        self.followup_entry: dict | None = None
        self.followup_position: int | None = None
        self.exclude_queue_starter = False
        # Set only on new admission. A reused broker stream cannot take credit
        # for another Workspace Care dispatch.
        self.care_dispatch_token: object | None = None
        self.admitted_turn: TurnReference | None = None
        self.pending_budget_reset: tuple[TurnReference, bool] | None = None
        self.admitted_chat_identity: int | None = None
        self.activity_only = activity_only
        self.execution: ExecutionIdentity | None = None
        self.completed_execution: ExecutionIdentity | None = None
        self.archive_requested_by: ExecutionIdentity | None = None
        self.archive_receipt_silenced = False
        self.archive_suggestion: tuple[ExecutionIdentity, int] | None = None
        self.reply_suggestions: tuple[ExecutionIdentity, int, RepoSkillScope, list[dict[str, str]]] | None = None
        self.interaction_history: dict[str, Any] | None = None
        self.interaction_annotation: tuple[ExecutionIdentity, int, str, str] | None = None
        self.previous_archive_suggestion = False
        self.turn_task: asyncio.Task | None = None
        self.force_closing: bool = False
        # Cleared by the drive loop the moment it decides this stream is over.
        # `drain_one()` and the stream teardown are not one atomic step, so a
        # message enqueued between them used to land in `_pending` that nothing
        # would ever read: the loop had already looked, and `finally` tore the
        # stream down. `queue_message` refuses once this is False, so the
        # caller starts a real turn instead of parking a message in a queue
        # with no reader.
        self.accepting_queue: bool = True
        self.pending_capability: dict[str, dict] | None = None
        self.reload_continue: bool = False
        # The reload this stream owes came from an unattended run (a superseded
        # pending continuation): the hidden pass after it stays unattended.
        self.reload_continue_unattended: bool = False
        # True when this turn began with a network retry pending on the chat: the
        # retried turn itself, or a user turn that just cleared it. Its end settles
        # the schedule row (ProjectChatManager._settle_schedule_retry).
        self.network_retry_turn: bool = False
        # Set when the agent armed a network retry during this turn, so the turn end
        # does not clear the retry it just asked for (chat_streaming turn end).
        self.network_retry_armed: bool = False

    def enqueue(
        self,
        text: str,
        images: list[str] | None = None,
        entry_id: str | None = None,
        origin: str = "",
        send_id: str = "",
        *,
        run_id: str = "",
        evidence_excluded: bool = False,
        unattended: bool = False,
        hops: int = 0,
        mode_ceiling: str = "",
    ) -> str:
        """Queue a user message to flush after this stream finishes.

        Returns the queue entry id. If ``entry_id`` is supplied by the client,
        use it so the frontend and backend can reference the same item for
        reorder/edit/remove. Otherwise generate one.

        ``send_id`` is the client send id, so a repeated frame for the same
        logical send is recognised instead of queued twice.
        """
        self._pending_id_seq += 1
        resolved_id = entry_id or f"q-{self._pending_id_seq}-{uuid.uuid4().hex[:8]}"
        entry: dict = {
            "id": resolved_id,
            "text": text,
            "images": list(images or []),
        }
        if origin:
            entry["origin"] = origin
        entry["evidence_excluded"] = evidence_excluded
        if send_id:
            entry["send_id"] = send_id
        if run_id:
            entry["run_id"] = run_id
        if unattended:
            entry["unattended"] = True
        if hops > 0:
            entry["hops"] = hops
        if mode_ceiling:
            # The sending chat's mode: the flush parks the entry if this chat
            # has been raised above it meanwhile (see over_mode_ceiling).
            entry["mode_ceiling"] = mode_ceiling
        self._pending.append(entry)
        return resolved_id

    def has_pending_send(self, send_id: str) -> bool:
        """True when a queued entry already carries this client send id."""
        if not send_id:
            return False
        return any(
            entry.get("send_id") == send_id
            or send_id in (entry.get("send_ids") or [])
            for entry in [*self._pending, *self._draining]
        )

    def drain_one(self) -> dict | None:
        """Return and remove the next queued message, or None if empty."""
        if not self._pending:
            return None
        entry = _flushed_entry(self._pending.pop(0))
        self._draining.append(entry)
        return entry

    def finish_drain_one(self, entry: dict) -> None:
        """Release the idempotency owner once a drained entry changes state."""
        self._draining = [current for current in self._draining if current is not entry]

    def take_draining(self) -> list[dict]:
        """Take entries left in the drain window for teardown parking."""
        entries = self._draining
        self._draining = []
        return entries

    def drain_pending(self) -> list[dict]:
        """Return and clear any queued messages. Kept for compatibility."""
        out = [_flushed_entry(entry) for entry in self._pending]
        self._pending.clear()
        return out

    def reorder_pending(self, entry_id: str, before_id: str | None = None) -> bool:
        """Move the entry with ``entry_id`` just before ``before_id``.

        If ``before_id`` is None, move to the end. Returns True on success.
        """
        return reorder_pending_list(self._pending, entry_id, before_id)

    def edit_pending(self, entry_id: str, text: str, images: list[str] | None = None) -> bool:
        """Update text and images of the queued entry with ``entry_id``."""
        return edit_pending_list(self._pending, entry_id, text, images)

    def remove_pending(self, entry_id: str) -> bool:
        """Remove the queued entry with ``entry_id``."""
        return remove_pending_list(self._pending, entry_id)

    def take_pending(self, entry_id: str) -> dict | None:
        """Remove and return a queued entry by id."""
        return take_pending_list(self._pending, entry_id)

    def adopt_waiting(self, entries: list[dict]) -> None:
        """Take waiting (parked) entries into this live queue, ahead of its own.

        They were queued earlier, so list order puts them first.
        """
        adopted = [_flushed_entry(entry) for entry in entries]
        self._pending = [*adopted, *self._pending]

    @property
    def pending(self) -> list[dict]:
        """Read-only snapshot of queued messages in order."""
        return list(self._pending)

    def pending_public(self) -> list[dict]:
        """The whole visible queue in the ``queue_state`` wire shape.

        Waiting entries first (they were queued earlier), then this stream's own
        queue. See ``public_queue``.
        """
        waiting = self.waiting() if self.waiting is not None else []
        return public_queue(self._pending, waiting)

    def publish_pending(self) -> None:
        """Publish the live queue, empty included, so a client clears its chips."""
        self.publish({"type": "queue_state", "queue": self.pending_public()})

    @property
    def has_pending(self) -> bool:
        return bool(self._pending)

    @property
    def subscriber_count(self) -> int:
        """Clients currently attached to this turn's stream."""
        return len(self._subs)

    @property
    def done(self) -> bool:
        return self._done

    def buffered_events(self) -> list[dict]:
        """Dispatch evidence for the retained executions."""
        return [fact for event in self._events if (fact := _dispatch_fact(event)) is not None]

    def stage_run_budget(
        self, turn: TurnReference | None, *, origin: str, hops: int, unattended: bool, is_retry: bool = False,
    ) -> None:
        """Only a written new run resets budgets. Only a fresh typed turn resets agent retries too."""
        self.pending_budget_reset = None
        if turn is None or origin in CONTINUATION_ORIGINS or (is_retry and (hops > 0 or unattended)):
            return
        typed = not (hops > 0 or unattended or origin or is_retry)
        self.pending_budget_reset = (turn, typed)

    def start_execution(self, turn: TurnReference | None = None) -> ExecutionIdentity:
        """Identify one foreground or background execution on this stream."""
        sequence = self.execution.sequence + 1 if self.execution is not None else FIRST_EXECUTION
        self.execution = ExecutionIdentity(sequence, turn)
        return self.execution

    def publish(self, payload: dict, *, execution: ExecutionIdentity | None = None) -> None:
        """Create and persist the canonical events once, before replay or live delivery."""
        self._record(self.conversation.publish(payload), execution)

    def _record(self, events: list[dict], execution: ExecutionIdentity | None) -> None:
        if not events:
            return
        if self.conversation.chat_id:
            from ciao.web.conversation_log import append_events

            try:
                append_events(self.conversation.chat_id, events)
            except (OSError, ValueError) as exc:
                # An already admitted prompt must run even when the replay store
                # fails. Never log the event, provider text or filesystem path.
                logger.error("Could not persist conversation events (%s)", type(exc).__name__)
        for event in events:
            if execution is not None:
                event = _ExecutionFrame(event, execution)
            self._events.append(event)
            self._fanout(event)

    def _fanout(self, payload: dict) -> None:
        for queue in list(self._subs):
            try:
                queue.put_nowait(payload)
            except asyncio.QueueFull:
                logger.warning("Chat stream subscriber queue full, dropping event")

    def publish_queue_state(self, queue: list[dict]) -> None:
        """Publish a parked queue while this stream can still reach subscribers.

        An empty list is not published: the client treats ``queue_state`` as
        the whole queue and would clear the chips. A finished stream has
        already delivered its end sentinel, so a late event never arrives.
        """
        if self._done or not queue:
            return
        if self.waiting is not None:
            queue = self.waiting()
        self.publish({"type": "queue_state", "queue": public_queue([], queue)})

    def publish_live(self, payload: dict) -> None:
        """Fan out an ephemeral control event without adding it to replay."""
        self._fanout(control(payload))

    def deny_tool_use(self, tool_use_id: str) -> None:
        """Retract the file card for a tool call that was refused.

        ``file_touch`` is attached when a call is *requested*, so a refused
        Write still painted an Outputs chip for a file that was never created.
        The permission gate keys requests by ``tool_use_id`` — the same id the
        ``tool_use`` event carries — so the two can be matched here: strip the
        touch from the replay buffer (reload, second tab) and tell live clients
        to drop the chip they already rendered.
        """
        if not tool_use_id:
            return
        for ev in self._events:
            if ev["type"] == "TOOL_CALL_START" and ev["toolCallId"] == tool_use_id:
                ev["ciao"].pop("file_touch", None)
                ev["ciao"].pop("file_touches", None)
        self.publish({"type": "tool_denied", "tool_use_id": tool_use_id})

    def resolve_permission(self, request_id: str, session_id: str = "") -> bool:
        """Drop a previously-published ``permission_request`` from replay.

        Subscribers that connect after a permission has been answered
        (chat reopened, WS reconnect, second tab) would otherwise replay
        the buffered prompt and re-render an Approve/Deny card for a
        request that's already been resolved server-side. Stripping the
        event here keeps the buffer in sync with reality so a fresh
        client paints the chat without phantom prompts.

        Returns True if a matching event was found and removed.
        """
        if not request_id:
            return False
        before = len(self._events)
        self._events = [
            ev
            for ev in self._events
            if not (
                ev.get("name") == "ciao.permission_request"
                and ev["value"].get("request_id") == request_id
                and (not session_id or ev["value"].get("session_id") == session_id)
            )
        ]
        removed = len(self._events) < before
        self.publish_live({
            "type": "permission_resolved",
            "request_id": request_id,
            "session_id": session_id,
        })
        return removed

    def resolve_question(self, request_id: str, session_id: str = "") -> bool:
        """Remove a resolved native question from replay and notify clients."""
        if not request_id:
            return False
        before = len(self._events)
        calls = {
            ev["toolCallId"] for ev in self._events
            if ev.get("toolCallName") == "AskUserQuestion"
            and ev["ciao"].get("request_id") == request_id
            and (not session_id or ev["ciao"].get("session_id") == session_id)
        }
        self._events = [ev for ev in self._events if ev.get("toolCallId") not in calls]
        removed = len(self._events) < before
        self.publish_live({
            "type": "question_resolved",
            "request_id": request_id,
            "session_id": session_id,
        })
        return removed

    def open_capability(self, request_id: str) -> bool:
        """Register an open capability question for ``request_id``.

        Called by the image-capability pre-flight after it publishes the
        question event, so the waiting coroutine and the client's eventual
        ``capability_response`` share one asyncio.Event. Returns False when a
        question for this request_id is already open.
        """
        if not request_id:
            return False
        if self.pending_capability is None:
            self.pending_capability = {}
        if request_id in self.pending_capability:
            return False
        self.pending_capability[request_id] = {"event": asyncio.Event(), "answer": None}
        return True

    def resolve_capability(
        self, request_id: str, action: str, model_id: str = ""
    ) -> bool:
        """Resolve an open capability question with the client's answer.

        Strips the question from the replay buffer (so a reconnect does not
        re-render a card for an already-resolved request) and wakes the
        pre-flight waiter with ``{"action": action, "model_id": model_id}``.
        Returns False when no question is open for ``request_id``.
        """
        if not request_id:
            return False
        entry = None
        if self.pending_capability is not None:
            entry = self.pending_capability.pop(request_id, None)
        self._events = [
            ev
            for ev in self._events
            if not (
                ev.get("name") == "ciao.model_capability_question"
                and ev["value"].get("request_id") == request_id
            )
        ]
        if entry is None:
            return False
        entry["answer"] = {"action": action, "model_id": model_id}
        entry["event"].set()
        return True

    @property
    def managed_mcp(self) -> ManagedMcpAttachment | None:
        return self._managed_mcp

    @managed_mcp.setter
    def managed_mcp(self, attachment: ManagedMcpAttachment | None) -> None:
        if self._managed_mcp is not attachment:
            self.invalidate_note_effects()
        self._managed_mcp = attachment

    def invalidate_note_effects(self) -> None:
        attachment = self._managed_mcp
        if attachment is not None and attachment.registry is not None:
            attachment.registry.invalidate_note(attachment.bearer)

    def finish(self) -> None:
        """Mark the stream complete and notify subscribers."""
        with self.publish_lock:
            if self._done:
                return
            self.invalidate_note_effects()
            self._done = True
            self.publish_generation += 1
            self.publish_active = False
            self.publish_turn_index = None
            self.running_turn_index = None
        self._record(self.conversation.finish(), self.execution)
        for queue in list(self._subs):
            try:
                queue.put_nowait(None)  # sentinel
            except asyncio.QueueFull:
                pass

    def begin_publish_turn(self, turn_index: int | None) -> int:
        """Publish a new active-turn generation while holding the Stop fence."""
        with self.publish_lock:
            self.publish_generation += 1
            self.publish_turn_index = turn_index
            self.publish_active = turn_index is not None
            self.running_turn_index = turn_index
            self.turn_timing = TurnTiming()
            return self.publish_generation

    def end_publish_turn(self, generation: int) -> None:
        """Invalidate only the turn generation that is actually ending."""
        with self.publish_lock:
            if generation != self.publish_generation:
                return
            self.publish_generation += 1
            self.publish_active = False
            self.publish_turn_index = None
            self.running_turn_index = None

    def create_turn_task(
        self,
        coroutine_factory: Callable[[], Coroutine[Any, Any, Any]],
        *,
        generation: int,
        name: str,
    ) -> asyncio.Task[Any]:
        """Run a turn with lifecycle invalidation before its Task is complete."""

        async def run() -> Any:
            try:
                return await coroutine_factory()
            finally:
                self.end_publish_turn(generation)

        return asyncio.create_task(run(), name=name)

    def stop_publish_turn(self) -> None:
        """Fence active share publication before a stop cancels the turn."""
        with self.publish_lock:
            self.user_stopped = True
            self.publish_generation += 1
            self.publish_active = False
            self.publish_turn_index = None
            self.running_turn_index = None

    async def subscribe(self) -> AsyncIterator[dict]:
        """Internal dispatch subscription; execution attribution stays off the wire."""
        async for event in self.conversation_events():
            if (fact := _dispatch_fact(event)) is not None:
                yield fact

    async def conversation_events(self, *, mark_buffered_text: bool = False) -> AsyncIterator[dict]:
        """Replay and follow the same canonical AG-UI events."""
        queue: asyncio.Queue[dict | None] = asyncio.Queue()
        # Replay the buffer before accepting live events.
        for ev in self._events:
            # Per-subscriber only: a newly opened tab cannot infer that the
            # first text it receives has already been delivered elsewhere.
            if mark_buffered_text and ev["type"] == "TEXT_MESSAGE_CONTENT":
                ev = {**ev, "ciao": {**(ev.get("ciao") or {}), "buffered": True}}
            queue.put_nowait(ev)
        if self._done:
            queue.put_nowait(None)
        self._subs.add(queue)
        try:
            while True:
                try:
                    item = await asyncio.wait_for(
                        queue.get(), timeout=STREAM_KEEPALIVE_SECONDS
                    )
                except asyncio.TimeoutError:
                    # Idle gap (e.g. a background tool with no parent-side
                    # events). Emit a keepalive so the socket has traffic and
                    # a dead one is detected on the next send.
                    yield control({"type": "keepalive"})
                    continue
                if item is None:
                    return
                yield item
        finally:
            self._subs.discard(queue)


_MAX_RETAINED_DISPATCH_STREAMS = 8
_MAX_ACTIVITY_BATCHES = 32


class DispatchStreamWatch:
    """Retain ordered admissions until the owning dispatch reads them."""

    def __init__(self) -> None:
        self._pending: deque[ChatStream] = deque()
        self._last: ChatStream | None = None
        self.ambiguous = False

    def add(self, stream: ChatStream) -> None:
        if self.ambiguous:
            return
        if (
            len(self._pending) >= _MAX_RETAINED_DISPATCH_STREAMS
            or (self._last is not None and not self._last.done)
        ):
            self.ambiguous = True
            self.clear()
        else:
            self._last = stream
            self._pending.append(stream)

    def discard_initial(self, stream: ChatStream) -> None:
        if self._pending and self._pending[0] is stream:
            self._pending.popleft()

    def take(self) -> ChatStream | None:
        return self._pending.popleft() if self._pending else None

    def clear(self) -> None:
        self._pending.clear()
        self._last = None

    @property
    def settled(self) -> bool:
        return not self.ambiguous and not self._pending


class ChatStreamBroker:
    """Tracks one ChatStream per chat_id."""

    def __init__(self) -> None:
        self._streams: dict[str, ChatStream] = {}
        self._dispatch_watches: dict[str, DispatchStreamWatch] = {}
        self._activity: dict[str, set[asyncio.Queue[ChatStream]]] = {}

    @contextmanager
    def watch_activity(self, chat_id: str) -> Iterator[asyncio.Queue[ChatStream]]:
        """Keep short, already finished activity batches for this socket between attachments."""
        queue: asyncio.Queue[ChatStream] = asyncio.Queue(maxsize=_MAX_ACTIVITY_BATCHES)
        listeners = self._activity.setdefault(chat_id, set())
        listeners.add(queue)
        try:
            yield queue
        finally:
            listeners.remove(queue)
            if not listeners:
                del self._activity[chat_id]

    def publish_activity(self, chat_id: str, batch: ChatStream) -> None:
        """Activity has no active turn. Only this chat's sockets and dispatch watch see it."""
        batch.activity_only = True
        batch.finish()
        if watch := self._dispatch_watches.get(chat_id):
            watch.add(batch)
        for queue in self._activity.get(chat_id, ()):
            if queue.full():
                queue.get_nowait()  # Prefer recent settlements; history holds every card.
            queue.put_nowait(batch)

    def watch_dispatch(self, chat_id: str) -> DispatchStreamWatch | None:
        """Watch future registrations, with at most one owner per chat."""
        if chat_id in self._dispatch_watches:
            return None
        watch = DispatchStreamWatch()
        self._dispatch_watches[chat_id] = watch
        return watch

    def release_dispatch_watch(self, chat_id: str, watch: DispatchStreamWatch) -> None:
        if self._dispatch_watches.get(chat_id) is watch:
            del self._dispatch_watches[chat_id]
            watch.clear()

    def get(self, chat_id: str) -> ChatStream | None:
        """Return the active (not-yet-done) stream for this chat, if any."""
        stream = self._streams.get(chat_id)
        if stream is None or stream.done:
            return None
        return stream

    def register(self, chat_id: str, stream: ChatStream) -> None:
        """Replace this chat's stream without finishing whatever was there.

        KNOWN HAZARD (not fixed here): if the previous entry was live
        (`not previous.done`) and had a subscriber attached, this leaves
        that subscriber stuck. `_attach_streams` (ciao/web/routes_chat.py)
        only re-polls the broker after its current `_forward_stream` call
        returns, and that call only returns once `subscribe()` yields the
        `None` sentinel from `finish()`. A stream nobody ever finishes keeps
        yielding keepalives (see `subscribe()` above) forever, so the client
        looks alive but never re-attaches to the stream that replaced this
        one. Both current call sites (`ProjectChatManager.start_stream` and
        `_drain_between_turns`) route the old stream's `finish()` through an
        `asyncio.Task.cancel()` that is fire-and-forget relative to this
        call, so cleanup normally lands a tick later — a race window, not a
        guarantee.
        """
        stream.conversation.chat_id = chat_id
        previous = self._streams.get(chat_id)
        if previous is not None and previous is not stream:
            previous.invalidate_note_effects()
        watch = self._dispatch_watches.get(chat_id)
        if watch is not None and self._streams.get(chat_id) is not stream:
            watch.add(stream)
        self._streams[chat_id] = stream
        # A short run may finish and leave the broker before the next socket poll.
        if previous is not stream:
            for queue in self._activity.get(chat_id, ()):
                if queue.full():
                    queue.get_nowait()
                queue.put_nowait(stream)

    def clear(self, chat_id: str, stream: ChatStream | None = None) -> None:
        """Drop the stream for this chat (only if it matches, to avoid racing).

        Does not call `stream.finish()` — see the hazard note on `register`.
        """
        current = self._streams.get(chat_id)
        if current is None:
            return
        if stream is not None and current is not stream:
            return
        current.invalidate_note_effects()
        self._streams.pop(chat_id, None)


class EventsSubscription:
    """One consumer of `EventsHub`.

    Registered with the hub on construction, so events published after
    `EventsHub.attach()` returns are queued even before iteration starts. The
    caller must `close()` it.
    """

    _RESYNC: dict = {"type": "resync"}

    def __init__(self, hub: "EventsHub") -> None:
        self._hub = hub
        self._queue: asyncio.Queue[dict] = asyncio.Queue(maxsize=256)

    def offer(self, payload: dict) -> None:
        try:
            self._queue.put_nowait(payload)
        except asyncio.QueueFull:
            # A dropped event can be `chat_streaming_done`, which a client
            # cannot infer. Discard the backlog and end the stream so the
            # socket reconnects and takes a fresh snapshot instead.
            logger.warning("EventsHub subscriber queue full, forcing resync")
            while not self._queue.empty():
                self._queue.get_nowait()
            self._queue.put_nowait(self._RESYNC)
            self.close()

    def close(self) -> None:
        self._hub._subs.discard(self)

    async def __aiter__(self) -> AsyncIterator[dict]:
        """Yield live events until closed; ends after a forced resync."""
        while True:
            try:
                payload = await asyncio.wait_for(
                    self._queue.get(), timeout=STREAM_KEEPALIVE_SECONDS
                )
            except asyncio.TimeoutError:
                # Keep the idle /ws/events socket warm (see
                # STREAM_KEEPALIVE_SECONDS). Without traffic it can die
                # half-open and miss the `chat_streaming_done` recovery
                # signal a client uses to refetch after a quiet turn.
                yield {"type": "keepalive"}
                continue
            if payload is self._RESYNC:
                return
            yield payload


class EventsHub:
    """App-wide pub/sub for cross-chat awareness events.

    Used by the global `/ws/events` socket so a client stays informed about
    activity in chats it isn't viewing (per-project spinner, unread badges,
    in-app toasts). Distinct from `ChatStream`, which carries per-turn deltas.

    Events are fire-and-forget; no replay buffer. Subscribers only see events
    that fire after they attach; past activity comes from REST.
    """

    def __init__(self) -> None:
        self._subs: set[EventsSubscription] = set()

    @property
    def subscriber_count(self) -> int:
        """Number of live global-event consumers."""
        return len(self._subs)

    def publish(self, payload: dict) -> None:
        """Fan-out to live subscribers."""
        for sub in list(self._subs):
            sub.offer(payload)

    def attach(self) -> EventsSubscription:
        """Register a consumer now; iterate it and `close()` it when done."""
        sub = EventsSubscription(self)
        self._subs.add(sub)
        return sub
