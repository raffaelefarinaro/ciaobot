"""The control-plane delegation lifecycle in ``ciao.control_plane`` (#1033, B5).

``ciao.task_attempts.py`` holds the durable records; this file is about the
decisions only the service can make, and the four properties the plan binds:

- **No implicit bypass.** Delegation calls ``pcm.start_stream(chat_id, prompt)``
  and never names ``unattended``. The recording fake asserts the call carries
  *exactly* chat, prompt and its ``origin`` — so an approval card the delegated turn raises is an
  ordinary Needs-you card, and a later "just this once" cannot add the flag
  quietly.
- **Durable before the side effect.** The attempt and the task's linkage are both
  written before the turn starts, and the recording fake proves it by reading the
  store and the task file at the moment ``start_stream`` is called.
- **One attempt, one chat.** A double click returns the attempt that already
  exists and creates no second chat, and the reply says which happened.
- **A finished turn is a review, not a completion.** The task settles
  ``ready_for_review`` and the store still refuses an agent's completion.

Real config, real control plane, real stores over throwaway vaults; only the chat
manager is a fake, because a model turn is the one thing these must not do.

Every test is ``async`` because that is where the service runs. ``start_stream``
creates an asyncio task and is only legal on a loop, so the service settles an
attempt from a background watcher task on the same loop — exactly as it does in
the engine. :func:`_end_turns` is how a test ends a turn: it opens the fake
stream's gate and lets the watcher drain, rather than sleeping for it.
"""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.control_plane import AgentPrincipal, ControlPlaneError, CiaoControlPlane
from ciao.task_decisions import read_decisions


class _RecordingStream:
    """A turn the test ends by hand, replaying the events it published.

    `subscribe()` waits on :attr:`finish` before yielding, which is what a real
    turn does: `ProjectChatManager` returns a stream that runs until the provider
    ends it. A test that leaves the gate shut is looking at a running turn, which
    is the state most of these assertions are about; a test that opens it ends the
    turn with the events it published.

    The shape the service depends on is unchanged either way: an async iterator
    that yields stream events and then returns.
    """

    def __init__(self, events: list[dict[str, Any]]) -> None:
        self.events = events
        self.subscribed = 0
        self.finish = asyncio.Event()
        #: Messages the fake was handed to queue into this still-running turn, in
        #: order. The real manager hands these to the drive loop as the turn's own
        #: follow-ups and ends the stream only after they have run.
        self.queued: list[str] = []

    async def subscribe(self):
        self.subscribed += 1
        await self.finish.wait()
        for event in self.events:
            yield event


async def _end_turns(pcm: _RecordingPcm, *, index: int | None = None) -> None:
    """End running fake turns and let the service's watchers drain.

    The watcher is a background task on the loop, so a test that wants the settled
    state opens the gate and yields until the tasks are done rather than sleeping
    for a guess. Yielding is enough because the watcher does no real I/O beyond the
    store write, which is synchronous.

    ``index`` ends one turn and leaves the rest running, which is how a test asks
    "what does the *old* watcher do now" without also settling the attempt that
    replaced it. ``streams`` is only cleared when every turn was ended, so an
    indexed call leaves the list an addressable record of which turn is which.
    """
    streams = pcm.streams if index is None else [pcm.streams[index]]
    for stream in streams:
        stream.finish.set()
    for _ in range(50):
        await asyncio.sleep(0)
    if index is None:
        pcm.streams.clear()


class _RecordingPcm:
    """The chat manager, recorded.

    Every call these tests care about is appended to `calls`, and `start_stream`
    snapshots what the attempt store and the task file said *at that moment* — the
    only honest way to assert that persistence happens before the side effect,
    rather than after it happened to be written.
    """

    def __init__(self, config: CiaoConfig) -> None:
        self.config = config
        self.projects = {
            "project-home": SimpleNamespace(
                project_id="project-home", name="Home", workspace="personal"
            ),
            "project-general": SimpleNamespace(
                project_id="project-general", name="General", workspace="personal"
            ),
            "project-work": SimpleNamespace(
                project_id="project-work", name="Work", workspace="work"
            ),
        }
        self.chats: dict[str, SimpleNamespace] = {}
        self.calls: list[tuple[str, tuple[Any, ...], dict[str, Any]]] = []
        self.start_stream_kwargs: list[dict[str, Any]] = []
        self.streams: list[_RecordingStream] = []
        #: What the next ``start_stream`` publishes, and what it answers.
        self.next_events: list[dict[str, Any]] = [
            {"type": "result", "text": "done", "is_error": False}
        ]
        self.raise_on_start: Exception | None = None
        self.raise_on_create: Exception | None = None
        #: The (provider, model) each ``create_chat`` was asked for, in call order.
        self.runtimes: list[tuple[Any, Any]] = []
        #: The (provider, model) a chat created without either resolves to.
        self.default_runtime: tuple[str, str] = ("claude", "")
        #: How many times ``stop_chat`` was actually awaited. Zero after a stop
        #: means the coroutine was built and dropped, which is the bug.
        self.stop_awaited = 0
        #: Snapshots taken inside ``start_stream``, in call order.
        self.at_start: list[dict[str, Any]] = []
        #: Subscribers to "a turn a person started has begun", as the real manager
        #: keeps them. The control plane registers one in its constructor.
        self.turn_started: list[Any] = []
        self._next_chat = 0

    # -- workspace resolution and projects ----------------------------

    def _workspace_vault_root(self, workspace: str) -> Path:
        return self.config.workspace_vault_root(workspace)

    def get_project(self, project_id: str):
        return self.projects.get(project_id)

    def list_projects(self, workspace: str | None = None):
        return [
            project
            for project in self.projects.values()
            if workspace is None or project.workspace == workspace
        ]

    def create_project(self, name: str, workspace: str):
        project = SimpleNamespace(
            project_id=f"project-{name.lower()}", name=name, workspace=workspace
        )
        self.projects[project.project_id] = project
        return project

    # -- chats --------------------------------------------------------

    def create_chat(
        self, project_id, title="New Chat", model=None, mode=None, provider=None, helper=None
    ):
        if self.raise_on_create is not None:
            raise self.raise_on_create
        self._next_chat += 1
        chat_id = f"chat-{self._next_chat}"
        chat = SimpleNamespace(
            chat_id=chat_id,
            project_id=project_id,
            title=title,
            mode=mode,
            archived=False,
            helper=helper or {},
            pending_question="",
            pending_permission="",
            user_turn_count=1,
            user_turn_unattended={},
            # What the real manager stores: the explicit runtime, else the defaults.
            provider=provider or self.default_runtime[0],
            model=model or self.default_runtime[1],
        )
        self.chats[chat_id] = chat
        self.calls.append(
            ("create_chat", (project_id,), {"title": title, "mode": mode, "helper": helper})
        )
        self.runtimes.append((provider, model))
        return chat

    def update_chat(
        self,
        chat_id,
        *,
        title=None,
        model=None,
        provider=None,
        mode=None,
        project_id=None,
        thinking_level=None,
    ):
        """The real manager's keyword-only signature, field for field.

        The service never calls this — the provenance stamp goes in at
        ``create_chat``, because the real ``update_chat`` has no ``helper``
        parameter and a call naming one raises ``TypeError``. A fake taking
        ``**fields`` would have swallowed that and hidden it: every delegated chat
        carried ``attempt_id: "000…0"``, linking back to nothing. The signature is
        pinned here so the next caller of a parameter that does not exist fails in
        this fake rather than in production.
        """
        chat = self.chats.get(chat_id)
        if chat is None:
            return None
        for key, value in (
            ("title", title),
            ("mode", mode),
            ("project_id", project_id),
        ):
            if value is not None:
                setattr(chat, key, value)
        self.calls.append(
            ("update_chat", (chat_id,), {"title": title, "mode": mode, "project_id": project_id})
        )
        return chat

    def get_chat(self, chat_id):
        return self.chats.get(chat_id)

    def set_task_owner(self, chat_id, helper, *, expected):
        assert self.chats[chat_id].helper == expected
        self.chats[chat_id].helper = helper

    def get_active_stream(self, chat_id):
        """The turn still running in this chat, or ``None``.

        A stream whose gate the test opened has ended, which is the same answer the
        real broker gives once a stream is gone from it.
        """
        for stream in reversed(self.streams):
            if not stream.finish.is_set():
                return stream
        return None

    def queue_message(self, chat_id, text, images=None, entry_id=None):
        """Park a message into the running turn, as the composer's WebSocket does.

        ``False`` when no turn is running, which is the manager's own signal to
        start one instead.
        """
        stream = self.get_active_stream(chat_id)
        if stream is None:
            return False
        stream.queued.append(text)
        return True

    async def stop_chat(self, chat_id):
        """The manager's Stop, which is ``async`` — as the real one is.

        The flag is set only *inside* the coroutine, so a caller that built one and
        never awaited it leaves :attr:`stop_awaited` false. That is the assertion
        that matters: an un-awaited ``stop_chat`` returns a coroutine nobody runs, so
        the provider turn keeps running while the attempt is recorded ``stopped``
        over it, and a synchronous fake cannot see that at all.
        """
        self.calls.append(("stop_chat", (chat_id,), {}))
        self.stop_awaited += 1
        return True

    def start_stream(self, chat_id, prompt, *args, **kwargs):
        # The recording that matters: exactly what the turn was handed, and what
        # was already on disk when it was handed it.
        self.start_stream_kwargs.append({"args": args, **kwargs})
        self.calls.append(("start_stream", (chat_id, prompt), dict(kwargs)))
        self.at_start.append(self._snapshot(chat_id))
        if self.raise_on_start is not None:
            raise self.raise_on_start
        stream = _RecordingStream(self.next_events)
        self.streams.append(stream)
        # `ChatStreaming.start_drive` announces every attended turn, this one
        # included: the real manager makes no distinction between the turns the
        # board starts and the ones a keystroke in a chat does.
        self.notify_turn_started(chat_id, stream)
        return stream

    # -- the turn-start announcement ------------------------------------

    def on_turn_started(self, callback):
        self.turn_started.append(callback)

    def answer_in_chat(self, chat_id: str, text: str) -> _RecordingStream:
        """Start a turn the way the composer does: the same call, nothing more.

        Named apart from `start_stream` so a test says *whose* turn this is — the
        board never starts this one, and would otherwise never learn of it.
        """
        return self.start_stream(chat_id, text)

    def notify_turn_started(self, chat_id: str, stream: _RecordingStream) -> None:
        for callback in tuple(self.turn_started):
            callback(chat_id, stream)

    # -- the assertion helper ----------------------------------------

    def _snapshot(self, chat_id: str) -> dict[str, Any]:
        """What a turn could see at the instant it started."""
        attempts_path = self.config.state_path.parent / "task-attempts-personal.json"
        attempts: dict[str, Any] = {}
        if attempts_path.is_file():
            attempts = json.loads(attempts_path.read_text(encoding="utf-8"))["attempts"]
        task_files = sorted(
            (self.config.workspace_vault_root("personal") / "Workspace" / "Tasks").glob(
                "*.md"
            )
        )
        linked = None
        linked_revision = ""
        for path in task_files:
            if f"chat_id: {chat_id}" in path.read_text(encoding="utf-8"):
                from ciao.task_board import parse_task

                linked = path.stem
                linked_revision = parse_task(
                    path.read_bytes(), expected_id=path.stem
                ).revision
                break
        return {
            "attempts": attempts,
            "linked_task_id": linked,
            "linked_task_revision": linked_revision,
        }


def _agent_says_done(plane: CiaoControlPlane, workspace: str = "personal") -> None:
    """The agent's own "done", from the chat holding each live attempt (#1064).

    A clean end of turn is only a result to review when the agent reported one;
    these tests are about what happens to a reviewed result, so they report it
    the way a delegated agent does before its turn ends.
    """
    for live in _attempt_store(plane, workspace).live_by_task().values():
        plane.workspace_task_report(
            workspace, live.task_id, outcome="done", summary="Did the work.", chat_id=live.chat_id
        )


def _world(tmp_path: Path) -> tuple[CiaoControlPlane, _RecordingPcm]:
    config = CiaoConfig(
        pwa_auth_token="test",
        workspace_root=tmp_path,
        state_path=tmp_path / ".runtime" / "state.json",
        media_root=tmp_path / ".runtime" / "media",
        vault_root=tmp_path / "memory-vault",
        workspaces={
            "personal": WorkspaceConfig(name="personal", vault_root="memory-vault/personal"),
            "work": WorkspaceConfig(name="work", vault_root="memory-vault/work"),
        },
    )
    pcm = _RecordingPcm(config)
    plane = CiaoControlPlane(
        config, project_chat_manager=pcm, schedule_manager=SimpleNamespace()
    )
    return plane, pcm


def _principal(workspace: str = "personal") -> AgentPrincipal:
    return AgentPrincipal(
        token_id="t",
        chat_id="chat-agent",
        project_id="project-home",
        workspace=workspace,
        provider="claude",
    )


def _create(
    plane: CiaoControlPlane, workspace: str = "personal", **fields: Any
) -> dict[str, Any]:
    # A delegation must describe its work (MIN_DELEGATION_CHARS), so a fixture
    # that does not name a body gets one that does. Tests of the rule itself
    # pass their own body.
    fields.setdefault("body", "Write the runbook steps, links and acceptance criteria.")
    return plane.workspace_task_create(workspace, **fields)


def _tasks_dir(plane: CiaoControlPlane, workspace: str = "personal") -> Path:
    return plane.config.workspace_vault_root(workspace) / "Workspace" / "Tasks"


def _attempt_store(plane: CiaoControlPlane, workspace: str = "personal"):
    from ciao.task_attempts import TaskAttemptStore

    return TaskAttemptStore(
        workspace=workspace,
        runtime_dir=Path(plane.config.state_path).parent,
        clock=lambda: datetime.now(UTC),
    )


def _delegate(
    plane: CiaoControlPlane, task: dict[str, Any], **fields: Any
) -> dict[str, Any]:
    return plane.workspace_task_delegate(
        "personal", task["id"], expected_revision=task["revision"], **fields
    )


async def _act(
    plane: CiaoControlPlane, attempt_id: str, action: str, **fields: Any
) -> dict[str, Any]:
    """One attempt gesture, awaited — ``stop`` and ``detach`` call an async Stop."""
    return await plane.workspace_task_attempt_action(
        "personal", attempt_id, action, **fields
    )


def _get_task(
    plane: CiaoControlPlane, task_id: str, workspace: str = "personal"
) -> dict[str, Any]:
    return plane.workspace_task_get(workspace, task_id)


def _starts(pcm: _RecordingPcm) -> list[tuple[Any, ...]]:
    return [call[1] for call in pcm.calls if call[0] == "start_stream"]


def _creates(pcm: _RecordingPcm) -> list[tuple[Any, ...]]:
    return [call[1] for call in pcm.calls if call[0] == "create_chat"]


async def test_a_vague_task_is_refused_before_any_chat_is_made(tmp_path: Path) -> None:
    """A title plus description under MIN_DELEGATION_CHARS asks the user back.

    The agent would have to ask what "Do the thing." means, so the delegation is
    refused up front, with nothing started and no chat created.
    """
    from ciao.control_plane import ControlPlaneError

    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Do the thing.", body="")

    with pytest.raises(ControlPlaneError) as refused:
        _delegate(plane, task)

    assert refused.value.code == "invalid_task"
    assert str(refused.value) == "Describe the task in at least a sentence before delegating"
    assert _creates(pcm) == []


async def test_title_and_description_together_meet_the_delegation_minimum(
    tmp_path: Path,
) -> None:
    from ciao.control_plane import MIN_DELEGATION_CHARS, ControlPlaneError

    plane, _pcm = _world(tmp_path)
    # "Ship it" + " " + body is one character under the minimum, then exactly at it.
    body = "x" * (MIN_DELEGATION_CHARS - len("Ship it") - 2)
    short = _create(plane, title="Ship it", body=body)
    with pytest.raises(ControlPlaneError, match="at least a sentence"):
        _delegate(plane, short)

    enough = _create(plane, title="Ship it", body=body + "x")
    assert _delegate(plane, enough)["created"] is True


# ── One ordinary chat, no bypass ────────────────────────────────────────


async def test_a_delegation_creates_exactly_one_ordinary_chat(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Draft the migration runbook", body="Steps and links.")

    outcome = _delegate(plane, task)

    assert outcome["created"] is True
    assert outcome["chat_id"] == "chat-1"
    assert outcome["project_id"] == "project-general"
    assert outcome["project_origin"] == "general"
    assert len(_creates(pcm)) == 1
    assert _creates(pcm)[0] == ("project-general",)
    # The chat is titled for the task and takes no mode of its own: an ordinary
    # chat in the resolved project, on the operator's own defaults.
    created = [call for call in pcm.calls if call[0] == "create_chat"][0]
    assert created[2]["title"] == "Draft the migration runbook"
    assert created[2]["mode"] is None


async def test_start_stream_is_called_with_no_unattended_and_nothing_else(
    tmp_path: Path,
) -> None:
    """The whole no-escalation property, asserted on the call itself.

    ``unattended=True`` makes the permission broker deny every approval request,
    so a delegation that named it would run a turn nobody could approve anything in. The recording fake pins the exact
    kwargs, so adding the flag later fails here rather than in production.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Wire the board", body="Connect the board to the chat engine.")

    _delegate(plane, task)

    assert len(pcm.start_stream_kwargs) == 1
    assert pcm.start_stream_kwargs[0] == {"args": (), "origin": "task_delegation", "unattended": False, "hops": 0}, (
        pcm.start_stream_kwargs
    )
    assert [call for call in pcm.calls if call[0] == "start_stream"][0][2] == {
        "origin": "task_delegation", "unattended": False, "hops": 0,
    }, "start_stream was given keyword arguments other than origin and a person's provenance"


async def test_the_prompt_is_built_from_the_record_and_carries_no_caller_text(
    tmp_path: Path,
) -> None:
    """There is no body key through which a request could rewrite the instruction:
    a delegation hands over the task the user filed, or nothing."""
    plane, pcm = _world(tmp_path)
    task = _create(
        plane, title="Draft the migration runbook", body="Steps, links, criteria."
    )
    _delegate(plane, task)

    _chat_id, prompt = _starts(pcm)[0]
    assert "Draft the migration runbook" in prompt
    assert "Steps, links, criteria." in prompt
    assert task["revision"] in prompt
    assert "<task-board-task>" in prompt
    # And it says the one thing a finishing agent gets wrong.
    assert "do not mark the task done" in prompt.lower()


async def test_the_chat_carries_provenance_naming_the_task_and_the_attempt(
    tmp_path: Path,
) -> None:
    """The stamp is what makes the chat findable again after a reload or a
    restart: nothing else records which task and which attempt a chat is for."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Wire the board")

    outcome = _delegate(plane, task)

    stamp = pcm.get_chat(outcome["chat_id"]).helper
    assert stamp["kind"] == "task_delegation"
    assert stamp["task_id"] == task["id"]
    assert stamp["task_revision"] == task["revision"]
    assert stamp["attempt_id"] == outcome["attempt"]["attempt_id"]
    # A real attempt id, not a placeholder: the store mints one for the chat and
    # records *that same* one, so the stamp names something a reader can look up.
    assert stamp["attempt_id"] == _attempt_store(plane).get(
        stamp["attempt_id"]
    ).attempt_id


async def test_the_provenance_is_stamped_once_at_creation_and_never_restamped(
    tmp_path: Path,
) -> None:
    """The stamp is exact or the chat does not exist.

    The real ``ProjectChatManager.update_chat`` has no ``helper`` parameter, so the
    old "create with a placeholder, restamp afterwards" wrote
    ``attempt_id: "000…0"`` on every delegated chat and swallowed the ``TypeError``
    that told it so. The id is now minted before the chat is created, so the stamp
    and the attempt store can only ever agree — and nothing writes it twice.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Stamped once")

    _delegate(plane, task)

    assert [call for call in pcm.calls if call[0] == "update_chat"] == [], (
        "the provenance was written by a second call rather than at creation"
    )
    created = [call for call in pcm.calls if call[0] == "create_chat"][0]
    assert created[2]["helper"]["attempt_id"] != "0" * 32


async def test_a_done_task_cannot_be_delegated(tmp_path: Path) -> None:
    """Delegation hands the task over as ``in_progress``/``agent``, so delegating a
    finished one would reopen it — and an agent could undo a completion the user
    made by hand. Reopening is the user's own move out of *Done*."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Shipped")
    done = plane.workspace_task_action(
        "personal",
        "complete",
        task["id"],
        expected_revision=task["revision"],
        actor="user",
    )

    with pytest.raises(ControlPlaneError) as excinfo:
        _delegate(plane, done)

    assert excinfo.value.code == "invalid_task"
    assert "Done" in str(excinfo.value), "the refusal must say what to do about it"
    assert _creates(pcm) == []
    assert _starts(pcm) == []
    assert _attempt_store(plane).live_by_task() == {}
    assert _get_task(plane, task["id"])["status"] == "done"


async def test_an_agent_cannot_reopen_a_done_task_by_delegating_it(
    tmp_path: Path,
) -> None:
    """The same refusal over MCP, where there is no user session to catch it."""
    plane, _pcm = _world(tmp_path)
    principal = _principal()
    created = plane.task_create(principal, title="Shipped")["data"]
    done = plane.workspace_task_action(
        "personal",
        "complete",
        created["id"],
        expected_revision=created["revision"],
        actor="user",
    )

    with pytest.raises(ControlPlaneError) as excinfo:
        plane.task_delegate(principal, created["id"], expected_revision=done["revision"])

    assert excinfo.value.code == "invalid_task"
    assert _get_task(plane, created["id"])["status"] == "done"
    assert _attempt_store(plane).live_by_task() == {}


async def test_a_done_task_is_delegatable_again_once_moved_out_of_done(
    tmp_path: Path,
) -> None:
    """The refusal is about the column, not a one-way door: moving it back is the
    user's own gesture and delegation works from there."""
    plane, _pcm = _world(tmp_path)
    task = _create(plane, title="Revisit")
    done = plane.workspace_task_action(
        "personal", "complete", task["id"], expected_revision=task["revision"], actor="user"
    )
    reopened = plane.workspace_task_update(
        "personal",
        task["id"],
        expected_revision=done["revision"],
        changes={"status": "backlog"},
        actor="user",
    )

    outcome = _delegate(plane, reopened)

    assert outcome["created"] is True


async def test_the_tasks_own_project_is_the_host_when_it_has_one(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Bound", project_id="Home")

    outcome = _delegate(plane, task)

    assert outcome["project_id"] == "project-home"
    assert outcome["project_origin"] == "task"
    assert pcm.get_chat(outcome["chat_id"]).project_id == "project-home"


async def test_an_explicit_project_overrides_the_tasks_own(tmp_path: Path) -> None:
    plane, _pcm = _world(tmp_path)
    task = _create(plane, title="Bound", project_id="Home")

    outcome = _delegate(plane, task, project_id="project-general")

    assert outcome["project_id"] == "project-general"
    assert outcome["project_origin"] == "requested"


async def test_a_foreign_or_deleted_project_is_refused_not_fallen_back(
    tmp_path: Path,
) -> None:
    """Deleting a project must stop work arriving in it, so a named project that
    cannot be resolved fails rather than quietly running in General."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Bound")

    with pytest.raises(ControlPlaneError) as excinfo:
        _delegate(plane, task, project_id="project-work")

    assert excinfo.value.code == "project_not_found"
    assert _creates(pcm) == []
    assert _starts(pcm) == []
    assert _attempt_store(plane).live_by_task() == {}


async def test_a_workspace_with_no_general_project_is_refused(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    del pcm.projects["project-general"]
    task = _create(plane, title="Nowhere to run")

    with pytest.raises(ControlPlaneError) as excinfo:
        _delegate(plane, task)

    assert excinfo.value.code == "project_not_found"
    assert _creates(pcm) == []


# ── Durable before the side effect ──────────────────────────────────────


async def test_the_attempt_and_the_linkage_are_persisted_before_the_turn(
    tmp_path: Path,
) -> None:
    """The order is the contract. Written after, a crash in between would leave an
    orphan chat nothing points at — and a board that cannot tell a delegated task
    from an undelegated one."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Durable first")

    _delegate(plane, task)

    assert len(pcm.at_start) == 1
    seen = pcm.at_start[0]
    assert seen["linked_task_id"] == task["id"]
    # One attempt, already on disk, naming the chat the turn is about to run in.
    assert len(seen["attempts"]) == 1
    attempt = next(iter(seen["attempts"].values()))
    assert attempt["state"] == "running"
    assert attempt["chat_id"] == "chat-1"
    # Bound to the revision the linkage write left behind, which is the record the
    # agent is now working against.
    assert attempt["task_revision"] == seen["linked_task_revision"]


async def test_the_linked_task_says_so_on_disk(tmp_path: Path) -> None:
    """The task file is the board's own record, so the linkage has to be in the
    file: a card that cannot say which chat is working on it cannot be stopped."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Linked")
    outcome = _delegate(plane, task)

    raw = (_tasks_dir(plane) / f"{task['id']}.md").read_text(encoding="utf-8")
    assert f"chat_id: {outcome['chat_id']}" in raw
    assert f"attempt_id: {outcome['attempt']['attempt_id']}" in raw
    # Delegation hands the task over: in progress, for the agent, which is what
    # is the hand-over shape the review column follows from.
    assert "status: in_progress" in raw
    assert "assignee: agent" in raw


async def test_the_task_row_carries_the_attempt_facts_a_board_draws(
    tmp_path: Path,
) -> None:
    plane, _pcm = _world(tmp_path)
    task = _create(plane, title="Badged")
    outcome = _delegate(plane, task)

    row = outcome["task"]
    assert row["attempt_state"] == "running"
    assert row["live_attempt_id"] == outcome["attempt"]["attempt_id"]
    assert row["chat_id"] == outcome["chat_id"]
    # And the list rows carry them too, so a board draws a badge without a second
    # request per card.
    listed = plane.workspace_task_list("personal")
    assert listed[0]["attempt_state"] == "running"
    assert listed[0]["live_attempt_id"] == outcome["attempt"]["attempt_id"]


async def test_a_delegation_hands_the_task_over_and_the_revision_moves(
    tmp_path: Path,
) -> None:
    plane, _pcm = _world(tmp_path)
    task = _create(plane, title="Handed over")

    outcome = _delegate(plane, task)

    assert outcome["task"]["status"] == "in_progress"
    assert outcome["task"]["assignee"] == "agent"
    assert outcome["task"]["revision"] != task["revision"]


# ── One live attempt, one chat ──────────────────────────────────────────


async def test_a_double_delegation_returns_the_same_attempt_and_creates_no_chat(
    tmp_path: Path,
) -> None:
    """The race the whole store exists for: two callers, one delegation."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Only once")

    first = _delegate(plane, task)
    second = _delegate(plane, _get_task(plane, task["id"]))

    assert first["created"] is True
    assert second["created"] is False
    assert second["attempt"]["attempt_id"] == first["attempt"]["attempt_id"]
    assert second["chat_id"] == first["chat_id"]
    assert len(_creates(pcm)) == 1
    # And nothing was re-sent: a second turn for one delegation is the outcome
    # this module exists to prevent.
    assert len(_starts(pcm)) == 1


async def test_a_stale_revision_starts_nothing(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Planned against an older read")
    plane.workspace_task_update(
        "personal",
        task["id"],
        expected_revision=task["revision"],
        changes={"due": "2026-10-05"},
    )

    with pytest.raises(ControlPlaneError) as excinfo:
        _delegate(plane, task)

    assert excinfo.value.code == "task_revision_conflict"
    assert excinfo.value.retryable is True
    assert pcm.calls == [], "a stale delegation created something"
    assert _attempt_store(plane).live_by_task() == {}


async def test_a_foreign_task_is_not_found_and_starts_nothing(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    mine = _create(plane, title="Private to personal")
    _create(plane, "work", title="Private to work")

    with pytest.raises(ControlPlaneError) as excinfo:
        plane.workspace_task_delegate("work", mine["id"], expected_revision=mine["revision"])

    assert excinfo.value.code == "task_not_found"
    assert pcm.calls == []


async def test_a_task_cannot_be_delegated_again_while_its_attempt_is_live(
    tmp_path: Path,
) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Still running")
    _delegate(plane, task)
    assert _attempt_store(plane).get_live(task["id"]) is not None

    outcome = _delegate(plane, _get_task(plane, task["id"]))

    assert outcome["created"] is False
    assert len(_starts(pcm)) == 1


# ── A dead allocation or chat leaves `interrupted` ───────────────────────


async def test_a_chat_that_cannot_be_created_starts_nothing_and_records_nothing(
    tmp_path: Path,
) -> None:
    """No chat means no attempt to record: an attempt naming a chat that does not
    exist would be a record the board could draw and no gesture could act on."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="No chat for me")
    pcm.raise_on_create = RuntimeError("no such project")

    with pytest.raises(ControlPlaneError) as excinfo:
        _delegate(plane, task)

    assert excinfo.value.code == "chat_create_failed"
    assert excinfo.value.retryable is True
    assert _attempt_store(plane).live_by_task() == {}
    assert _get_task(plane, task["id"])["chat_id"] is None


async def test_a_dead_allocation_leaves_the_attempt_interrupted(tmp_path: Path) -> None:
    """The chat exists and nothing will report the turn's outcome. ``interrupted``
    is the honest word for that, and it is the state a crash in the same window
    leaves — so a retry never guesses which of the two happened."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="The turn never started")
    pcm.raise_on_start = RuntimeError("provider unreachable")

    with pytest.raises(ControlPlaneError) as excinfo:
        _delegate(plane, task)

    assert excinfo.value.code == "task_launch_failed"
    assert excinfo.value.retryable is True
    attempt = _attempt_store(plane).list_for_task(task["id"])[0]
    assert attempt.state == "interrupted"
    assert attempt.ended_at
    assert "provider unreachable" in attempt.detail
    # It names the chat that exists, so the operator can open it.
    assert attempt.chat_id == "chat-1"
    assert _get_task(plane, task["id"])["attempt_id"] == attempt.attempt_id


async def test_an_interrupted_attempt_is_resumable_in_its_own_chat(
    tmp_path: Path,
) -> None:
    """The way forward after a dead turn is the chat that already exists, not a
    second one."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Retry the turn")
    # Stop the first turn so the task has no live attempt: `ready_for_review` is
    # itself live, so a second delegation would correctly return it rather than
    # start anything, and the test would never reach the dead launch it is about.
    first = _delegate(plane, task)
    await _act(plane, first["attempt"]["attempt_id"], "stop")
    pcm.raise_on_start = RuntimeError("provider unreachable")
    with pytest.raises(ControlPlaneError):
        _delegate(plane, _get_task(plane, task["id"]))
    pcm.raise_on_start = None

    attempt = _attempt_store(plane).list_for_task(task["id"])[0]
    outcome = await _act(plane, attempt.attempt_id, "resume")

    assert outcome["resumed"] is True
    assert outcome["attempt"]["attempt_id"] == attempt.attempt_id
    assert outcome["attempt"]["state"] == "running"
    # The chat that exists is the one the dead turn was launched in: two chats
    # exist by now, and the resume continues the second — the one that owns the
    # task — rather than minting a third.
    assert outcome["chat_id"] == attempt.chat_id
    assert outcome["chat_id"] == "chat-2"
    assert len(_creates(pcm)) == 2
    assert len(_starts(pcm)) == 3
    # And the resumed turn is ordinary too: no `unattended` on it either.
    assert pcm.start_stream_kwargs[-1] == {"args": (), "origin": "task_resume", "unattended": False, "hops": 0}


async def test_an_unknown_attempt_is_not_found_and_an_unknown_verb_is_invalid(
    tmp_path: Path,
) -> None:
    plane, _pcm = _world(tmp_path)
    task = _create(plane, title="Nothing to act on")
    outcome = _delegate(plane, task)
    attempt_id = outcome["attempt"]["attempt_id"]

    with pytest.raises(ControlPlaneError) as excinfo:
        await _act(plane, "f" * 32, "stop")
    assert excinfo.value.code == "task_attempt_not_found"

    with pytest.raises(ControlPlaneError) as excinfo:
        await _act(plane, attempt_id, "cancel")
    assert excinfo.value.code == "invalid_action"


# ── A finished turn is a review, not a completion ───────────────────────


async def test_a_finished_turn_settles_ready_for_review_and_never_done(
    tmp_path: Path,
) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Finish the work")
    outcome = _delegate(plane, task)

    _agent_says_done(plane)

    await _end_turns(pcm)

    attempt = _attempt_store(plane).get(outcome["attempt"]["attempt_id"])
    assert attempt.state == "ready_for_review"
    assert attempt.ended_at

    row = _get_task(plane, task["id"])
    assert row["status"] == "in_review"  # a review column, never Done
    assert row["status"] != "done"
    # The result is flagged for review, which the store only allows for an
    # agent-assigned task in progress — both written by the link.
    assert row["status"] == "in_review"
    assert row["assignee"] == "agent"


async def test_a_deleted_task_is_not_recreated_when_its_linked_turn_ends(
    tmp_path: Path,
) -> None:
    """Deleting the task record during its turn leaves it deleted (#1607).

    The watcher settles the attempt and asks to flag the task for review; both
    are writes against a record that may be gone by then. A missing task must
    stay missing — no callback may recreate the file, start another turn or
    synthesize a completion. This is the precondition for exposing task
    deletion to the agent surface.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Delete me while the turn runs")
    outcome = _delegate(plane, task)
    _agent_says_done(plane)
    path = _tasks_dir(plane) / f"{task['id']}.md"
    current = _get_task(plane, task["id"])
    assert path.is_file()

    # The deletion has to hold against the live attempt that still points at
    # this task.
    removed = plane.workspace_task_delete(
        "personal", task["id"], expected_revision=current["revision"], reason="user asked", actor="user"
    )
    assert removed["id"] == task["id"] and removed["deleted"] is True
    assert not path.exists()

    # A follow-up turn in the delegated chat re-attaches through the same
    # callback. A missing task must not make that path recreate one either.
    pcm.answer_in_chat("chat-1", "Follow-up after deletion")
    assert not path.exists()

    # End both turns and await the watcher task itself, rather than yielding a
    # fixed number of times: gather surfaces any callback exception instead of
    # leaving it to be reported as an unobserved task warning.
    for stream in pcm.streams:
        stream.finish.set()
    await asyncio.gather(*plane._watchers)

    assert not path.exists(), "a watcher recreated the deleted task"
    assert plane.workspace_task_list("personal") == []
    with pytest.raises(ControlPlaneError) as excinfo:
        _get_task(plane, task["id"])
    assert excinfo.value.code == "task_not_found"
    # The attempt still settles: deleting the card does not leave a turn
    # recorded as running forever.
    attempt = _attempt_store(plane).get(outcome["attempt"]["attempt_id"])
    assert attempt.state == "ready_for_review"
    # No callback started another chat, and the only turns are the delegation
    # and the follow-up this test started itself.
    assert len(_creates(pcm)) == 1
    assert len(_starts(pcm)) == 2
    # Deletion is task-only: it stopped no turn, archived no chat and removed
    # no chat record. The fake records Stop, so an accidental cascade is visible.
    assert pcm.stop_awaited == 0
    assert [
        call for call in pcm.calls
        if call[0] in {"stop_chat", "archive_chat", "delete_chat"}
    ] == []


async def test_a_finished_turn_without_a_report_ignores_a_leftover_permission_card(
    tmp_path: Path,
) -> None:
    """A leftover permission card does not decide a turn the agent never reported.

    The turn ends with a result and no ``done`` report, so it waits on the user for
    the report's sake — the card is a leftover kept until the response endpoint
    confirms the answer, and it is *not* what makes the attempt ``needs_you``. The
    detail says so, proving the card was ignored.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Needs an approval")
    _delegate(plane, task)
    # The chat still has a permission card, exactly as `_drive` leaves one behind
    # after its turn has ended.
    pcm.get_chat("chat-1").pending_permission = "Write /notes.md"

    await _end_turns(pcm)

    row = _get_task(plane, task["id"])
    assert row["attempt_state"] == "needs_you"
    assert row["status"] != "done"
    # And no Review badge: there is no report, so there is nothing to review.
    assert row["status"] != "in_review"
    attempt = _attempt_store(plane).list_for_task(task["id"])[0]
    assert attempt.detail == "the turn ended without a report from the agent"


async def test_a_finished_turn_with_a_leftover_permission_card_goes_to_review(
    tmp_path: Path,
) -> None:
    """A permission card left behind must not hold a reported, finished turn.

    Once a turn has ended with a result and a ``done`` report, the card can only be
    a leftover: a permission wait keeps the stream open, and the card is kept until
    the response endpoint confirms the answer. It must not keep the task out of In
    review (#1097).
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Finished with a stale card")
    _delegate(plane, task)
    pcm.get_chat("chat-1").pending_permission = "Write /notes.md"
    _agent_says_done(plane)

    await _end_turns(pcm)

    row = _get_task(plane, task["id"])
    assert row["attempt_state"] == "ready_for_review"
    assert row["status"] == "in_review"


async def test_a_finished_turn_with_a_saved_native_question_card_settles_needs_you(
    tmp_path: Path,
) -> None:
    """A native question card blocks every new turn in the chat until it is answered.

    ``start_stream`` refuses one, so even a reported, finished turn waits on the user
    instead of going to review.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Finished with a stale native card")
    _delegate(plane, task)
    pcm.get_chat("chat-1").pending_question = '{"questions": [], "request_id": "que_1"}'
    _agent_says_done(plane)

    await _end_turns(pcm)

    row = _get_task(plane, task["id"])
    assert row["attempt_state"] == "needs_you"
    assert row["status"] != "in_review"


async def test_answering_a_native_card_resettles_a_done_attempt_to_review(
    tmp_path: Path,
) -> None:
    """Answering the held card, without sending anything, is what moves the attempt.

    A native card holds a done-reported attempt at ``needs_you`` because the card
    blocks every new turn in the chat (#1110). Answering it clears the card and
    starts no turn, so unless the answer path re-settles the attempt it stays
    waiting on the user forever. This is that path: while the card is still up the
    re-settle refuses, and once it is cleared the attempt goes to Review.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Finished behind a native card")
    _delegate(plane, task)
    pcm.get_chat("chat-1").pending_question = '{"questions": [], "request_id": "que_1"}'
    _agent_says_done(plane)
    await _end_turns(pcm)
    assert _get_task(plane, task["id"])["attempt_state"] == "needs_you"

    # The card is still up: the chat is not free, so nothing moves.
    assert plane.resettle_after_question_answer("chat-1") is False
    assert _get_task(plane, task["id"])["attempt_state"] == "needs_you"

    # The user answers it; the card is cleared and no composer turn starts.
    pcm.get_chat("chat-1").pending_question = ""
    assert plane.resettle_after_question_answer("chat-1") is True

    row = _get_task(plane, task["id"])
    assert row["attempt_state"] == "ready_for_review"
    assert row["status"] == "in_review"


async def test_answering_a_native_card_leaves_a_non_done_attempt_alone(
    tmp_path: Path,
) -> None:
    """Only a ``done`` report is a result to review (#1064).

    An attempt the agent reported ``blocked`` or ``needs_input`` is genuinely
    waiting on the user, so answering the card must not put an unfinished result in
    front of them as a finished one.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Waiting, not done")
    _delegate(plane, task)
    pcm.get_chat("chat-1").pending_question = '{"questions": [], "request_id": "que_1"}'
    plane.workspace_task_report(
        "personal", task["id"], outcome="needs_input", summary="Which branch?", chat_id="chat-1"
    )
    await _end_turns(pcm)
    assert _get_task(plane, task["id"])["attempt_state"] == "needs_you"

    pcm.get_chat("chat-1").pending_question = ""
    assert plane.resettle_after_question_answer("chat-1") is False
    assert _get_task(plane, task["id"])["attempt_state"] == "needs_you"


def test_resettle_is_a_noop_for_a_chat_with_no_delegated_attempt(tmp_path: Path) -> None:
    """A chat nothing was delegated to has no attempt to move, card or not."""
    plane, pcm = _world(tmp_path)
    pcm.create_chat("project-home", title="Just a chat")

    assert plane.resettle_after_question_answer("chat-1") is False
    assert plane.resettle_after_question_answer("chat-does-not-exist") is False


async def test_a_finished_turn_with_a_leftover_legacy_question_card_goes_to_review(
    tmp_path: Path,
) -> None:
    """A legacy question card pauses by ending the stream without a result.

    The next turn clears it, so one saved alongside a result is a leftover (#1097).
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Finished with a stale legacy card")
    _delegate(plane, task)
    pcm.get_chat("chat-1").pending_question = '{"questions": []}'
    _agent_says_done(plane)

    await _end_turns(pcm)

    row = _get_task(plane, task["id"])
    assert row["attempt_state"] == "ready_for_review"
    assert row["status"] == "in_review"


async def test_recovered_result_with_pending_permission_stays_needs_you(
    tmp_path: Path,
) -> None:
    """A result recovered over an unanswered permission is not work to review.

    The opencode provider's degraded recovery re-emits a permission it could not
    confirm answered and publishes a result over it, saying so on the result
    itself (#1111). Nothing is saved on the chat yet — the stream is the only
    evidence — so the agent's own ``done`` report must not put the attempt in In
    review while a user still has an approval card to answer.
    """
    plane, pcm = _world(tmp_path / "marked")
    task = _create(plane, title="Recovered over a live approval")
    pcm.next_events = [
        {
            "type": "result",
            "text": "done",
            "is_error": False,
            "recovered_with_pending": True,
        }
    ]
    _delegate(plane, task)
    _agent_says_done(plane)

    await _end_turns(pcm)

    row = _get_task(plane, task["id"])
    assert row["attempt_state"] == "needs_you"
    assert row["status"] != "in_review"
    attempt = _attempt_store(plane).list_for_task(task["id"])[0]
    assert attempt.detail == (
        "a permission request was still pending when the turn recovered"
    )
    assert row["attempt_unreported"] is False
    # The report is kept on the attempt: answering the card re-settles it (#1110).
    assert attempt.outcome == "done"

    # The marker is the whole difference: the same turn without one is a review,
    # which is what every ordinary result still settles to.
    plane, pcm = _world(tmp_path / "unmarked")
    task = _create(plane, title="Recovered with nothing pending")
    pcm.next_events = [{"type": "result", "text": "done", "is_error": False}]
    _delegate(plane, task)
    _agent_says_done(plane)

    await _end_turns(pcm)

    row = _get_task(plane, task["id"])
    assert row["attempt_state"] == "ready_for_review"
    assert row["status"] == "in_review"


async def test_a_stream_with_no_result_is_interrupted_not_a_review(
    tmp_path: Path,
) -> None:
    """A turn whose stream ends without a result has no answer to show.

    ``ready_for_review`` on an empty result would put nothing in front of the user
    dressed as a finished piece of work, and the only way to tell it from a real one
    afterwards is to open the chat — which is the one thing the badge exists to save
    them from. ``interrupted`` is the honest word, and it is resumable.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="The stream just ended")
    pcm.next_events = [{"type": "text", "text": "half an answer"}]
    _delegate(plane, task)

    await _end_turns(pcm)

    row = _get_task(plane, task["id"])
    assert row["attempt_state"] == "interrupted"
    assert row["status"] != "in_review"
    attempt = _attempt_store(plane).list_for_task(task["id"])[0]
    assert attempt.state == "interrupted"
    assert attempt.detail == "the turn ended without a result"
    # Which is also what makes it resumable: the user can continue that chat.
    assert _attempt_store(plane).get_live(task["id"]) is None


async def test_a_turn_paused_on_a_question_without_a_result_settles_needs_you(
    tmp_path: Path,
) -> None:
    """A turn paused on a question card ends its stream without a result.

    The drive loop stops the provider and waits for the answer, and no `result`
    event is published for the paused turn. Reading the chat distinguishes a
    paused turn from a lost one: it is waiting on the user, so the attempt is
    ``needs_you`` — a live state the next turn re-attaches to.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="One question first")
    pcm.next_events = [{"type": "text", "text": "One question first."}]
    _delegate(plane, task)
    pcm.get_chat("chat-1").pending_question = '{"questions": []}'

    await _end_turns(pcm)

    row = _get_task(plane, task["id"])
    assert row["attempt_state"] == "needs_you"
    assert row["status"] != "in_review"
    attempt = _attempt_store(plane).list_for_task(task["id"])[0]
    assert attempt.state == "needs_you"
    assert _attempt_store(plane).get_live(task["id"]) is not None


async def test_a_chat_paused_on_a_question_can_still_report_and_finish(
    tmp_path: Path,
) -> None:
    """Answering the card re-attaches the attempt, so the agent can report.

    Because the paused attempt settles ``needs_you`` rather than ``interrupted``
    it stays live; the answer's turn re-attaches it and a later report finds it
    the holder instead of raising ``task_report_not_holder``.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Ask, then finish")
    pcm.next_events = [{"type": "text", "text": "One question first."}]
    _delegate(plane, task)
    pcm.get_chat("chat-1").pending_question = '{"questions": []}'

    await _end_turns(pcm)

    assert _get_task(plane, task["id"])["attempt_state"] == "needs_you"
    # Answer the card and restore a turn that reports the finished work.
    pcm.get_chat("chat-1").pending_question = ""
    pcm.next_events = [{"type": "result", "text": "Done."}]
    pcm.answer_in_chat("chat-1", "Option A.")

    plane.workspace_task_report(
        "personal", task["id"], outcome="done", summary="Did the work.", chat_id="chat-1"
    )

    await _end_turns(pcm)

    row = _get_task(plane, task["id"])
    assert row["attempt_state"] == "ready_for_review"
    assert row["status"] == "in_review"


async def test_a_stream_with_no_result_and_a_leftover_permission_card_is_interrupted(
    tmp_path: Path,
) -> None:
    """A permission pause keeps the stream open, so a saved card here is a leftover."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Lost with a stale card")
    pcm.next_events = [{"type": "text", "text": "half an answer"}]
    _delegate(plane, task)
    pcm.get_chat("chat-1").pending_permission = '{"tool": "Bash"}'

    await _end_turns(pcm)

    attempt = _attempt_store(plane).list_for_task(task["id"])[0]
    assert attempt.state == "interrupted"
    assert attempt.detail == "the turn ended without a result"
    assert _attempt_store(plane).get_live(task["id"]) is None


async def test_a_stream_with_no_result_and_a_leftover_native_question_card_is_interrupted(
    tmp_path: Path,
) -> None:
    """A native question form keeps the turn open, so a saved card here is a leftover."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Lost with a native card")
    pcm.next_events = [{"type": "text", "text": "half an answer"}]
    _delegate(plane, task)
    pcm.get_chat("chat-1").pending_question = '{"questions": [], "request_id": "que_1"}'

    await _end_turns(pcm)

    attempt = _attempt_store(plane).list_for_task(task["id"])[0]
    assert attempt.state == "interrupted"
    assert attempt.detail == "the turn ended without a result"
    assert _attempt_store(plane).get_live(task["id"]) is None


async def test_a_follow_up_paused_on_a_question_is_not_settled_by_the_stopped_turn_before_it(
    tmp_path: Path,
) -> None:
    """A stream carries several turns; only the last one decides the attempt.

    Turn 1 is stopped, which publishes a ``stopped`` result. The queued follow-up
    then runs as a new turn on the same stream and pauses on a question card, so
    it publishes no result. The stopped result belongs to a turn that is no longer
    the one that ended the stream: reading it would settle the attempt ``stopped``
    and leave the card's answer unable to re-attach it.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Stop, then ask")
    pcm.next_events = [
        {"type": "result", "text": "", "stopped": True},
        {"type": "user_echo", "text": "and then this"},
        {"type": "text", "text": "One question first."},
    ]
    _delegate(plane, task)
    pcm.get_chat("chat-1").pending_question = '{"questions": []}'

    await _end_turns(pcm)

    attempt = _attempt_store(plane).list_for_task(task["id"])[0]
    assert attempt.state == "needs_you"
    assert _attempt_store(plane).get_live(task["id"]) is not None


async def test_a_lost_follow_up_is_interrupted_even_after_an_earlier_result(
    tmp_path: Path,
) -> None:
    """An earlier turn's result cannot stand in for the final turn's missing one.

    Turn 1 finishes with a result. The queued follow-up runs as a new turn on the
    same stream and ends with neither a result nor a card, so no answer was seen
    for it. Settling from turn 1's result would dress an empty final turn as
    finished work; the honest reading is ``interrupted``.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="A lost follow-up")
    pcm.next_events = [
        {"type": "result", "text": "done", "is_error": False},
        {"type": "user_echo", "text": "and then this"},
        {"type": "text", "text": "half an answer"},
    ]
    _delegate(plane, task)

    await _end_turns(pcm)

    attempt = _attempt_store(plane).list_for_task(task["id"])[0]
    assert attempt.state == "interrupted"
    assert attempt.detail == "the turn ended without a result"
    assert _attempt_store(plane).get_live(task["id"]) is None


async def test_a_follow_up_that_finishes_is_settled_from_its_own_result(
    tmp_path: Path,
) -> None:
    """The final turn's result settles the attempt, not the stopped turn before it.

    Turn 1 is stopped; the queued follow-up then reports the work done and ends
    with its own result. The attempt is ``ready_for_review``, not ``stopped``: the
    result that ended the stream is the one that counts.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Stop, then finish")
    pcm.next_events = [
        {"type": "result", "text": "", "stopped": True},
        {"type": "user_echo", "text": "and then this"},
        {"type": "result", "text": "done", "is_error": False},
    ]
    _delegate(plane, task)
    plane.workspace_task_report(
        "personal", task["id"], outcome="done", summary="Did the work.", chat_id="chat-1"
    )

    await _end_turns(pcm)

    assert _get_task(plane, task["id"])["attempt_state"] == "ready_for_review"


async def test_a_clean_settle_rebinds_the_attempt_and_a_user_edit_does_not(
    tmp_path: Path,
) -> None:
    """The review write moves the attempt's binding; a user edit does not."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Reviewed cleanly", body="The original scope.")
    outcome = _delegate(plane, task)
    aid = outcome["attempt"]["attempt_id"]

    _agent_says_done(plane)

    await _end_turns(pcm)

    settled = _get_task(plane, task["id"])
    assert settled["status"] == "in_review", "the badge is what moves the revision"
    assert _attempt_store(plane).get(aid).task_revision == settled["revision"]
    # A real edit leaves the binding where it was.
    edited = plane.workspace_task_update(
        "personal",
        task["id"],
        expected_revision=settled["revision"],
        changes={},
        body="A different scope.",
        actor="user",
    )
    assert _attempt_store(plane).get(aid).task_revision != edited["revision"]


async def test_a_reply_after_done_keeps_the_result_for_review(tmp_path: Path) -> None:
    """A user reply after "done" is usually talk about the result ("dd is
    DoorDash"). The turn it starts moves the card back to In progress, and a
    turn that ends without a new report keeps the last one: the card returns to
    In review instead of reading Unfinished."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Reply to Ivo")
    outcome = _delegate(plane, task)
    _agent_says_done(plane)
    await _end_turns(pcm)
    assert _get_task(plane, task["id"])["status"] == "in_review"

    # The user's reply in the chat: the real manager announces the turn.
    pcm.start_stream(outcome["attempt"]["chat_id"], "no need to confirm, dd is doordash")
    assert _get_task(plane, task["id"])["status"] == "in_progress"
    await _end_turns(pcm)

    settled = _attempt_store(plane).get(outcome["attempt"]["attempt_id"])
    assert settled.state == "ready_for_review"
    assert settled.outcome == "done"
    assert _get_task(plane, task["id"])["status"] == "in_review"


async def test_answering_a_needs_you_turn_in_the_chat_moves_the_attempt(
    tmp_path: Path,
) -> None:
    """The re-attach, on the path the board did not start.

    The turn ends waiting on a question card, so the attempt settles `needs_you`.
    The user answers in that chat — a different turn in the same conversation, which
    the watcher that settled the first one knows nothing about. The attempt must
    follow it, or the badge describes a moment the conversation has moved past.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Needs an answer")
    pcm.next_events = [{"type": "text", "text": "One question first."}]
    outcome = _delegate(plane, task)
    pcm.get_chat("chat-1").pending_question = '{"questions": []}'
    _agent_says_done(plane)
    await _end_turns(pcm)
    assert _get_task(plane, task["id"])["attempt_state"] == "needs_you"

    # The manager announces every turn a person starts; this is the one the user
    # started by answering in the composer, which is also what answers the card.
    pcm.get_chat("chat-1").pending_question = ""
    pcm.next_events = [{"type": "result", "text": "done", "is_error": False}]
    pcm.answer_in_chat("chat-1", "Use the default.")
    _agent_says_done(plane)
    await _end_turns(pcm)

    row = _get_task(plane, task["id"])
    assert row["attempt_state"] == "ready_for_review", (
        "the answer's own turn settles the attempt; nothing was watching it before"
    )
    assert row["status"] == "in_review"
    assert _attempt_store(plane).get(outcome["attempt"]["attempt_id"]).state == "ready_for_review"


async def test_a_live_continuation_records_its_error(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Continue the same attempt")
    pcm.next_events = [{"type": "text", "text": "One question first."}]
    outcome = _delegate(plane, task)
    pcm.get_chat("chat-1").pending_question = '{"questions": []}'
    _agent_says_done(plane)
    await _end_turns(pcm)
    before = _get_task(plane, task["id"])
    assert before["attempt_state"] == "needs_you"
    pcm.get_chat("chat-1").pending_question = ""
    pcm.next_events = [{"type": "result", "text": "provider failed", "is_error": True}]
    pcm.answer_in_chat("chat-1", "Use the default.")
    running = _attempt_store(plane).get(outcome["attempt"]["attempt_id"])
    assert running.state == "running"
    assert running.ended_at == ""
    assert running.detail == ""
    assert _get_task(plane, task["id"])["status"] != "in_review"
    _agent_says_done(plane)
    await _end_turns(pcm)
    assert _get_task(plane, task["id"])["attempt_state"] == "failed"
    assert _attempt_store(plane).get(running.attempt_id).detail == "provider failed"
    assert len(_attempt_store(plane).list_for_task(task["id"])) == 1


@pytest.mark.parametrize("old_result", [True, False])
async def test_finished_stream_cannot_settle_the_next_stream(
    tmp_path: Path, old_result: bool,
) -> None:
    from ciao.web.chat_broker import ChatStream

    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Back to back turns")
    outcome = _delegate(plane, task)
    await _end_turns(pcm)
    first, second = ChatStream(), ChatStream()
    plane._on_chat_turn_started("chat-1", first)
    await asyncio.sleep(0)
    assert first.subscriber_count == 1
    if old_result:
        first.publish({"type": "result", "text": "old answer"})
    first.finish()
    # No loop drain: the broker has finished A, but its watcher still exists.
    plane._on_chat_turn_started("chat-1", second)
    plane._watch_turn("personal", outcome["attempt"]["attempt_id"], task["id"], "chat-1", second)
    for _ in range(5):
        await asyncio.sleep(0)
    assert second.subscriber_count == 1
    assert _get_task(plane, task["id"])["attempt_state"] == "running"
    assert _get_task(plane, task["id"])["status"] != "in_review"
    second.publish({"type": "result", "is_error": True, "text": "new failure"})
    second.finish()
    await asyncio.gather(*plane._watchers)
    assert _get_task(plane, task["id"])["attempt_state"] == "failed"
    assert _get_task(plane, task["id"])["status"] != "in_review"


async def test_a_turn_in_an_ordinary_chat_re_attaches_nothing(tmp_path: Path) -> None:
    """Every turn announces itself, so the announcement has to be free for the chats
    that have no delegation behind them — and a task nothing is delegated to must not
    grow an attempt out of a conversation."""
    plane, pcm = _world(tmp_path)
    _delegate(plane, _create(plane, title="Delegated"))
    other = _create(plane, title="An ordinary task")

    pcm.answer_in_chat("chat-1", "And one more thing.")
    await _end_turns(pcm)

    assert _attempt_store(plane).list_for_task(other["id"]) == ()


async def test_a_settled_attempt_is_not_re_attached_by_its_own_chat(
    tmp_path: Path,
) -> None:
    """Continuing a turn that did not finish is `resume`, and replacing it is `retry`.

    A keystroke in the chat is neither, so a settled attempt is left exactly as it
    settled even though its own chat is still perfectly usable.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Dead turn")
    outcome = _delegate(plane, task)
    await _act(plane, outcome["attempt"]["attempt_id"], "stop")

    pcm.answer_in_chat("chat-1", "Never mind, carry on.")
    await _end_turns(pcm)

    assert _get_task(plane, task["id"])["attempt_state"] == "stopped"


async def test_a_detached_watcher_may_not_flag_a_task_it_no_longer_holds(
    tmp_path: Path,
) -> None:
    """Detach releases the task, and the provider turn ends afterwards anyway.

    The watcher is still holding that stream when it does, so it settles as if
    nothing happened: the task would end up carrying a Review badge for an attempt
    that no longer holds it, over work the user has already taken back.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Taken back")
    outcome = _delegate(plane, task)

    await _act(plane, outcome["attempt"]["attempt_id"], "detach")
    await _end_turns(pcm)

    row = _get_task(plane, task["id"])
    assert row["status"] != "in_review"
    assert row["chat_id"] is None
    assert row["attempt_id"] is None
    # The attempt keeps what the user's gesture said about it, not what a late
    # stream event said afterwards.
    assert row["attempt_state"] == "stopped"
    assert _attempt_store(plane).get(outcome["attempt"]["attempt_id"]).state == "stopped"


async def test_a_superseded_watcher_may_not_flag_the_attempt_that_replaced_it(
    tmp_path: Path,
) -> None:
    """The same race through Retry, which is the likelier one.

    Stop the first turn, retry into a new one, and only then let the old stream
    end: the old watcher settles an attempt that is already settled (so it records
    nothing), and it must not reach round to flag the task the *new* attempt now
    owns — that would put a finished result on a task with a turn still running.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Tried once, then again")
    first = _delegate(plane, task)
    await _act(plane, first["attempt"]["attempt_id"], "stop")
    retried = await _act(plane, first["attempt"]["attempt_id"], "retry")

    # Only the first turn's stream ends; the retry's is still in flight.
    await _end_turns(pcm, index=0)

    row = _get_task(plane, task["id"])
    assert row["attempt_state"] == "running"
    assert row["status"] != "in_review"
    assert row["attempt_id"] == retried["attempt"]["attempt_id"]
    assert _attempt_store(plane).get(first["attempt"]["attempt_id"]).state == "stopped"


async def test_a_turn_that_ended_in_an_error_settles_failed(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="The provider gave up")
    pcm.next_events = [{"type": "result", "text": "the provider gave up", "is_error": True}]

    _delegate(plane, task)
    await _end_turns(pcm)

    assert _get_task(plane, task["id"])["attempt_state"] == "failed"


async def test_a_stopped_turn_settles_stopped(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="The user pressed stop")
    pcm.next_events = [{"type": "result", "text": "", "is_error": False, "stopped": True}]

    _delegate(plane, task)
    await _end_turns(pcm)

    row = _get_task(plane, task["id"])
    assert row["attempt_state"] == "stopped"
    assert row["status"] != "done"


async def test_a_delegated_task_is_uncompletable_and_unreassignable_by_the_agent(
    tmp_path: Path,
) -> None:
    """The store's rules still hold, and delegation adds no way round them. A live
    linkage refuses both outright, before the agent/user distinction comes into it."""
    plane, _pcm = _world(tmp_path)
    principal = _principal()
    created = plane.task_create(
        principal, title="Review the diff", body="Read the diff and report any defects."
    )["data"]
    outcome = plane.task_delegate(
        principal, created["id"], expected_revision=created["revision"]
    )
    assert outcome["data"]["created"] is True
    task = _get_task(plane, created["id"])

    # The agent's completions are refused as agent completions, which is the store's
    # standing rule and the first thing it checks.
    for route in (
        lambda: plane.task_action(
            principal, "complete", created["id"], expected_revision=task["revision"]
        ),
        lambda: plane.task_action(
            principal,
            "move",
            created["id"],
            expected_revision=task["revision"],
            status="done",
        ),
        lambda: plane.task_update(
            principal,
            created["id"],
            expected_revision=task["revision"],
            changes={"status": "done"},
        ),
    ):
        with pytest.raises(ControlPlaneError) as excinfo:
            route()
        assert excinfo.value.code == "task_completion_requires_user"

    # The live linkage refuses the rest, whoever is asking — including the user's
    # own session, because a task with a turn in flight is not one the user closes
    # behind its back.
    for route in (
        lambda: plane.workspace_task_action(
            "personal",
            "complete",
            created["id"],
            expected_revision=task["revision"],
            actor="user",
        ),
        lambda: plane.workspace_task_update(
            "personal",
            created["id"],
            expected_revision=task["revision"],
            changes={"assignee": "user"},
            actor="user",
        ),
        lambda: plane.task_update(
            principal,
            created["id"],
            expected_revision=task["revision"],
            changes={"assignee": "user"},
        ),
    ):
        with pytest.raises(ControlPlaneError) as excinfo:
            route()
        assert excinfo.value.code == "task_invalid"

    after = _get_task(plane, created["id"])
    assert after["status"] == "in_progress"
    assert after["assignee"] == "agent"


async def test_a_detached_task_can_be_completed_by_the_user(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Reviewed and released")
    outcome = _delegate(plane, task)
    attempt_id = outcome["attempt"]["attempt_id"]

    detached = await _act(plane, attempt_id, "detach")

    assert detached["task"]["chat_id"] is None
    assert detached["task"]["attempt_id"] is None
    assert detached["attempt"]["state"] == "stopped"
    assert "chat-1" in pcm.chats, "the chat itself is left alone"

    done = plane.workspace_task_action(
        "personal",
        "complete",
        task["id"],
        expected_revision=detached["task"]["revision"],
        actor="user",
    )
    assert done["status"] == "done"
    # And the agent still cannot do it, after the detach.
    with pytest.raises(ControlPlaneError) as excinfo:
        plane.task_action(
            _principal(), "complete", task["id"], expected_revision=done["revision"]
        )
    assert excinfo.value.code == "task_completion_requires_user"


async def test_detaching_a_running_turn_stops_it_before_releasing_the_task(
    tmp_path: Path,
) -> None:
    """Releasing a task while an agent is still writing to it is the race the
    linkage exists to prevent, so a detach stops the turn first."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Stop before release")
    outcome = _delegate(plane, task)
    # The fake turn is still gated shut, so the attempt is live.
    assert _attempt_store(plane).get_live(task["id"]).state == "running"

    await _act(plane, outcome["attempt"]["attempt_id"], "detach")
    await _end_turns(pcm)

    assert pcm.stop_awaited == 1, "a detach of a running turn did not stop it"
    row = _get_task(plane, task["id"])
    assert row["chat_id"] is None
    assert _attempt_store(plane).get(outcome["attempt"]["attempt_id"]).state == "stopped"


async def test_a_detach_parks_the_chat_queue(tmp_path: Path) -> None:
    """A board Detach ends the delegated work, so it parks the queue too.

    ``_attempt_detach`` stops a running attempt and settles it ``stopped``; a
    follow-up that ran afterwards would have the same orphaned-result problem
    as a board Stop (#1103). So the detach's Stop must be a real Stop.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Detach parks")
    outcome = _delegate(plane, task)

    await _act(plane, outcome["attempt"]["attempt_id"], "detach")
    await _end_turns(pcm)

    assert [call for call in pcm.calls if call[0] == "stop_chat"] == [
        ("stop_chat", ("chat-1",), {})
    ]


async def test_a_stop_awaits_the_chat_managers_stop(tmp_path: Path) -> None:
    """``ProjectChatManager.stop_chat`` is ``async``, and that is the whole of it.

    It waits for the provider to acknowledge the interrupt before force-closing.
    Called without awaiting, the coroutine is built and never run: the turn keeps
    going while the attempt is recorded ``stopped`` over it, which is precisely the
    state a user pressing Stop is trying to leave. The fake counts *awaits*, so a
    stop that is called without one fails here.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Stop it properly")
    outcome = _delegate(plane, task)
    assert pcm.stop_awaited == 0

    await _act(plane, outcome["attempt"]["attempt_id"], "stop")

    assert pcm.stop_awaited == 1
    assert [call for call in pcm.calls if call[0] == "stop_chat"] == [
        ("stop_chat", ("chat-1",), {})
    ]


async def test_a_stop_that_cannot_reach_the_manager_still_settles_the_attempt(
    tmp_path: Path,
) -> None:
    """A refused Stop is not a failed gesture.

    Losing the chat manager would be the wrong trade for the record: the user asked
    for the turn to end and the attempt has to stop claiming the turn is running,
    so the settlement goes ahead and the failure is logged.
    """

    async def _refusing_stop(chat_id: str) -> bool:
        raise RuntimeError("the provider is gone")

    plane, pcm = _world(tmp_path)
    task = _create(plane, title="The manager refuses")
    outcome = _delegate(plane, task)
    pcm.stop_chat = _refusing_stop  # type: ignore[method-assign]

    stopped = await _act(plane, outcome["attempt"]["attempt_id"], "stop")

    assert stopped["attempt"]["state"] == "stopped"
    # The linkage is untouched, so the card still points at the attempt that ran it.
    assert stopped["task"]["live_attempt_id"] == ""
    assert stopped["task"]["attempt_id"] == outcome["attempt"]["attempt_id"]
    assert stopped["task"]["attempt_state"] == "stopped"


async def test_the_stop_reply_carries_the_task_so_the_card_updates(tmp_path: Path) -> None:
    """A Stop leaves the linkage in place but still moves the record.

    The board draws the badge, Stop and Detach off that record, and the store adopts
    the row from the reply's ``task`` — so a reply without it left a card reading
    "Running" over a turn the user had just ended until they reloaded by hand.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Stop refreshes the card")
    outcome = _delegate(plane, task)

    stopped = await _act(plane, outcome["attempt"]["attempt_id"], "stop")

    assert stopped["task"]["id"] == task["id"]
    assert stopped["task"]["attempt_state"] == "stopped"
    # No live attempt: Stop released the turn, and the badge has to say so.
    assert stopped["task"]["live_attempt_id"] == ""
    assert stopped["task"]["chat_id"] == "chat-1"


async def test_stopping_keeps_the_linkage_so_completion_stays_refused(
    tmp_path: Path,
) -> None:
    """A Stop ends the turn; it does not release the task. Only detach does, so
    "stopped" never quietly becomes "the user may close this"."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Stopped, still linked")
    outcome = _delegate(plane, task)
    attempt_id = outcome["attempt"]["attempt_id"]

    stopped = await _act(plane, attempt_id, "stop")

    assert stopped["attempt"]["state"] == "stopped"
    assert pcm.stop_awaited == 1
    row = _get_task(plane, task["id"])
    assert row["chat_id"] == "chat-1"
    with pytest.raises(ControlPlaneError):
        plane.workspace_task_action(
            "personal",
            "complete",
            task["id"],
            expected_revision=row["revision"],
            actor="user",
        )


async def test_the_user_approves_done_on_a_review_ready_card_in_one_gesture(
    tmp_path: Path,
) -> None:
    """The review is the case the issue describes, and it has to be one click.

    ``ready_for_review`` is a *live* attempt, so the store refuses a completion over
    a live linkage — right in general, and wrong for a result that is already there
    waiting for a decision. Routing that through Detach first reads as "discard the
    attempt": it settles the reviewed attempt as ``stopped`` and loses how the turn
    ended. So approving Done releases the linkage and completes in one gesture, and
    the attempt stays as the ``ready_for_review`` record of what the agent did.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Ready for the user")
    outcome = _delegate(plane, task)
    attempt_id = outcome["attempt"]["attempt_id"]
    _agent_says_done(plane)
    await _end_turns(pcm)
    settled = _get_task(plane, task["id"])
    assert settled["status"] == "in_review"
    assert settled["attempt_state"] == "ready_for_review"

    done = plane.workspace_task_action(
        "personal",
        "complete",
        task["id"],
        expected_revision=settled["revision"],
        actor="user",
    )

    assert done["status"] == "done"
    assert done["chat_id"] is None, "the linkage was released"
    assert done["attempt_id"] is None
    # The attempt keeps the outcome the user actually reviewed.
    assert _attempt_store(plane).get(attempt_id).state == "ready_for_review"
    # And the agent still cannot complete anything, on this one or any other.
    with pytest.raises(ControlPlaneError) as excinfo:
        plane.task_action(_principal(), "complete", task["id"], expected_revision=done["revision"])
    assert excinfo.value.code == "task_completion_requires_user"


async def test_done_on_a_review_ready_card_at_a_stale_revision_writes_nothing(
    tmp_path: Path,
) -> None:
    """The two writes are held together by one revision check.

    A board drawn before the review badge was written holds the older revision, so
    approving Done from it is refused before either write — rather than releasing
    the linkage and then failing to close the card it just unlinked.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Reviewed, then edited")
    outcome = _delegate(plane, task)
    # A board drawn before the turn ended: it holds the pre-badge revision.
    before = _get_task(plane, task["id"])
    await _end_turns(pcm)
    assert _get_task(plane, task["id"])["revision"] != before["revision"], (
        "the review badge did not move the revision, so nothing is being tested"
    )

    with pytest.raises(ControlPlaneError) as excinfo:
        plane.workspace_task_action(
            "personal",
            "complete",
            task["id"],
            expected_revision=before["revision"],
            actor="user",
        )

    assert excinfo.value.code == "task_revision_conflict"
    row = _get_task(plane, task["id"])
    assert row["status"] == "in_progress", "nothing was released"
    assert row["attempt_id"] == outcome["attempt"]["attempt_id"]


async def test_a_live_attempt_still_needs_stop_or_detach_before_done(
    tmp_path: Path,
) -> None:
    """The review gesture is narrow on purpose.

    A turn still writing, or paused on a question, has no result to review — so
    closing it is not approving anything, and the old refusal stands for both.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Still running")
    outcome = _delegate(plane, task)

    with pytest.raises(ControlPlaneError) as excinfo:
        plane.workspace_task_action(
            "personal",
            "complete",
            task["id"],
            expected_revision=_get_task(plane, task["id"])["revision"],
            actor="user",
        )

    assert excinfo.value.code == "task_invalid"
    assert _get_task(plane, task["id"])["status"] == "in_progress"
    assert _attempt_store(plane).get(outcome["attempt"]["attempt_id"]).state == "running"


async def test_detaching_a_reviewed_attempt_leaves_the_review_alone(
    tmp_path: Path,
) -> None:
    """Detach says the task no longer belongs to this attempt, not that the attempt
    did not get there. Rewriting a reviewed result to ``stopped`` threw away the one
    record of how the turn ended, because the user released the card."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Reviewed then released")
    outcome = _delegate(plane, task)
    attempt_id = outcome["attempt"]["attempt_id"]
    _agent_says_done(plane)
    await _end_turns(pcm)

    detached = await _act(plane, attempt_id, "detach")

    assert detached["attempt"]["state"] == "ready_for_review"
    assert detached["attempt"]["detail"] == "", "no stop was invented for it"
    assert detached["task"]["chat_id"] is None
    # In review goes with the attempt it was about: a card in review with no
    # attempt behind it asks the user to review a result they have just released.
    assert detached["task"]["status"] != "in_review"
    assert detached["task"]["live_attempt_id"] == ""
    # And it did not stop a turn that had already ended.
    assert pcm.stop_awaited == 0


async def test_stopping_a_settled_attempt_is_refused_rather_than_a_no_op(
    tmp_path: Path,
) -> None:
    plane, _pcm = _world(tmp_path)
    task = _create(plane, title="Already settled")
    outcome = _delegate(plane, task)
    attempt_id = outcome["attempt"]["attempt_id"]
    # `ready_for_review` is itself a live state — the task is still linked and still
    # waiting for the user — so stopping once is a real gesture and settles it.
    first_stop = await _act(plane, attempt_id, "stop")
    assert first_stop["attempt"]["state"] == "stopped"

    with pytest.raises(ControlPlaneError) as excinfo:
        await _act(plane, attempt_id, "stop")

    assert excinfo.value.code == "invalid_action"
    assert "stopped" in str(excinfo.value), "the refusal must name the state it found"


async def test_a_reviewed_attempt_released_by_detach_can_be_delegated_again(
    tmp_path: Path,
) -> None:
    """The defect: releasing a ``ready_for_review`` card left the attempt live.

    ``ready_for_review`` is a live state, so an attempt that keeps it after the task
    is unlinked still answers ``get_live``: delegating again came back
    ``created: false`` with the old attempt id and started no turn, and the card —
    which now has no chat to open — offered Stop and Detach and no Delegate. The
    only way out was a Stop over a result the user had already reviewed.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Reviewed, then released")
    first = _delegate(plane, task)
    first_attempt = first["attempt"]["attempt_id"]
    _agent_says_done(plane)
    await _end_turns(pcm)

    await _act(plane, first_attempt, "detach")
    second = _delegate(plane, _get_task(plane, task["id"]))

    assert second["created"] is True
    assert second["attempt"]["attempt_id"] != first_attempt
    # A new attempt means a new chat: the released one is left as it was.
    assert second["chat_id"] == "chat-2"
    assert len(_creates(pcm)) == 2
    assert len(_starts(pcm)) == 2, "the second delegation started no turn before"
    assert _attempt_store(plane).get(first_attempt).state == "ready_for_review"
    assert _attempt_store(plane).get(second["attempt"]["attempt_id"]).state == "running"


async def test_approving_done_releases_the_attempt_and_frees_the_task_for_another(
    tmp_path: Path,
) -> None:
    """The same release through the review gesture, which is the one that closes the
    card: a completed task keeps its history, and moving it back to *Backlog* is the
    user's own move out of *Done*."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Reviewed and approved")
    first = _delegate(plane, task)
    first_attempt = first["attempt"]["attempt_id"]
    _agent_says_done(plane)
    await _end_turns(pcm)
    reviewed = _get_task(plane, task["id"])

    done = plane.workspace_task_action(
        "personal",
        "complete",
        task["id"],
        expected_revision=reviewed["revision"],
        actor="user",
    )

    assert done["status"] == "done"
    assert done["live_attempt_id"] == "", "a done card holds no live attempt"
    assert done["attempt_state"] == "ready_for_review"
    assert _attempt_store(plane).get(first_attempt).state == "ready_for_review"
    assert _attempt_store(plane).get_live(task["id"]) is None

    reopened = plane.workspace_task_action(
        "personal",
        "move",
        task["id"],
        expected_revision=done["revision"],
        status="backlog",
        actor="user",
    )
    second = _delegate(plane, reopened)

    assert second["created"] is True
    assert second["attempt"]["attempt_id"] != first_attempt
    assert second["chat_id"] == "chat-2"
    # The reviewed turn is still the record of how the first one ended.
    history = plane.workspace_task_attempts("personal", task["id"])["attempts"]
    assert [row["state"] for row in history] == ["running", "ready_for_review"]
    assert history[1]["released"] is True
    assert history[1]["live"] is False


async def test_the_released_attempts_history_row_still_reads_as_the_review(
    tmp_path: Path,
) -> None:
    """The release is a marker, not a rewrite: the row has to keep saying the turn
    ended ready for review, because that is the only record of what the agent did."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="What the agent did")
    outcome = _delegate(plane, task)
    attempt_id = outcome["attempt"]["attempt_id"]
    _agent_says_done(plane)
    await _end_turns(pcm)

    detached = await _act(plane, attempt_id, "detach")

    assert detached["attempt"]["state"] == "ready_for_review"
    assert detached["attempt"]["released"] is True
    assert detached["attempt"]["live"] is False
    history = plane.workspace_task_attempts("personal", task["id"])["attempts"]
    assert [(row["attempt_id"], row["state"]) for row in history] == [
        (attempt_id, "ready_for_review")
    ]


async def test_a_refused_completion_leaves_the_review_ready_card_linked(
    tmp_path: Path,
) -> None:
    """The unlink and the completion are two writes, and the second one can be
    refused for a reason that has nothing to do with revisions — a project deleted
    between the preview and the click, say. Re-linking keeps the gesture atomic
    from the user's side: a refused Done must not leave a task released from its
    attempt and still open, with a reviewed result behind it and no card to
    complete it from."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Approve, with a project that is gone")
    outcome = _delegate(plane, task)
    attempt_id = outcome["attempt"]["attempt_id"]
    _agent_says_done(plane)
    await _end_turns(pcm)
    reviewed = _get_task(plane, task["id"])

    with pytest.raises(ControlPlaneError) as excinfo:
        plane.workspace_task_action(
            "personal",
            "complete",
            task["id"],
            expected_revision=reviewed["revision"],
            status="done",
            project_id="nope-bogus",
            actor="user",
        )

    assert excinfo.value.code == "project_not_found"
    row = _get_task(plane, task["id"])
    assert row["status"] == "in_review", "the task was not completed"
    assert row["attempt_id"] == attempt_id, "the linkage was put back"
    assert row["chat_id"] == outcome["chat_id"]
    assert row["status"] == "in_review"
    assert row["live_attempt_id"] == attempt_id
    assert _attempt_store(plane).get(attempt_id).task_revision == row["revision"], (
        "the re-link is the engine's write, so the binding follows it"
    )
    # And it holds the task: a second approval is the same gesture, not a refusal
    # about a released attempt.
    assert _attempt_store(plane).get(attempt_id).released is False
    assert _attempt_store(plane).get_live(task["id"]) is not None


async def test_stopping_a_released_attempt_is_refused_rather_than_rewriting_it(
    tmp_path: Path,
) -> None:
    """A released attempt holds nothing, so there is nothing running to stop — and
    stopping it would rewrite the review the user released, which is the one thing
    the release exists to preserve."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Reviewed, then released")
    outcome = _delegate(plane, task)
    attempt_id = outcome["attempt"]["attempt_id"]
    _agent_says_done(plane)
    await _end_turns(pcm)
    await _act(plane, attempt_id, "detach")

    with pytest.raises(ControlPlaneError) as excinfo:
        await _act(plane, attempt_id, "stop")

    assert excinfo.value.code == "invalid_action"
    assert _attempt_store(plane).get(attempt_id).state == "ready_for_review"
    assert pcm.stop_awaited == 0


# ── Resume vs retry ─────────────────────────────────────────────────────


async def test_candidate_delegation_and_resume_use_mcp_report_guidance(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Candidate reporting")
    first = _delegate(plane, task)
    assert "`task` tool with action `report`" in _starts(pcm)[0][1]
    assert "ciao task report" not in _starts(pcm)[0][1]
    await _act(plane, first["attempt"]["attempt_id"], "stop")
    await _act(plane, first["attempt"]["attempt_id"], "resume")
    assert "`task` tool with action `report`" in _starts(pcm)[-1][1]
    assert "ciao task report" not in _starts(pcm)[-1][1]
    await _end_turns(pcm)


async def test_resume_continues_the_same_chat_under_the_same_attempt(
    tmp_path: Path,
) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Pick it up again")
    first = _delegate(plane, task)
    await _act(plane, first["attempt"]["attempt_id"], "stop")
    pcm.raise_on_start = RuntimeError("provider unreachable")
    with pytest.raises(ControlPlaneError):
        _delegate(plane, _get_task(plane, task["id"]))
    pcm.raise_on_start = None

    interrupted = _attempt_store(plane).list_for_task(task["id"])[0]
    resumed = await _act(plane, interrupted.attempt_id, "resume")

    # The same attempt and the same chat — that is what `resume` means, and it is
    # the whole difference from `retry`.
    assert resumed["attempt"]["attempt_id"] == interrupted.attempt_id
    assert resumed["chat_id"] == interrupted.chat_id
    assert len(_creates(pcm)) == 2
    _chat_id, prompt = _starts(pcm)[-1]
    # A continuation works from the chat, which already holds the task: it names
    # the attempt, never re-quotes a possibly-stale description.
    assert "Pick it up again" in prompt
    assert "<task-board-task>" not in prompt


async def test_a_ready_for_review_attempt_is_not_resumable(tmp_path: Path) -> None:
    """A finished turn is waiting for the user's decision. Continuing it is the
    reviewer's call, not a retry of an attempt that did not finish."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Finished")
    outcome = _delegate(plane, task)
    _agent_says_done(plane)
    await _end_turns(pcm)

    with pytest.raises(ControlPlaneError) as excinfo:
        await _act(plane, outcome["attempt"]["attempt_id"], "resume")

    assert excinfo.value.code == "invalid_action"
    assert "ready_for_review" in str(excinfo.value)


async def test_retry_starts_a_new_attempt_in_a_new_chat_and_keeps_the_old_one(
    tmp_path: Path,
) -> None:
    """The difference the pair exists to make: ``resume`` continues one chat,
    ``retry`` starts another attempt, and the previous attempt stays as history."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Try it again")
    first = _delegate(plane, task)
    await _act(plane, first["attempt"]["attempt_id"], "stop")
    pcm.raise_on_start = RuntimeError("provider unreachable")
    with pytest.raises(ControlPlaneError):
        _delegate(plane, _get_task(plane, task["id"]))
    pcm.raise_on_start = None

    interrupted = _attempt_store(plane).list_for_task(task["id"])[0]
    outcome = await _act(plane, interrupted.attempt_id, "retry")

    assert outcome["retried"] is True
    assert outcome["created"] is True
    assert outcome["attempt"]["attempt_id"] != interrupted.attempt_id
    # The third chat: the retry is a fresh delegation, and the second chat is the
    # interrupted attempt's, left exactly as it was.
    assert outcome["chat_id"] == "chat-3"
    assert len(_creates(pcm)) == 3
    history = plane.workspace_task_attempts("personal", task["id"])["attempts"]
    # Three attempts: the live retry, then the interrupted one it replaced, then the
    # stopped first one. A retry adds a row rather than rewriting the last, which is
    # what makes "what did we try" answerable.
    assert [row["attempt_id"] for row in history] == [
        outcome["attempt"]["attempt_id"],
        interrupted.attempt_id,
        first["attempt"]["attempt_id"],
    ]
    assert [row["state"] for row in history] == [
        "running",
        "interrupted",
        "stopped",
    ]


async def test_a_live_attempt_must_be_stopped_before_a_retry(tmp_path: Path) -> None:
    plane, _pcm = _world(tmp_path)
    task = _create(plane, title="Still running")
    outcome = _delegate(plane, task)

    with pytest.raises(ControlPlaneError) as excinfo:
        await _act(plane, outcome["attempt"]["attempt_id"], "retry")

    assert excinfo.value.code == "invalid_action"


async def test_a_released_attempt_can_be_retried_rather_than_only_delegated(
    tmp_path: Path,
) -> None:
    """A retry is delegation of a free task, so a released attempt — which holds
    nothing — is no longer refused as a live one."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Reviewed then released")
    outcome = _delegate(plane, task)
    attempt_id = outcome["attempt"]["attempt_id"]
    await _end_turns(pcm)
    await _act(plane, attempt_id, "detach")

    retried = await _act(plane, attempt_id, "retry")

    assert retried["created"] is True
    assert retried["attempt"]["attempt_id"] != attempt_id
    assert retried["chat_id"] != outcome["chat_id"]
    assert len(_creates(pcm)) == 2


async def test_the_attempt_history_puts_the_live_attempt_first(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="History")
    first = _delegate(plane, task)
    await _act(plane, first["attempt"]["attempt_id"], "stop")
    pcm.raise_on_start = RuntimeError("provider unreachable")
    with pytest.raises(ControlPlaneError):
        _delegate(plane, _get_task(plane, task["id"]))
    pcm.raise_on_start = None
    outcome = _delegate(plane, _get_task(plane, task["id"]))

    history = plane.workspace_task_attempts("personal", task["id"])["attempts"]

    assert history[0]["attempt_id"] == outcome["attempt"]["attempt_id"]
    assert history[0]["state"] == "running"
    assert len(history) == 3
    assert first["attempt"]["attempt_id"] in {row["attempt_id"] for row in history}


# ── Scope ───────────────────────────────────────────────────────────────


async def test_an_agents_delegation_is_scoped_to_its_own_workspace(
    tmp_path: Path,
) -> None:
    """The principal's own claim is the scope; the attempt store inherits it."""
    plane, _pcm = _world(tmp_path)
    mine = _create(plane, "personal", title="Personal work")
    theirs = _create(plane, "work", title="Work")

    outcome = plane.task_delegate(
        _principal("personal"), mine["id"], expected_revision=mine["revision"]
    )
    assert outcome["ok"] is True
    assert outcome["data"]["created"] is True

    with pytest.raises(ControlPlaneError) as excinfo:
        plane.task_delegate(
            _principal("personal"), theirs["id"], expected_revision=theirs["revision"]
        )
    assert excinfo.value.code == "task_not_found"

    # And the attempt store kept two workspaces apart: nothing of `work` leaked in.
    assert _attempt_store(plane, "personal").live_by_task() != {}
    assert _attempt_store(plane, "work").live_by_task() == {}


async def test_the_agent_envelopes_are_the_shape_the_cli_prints(tmp_path: Path) -> None:
    plane, _pcm = _world(tmp_path)
    principal = _principal()
    created = plane.task_create(
        principal, title="Envelope check", body="Check the envelope shape."
    )["data"]
    delegated = plane.task_delegate(
        principal, created["id"], expected_revision=created["revision"]
    )
    assert delegated["ok"] is True
    attempt_id = delegated["data"]["attempt"]["attempt_id"]

    acted = await plane.task_attempt_action(principal, attempt_id, "detach")

    assert acted["ok"] is True
    assert acted["data"]["attempt"]["attempt_id"] == attempt_id
    assert acted["data"]["task"]["id"] == created["id"]


def test_the_operation_annotations_keep_the_auto_approved_split() -> None:
    """``task_delegate`` is allow-class like every other task write; the attempt
    gestures are ask-class because ``stop`` is irreversible."""
    from ciao import mcp_server

    declared = {op.name: op.annotations for op in mcp_server.OPERATIONS}
    assert declared["task_delegate"] == mcp_server._WRITE
    assert declared["task_delegate"].read_only_hint is False
    assert declared["task_attempt_action"] == mcp_server._DESTRUCTIVE


# ── The agent's report, the task's log, archive and hand-off (#1064) ────


async def test_a_clean_end_with_no_report_is_unfinished_not_for_review(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Half done")
    outcome = _delegate(plane, task)
    await _end_turns(pcm)
    attempt = _attempt_store(plane).get(outcome["attempt"]["attempt_id"])
    assert attempt.state == "needs_you"
    assert "without a report" in attempt.detail
    row = _get_task(plane, task["id"])
    assert row["status"] != "in_review"
    assert row["attempt_unreported"] is True


async def test_an_unreported_turn_after_stop_and_resume_does_not_wait_on_the_user(
    tmp_path: Path,
) -> None:
    """Resume clears the old ``needs_input``; a plain reply then asks for nothing."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Stopped, then resumed")
    outcome = _delegate(plane, task)
    attempt_id = outcome["attempt"]["attempt_id"]
    plane.workspace_task_report(
        "personal", task["id"], outcome="needs_input", summary="Commit it?",
        chat_id=outcome["chat_id"],
    )
    await _end_turns(pcm)
    assert _get_task(plane, task["id"])["attempt_unreported"] is False
    _attempt_store(plane).finish(attempt_id, "stopped")
    await plane.workspace_task_attempt_action("personal", attempt_id, "resume")
    await _end_turns(pcm)
    row = _get_task(plane, task["id"])
    assert row["attempt_state"] == "needs_you"
    assert row["attempt_outcome"] == ""
    assert row["attempt_unreported"] is True


@pytest.mark.parametrize("reported", ["blocked", "needs_input"])
async def test_a_blocked_or_needs_input_report_waits_on_the_user(tmp_path: Path, reported: str) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Needs a hand")
    outcome = _delegate(plane, task)
    plane.workspace_task_report(
        "personal", task["id"], outcome=reported, summary="Need the key.",
        chat_id=outcome["chat_id"],
    )
    await _end_turns(pcm)
    attempt = _attempt_store(plane).get(outcome["attempt"]["attempt_id"])
    assert (attempt.state, attempt.outcome, attempt.summary) == ("needs_you", reported, "Need the key.")
    assert _get_task(plane, task["id"])["status"] != "in_review"


async def test_only_the_chat_holding_the_task_may_report_on_it(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Mine")
    _delegate(plane, task)
    with pytest.raises(ControlPlaneError) as refused:
        plane.workspace_task_report(
            "personal", task["id"], outcome="done", summary="x", chat_id="someone-else",
        )
    assert refused.value.code == "task_report_not_holder"
    # And through the agent surface the chat is the caller's own, not an argument.
    with pytest.raises(ControlPlaneError):
        plane.task_report(_principal(), task["id"], outcome="done", summary="x")


async def test_an_agent_progress_note_needs_a_live_attempt(tmp_path: Path) -> None:
    """`task add-update` refuses the agent the way `task report` does: no live
    attempt on the task means no holder, so the note is not written."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Nobody is on it")
    with pytest.raises(ControlPlaneError) as refused:
        plane.task_add_update(
            _principal(), task["id"], expected_revision=task["revision"], text="Progress."
        )
    assert refused.value.code == "task_report_not_holder"
    assert _get_task(plane, task["id"])["revision"] == task["revision"]


async def test_the_holder_with_a_live_attempt_may_add_a_progress_note(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Being worked")
    outcome = _delegate(plane, task)
    current = _get_task(plane, task["id"])
    written = plane.workspace_task_add_update(
        "personal",
        task["id"],
        expected_revision=current["revision"],
        text="Halfway through.",
        actor="agent",
        chat_id=outcome["chat_id"],
    )
    assert written["revision"] != current["revision"]
    body = (_tasks_dir(plane) / f"{task['id']}.md").read_text(encoding="utf-8")
    assert "Halfway through." in body
    assert f"attempt:{outcome['attempt']['attempt_id']}" in body
    # A different chat, even with the task's live attempt, is still refused.
    with pytest.raises(ControlPlaneError) as other:
        plane.workspace_task_add_update(
            "personal",
            task["id"],
            expected_revision=written["revision"],
            text="Not mine.",
            actor="agent",
            chat_id="someone-else",
        )
    assert other.value.code == "task_report_not_holder"


async def test_the_task_body_logs_each_attempt_and_the_binding_follows(
    tmp_path: Path,
) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Logged", body="The description of the work.")
    outcome = _delegate(plane, task)
    # The reply already carries the revision the log write left behind.
    assert outcome["task"]["revision"] == _get_task(plane, task["id"])["revision"]
    assert outcome["attempt"]["task_revision"] == outcome["task"]["revision"]
    plane.workspace_task_report(
        "personal", task["id"], outcome="done", summary="Wrote the runbook in docs/run.md.",
        chat_id=outcome["chat_id"],
    )
    await _end_turns(pcm)
    files = list(_tasks_dir(plane).glob("*.md"))
    text = files[0].read_text(encoding="utf-8")
    assert "The description of the work." in text
    assert "## Delegation log" in text
    assert "**Agent says done**" in text
    assert "Wrote the runbook in docs/run.md." in text
    assert f"attempt:{outcome['attempt']['attempt_id']}" in text
    row = _get_task(plane, task["id"])
    assert row["status"] == "in_review"
    assert (
        _attempt_store(plane).get(outcome["attempt"]["attempt_id"]).task_revision
        == row["revision"]
    )


async def test_a_retry_is_handed_what_the_earlier_attempt_reported(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Hand it over", body="Do the migration.")
    first = _delegate(plane, task)
    plane.workspace_task_report(
        "personal", task["id"], outcome="blocked", summary="Schema done; data copy blocked on creds.",
        chat_id=first["chat_id"],
    )
    await _end_turns(pcm)
    plane._on_chat_ended(first["chat_id"], pcm.get_chat(first["chat_id"]), "archived")
    assert _attempt_store(plane).get(first["attempt"]["attempt_id"]).state == "interrupted"

    await _act(plane, first["attempt"]["attempt_id"], "retry")

    prompt = _starts(pcm)[-1][1]
    assert "Earlier attempts" in prompt
    assert "Schema done; data copy blocked on creds." in prompt
    assert first["chat_id"] in prompt
    # The description is quoted once, without the log the first attempt left.
    assert prompt.count("Do the migration.") == 1
    assert "## Delegation log" not in prompt


async def test_archiving_the_chat_settles_unfinished_work_and_refuses_resume(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Archived midway")
    outcome = _delegate(plane, task)
    await _end_turns(pcm)  # no report: unfinished, still live
    chat = pcm.get_chat(outcome["chat_id"])
    chat.archived = True
    chat.archive_path = "memory-vault/personal/Archive/chat.md"
    plane._on_chat_ended(outcome["chat_id"], chat, "archived")

    attempt = _attempt_store(plane).get(outcome["attempt"]["attempt_id"])
    assert attempt.state == "interrupted"
    assert attempt.detail == "the chat was archived"
    row = _get_task(plane, task["id"])
    assert row["attempt_id"] == outcome["attempt"]["attempt_id"]  # still linked
    text = next(_tasks_dir(plane).glob("*.md")).read_text(encoding="utf-8")
    assert "archived at `memory-vault/personal/Archive/chat.md`" in text

    with pytest.raises(ControlPlaneError) as refused:
        await _act(plane, outcome["attempt"]["attempt_id"], "resume")
    assert refused.value.code == "attempt_chat_archived"


async def test_archiving_a_chat_whose_result_awaits_review_leaves_it_to_approve(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Done, then archived")
    outcome = _delegate(plane, task)
    _agent_says_done(plane)
    await _end_turns(pcm)
    chat = pcm.get_chat(outcome["chat_id"])
    chat.archived = True
    plane._on_chat_ended(outcome["chat_id"], chat, "archived")
    attempt = _attempt_store(plane).get(outcome["attempt"]["attempt_id"])
    assert attempt.state == "ready_for_review" and attempt.is_live
    assert _get_task(plane, task["id"])["status"] == "in_review"


async def test_a_chat_that_is_not_a_delegation_is_ignored_when_archived(tmp_path: Path) -> None:
    plane, _pcm = _world(tmp_path)
    plane._on_chat_ended("plain", SimpleNamespace(helper={}, project_id="p"), "archived")


async def test_the_first_task_call_migrates_schema_1_and_rebinds_the_attempt(tmp_path: Path) -> None:
    """#1069: a schema-1 file is rewritten on the first call, and an attempt bound
    to its old bytes follows, so the migration never reads as an edit."""
    plane, _pcm = _world(tmp_path)
    task = _create(plane, title="Legacy review")
    outcome = _delegate(plane, task)
    path = next(_tasks_dir(plane).glob("*.md"))
    legacy = (
        path.read_text(encoding="utf-8")
        .replace("schema: 2", "schema: 1", 1)
        .replace("assignee: agent", "assignee: agent\nreview_state: ready", 1)
    )
    path.write_text(legacy, encoding="utf-8")
    import hashlib
    _attempt_store(plane).bind_revision(
        outcome["attempt"]["attempt_id"], hashlib.sha256(path.read_bytes()).hexdigest()
    )
    plane.__dict__.pop("_task_schema_checked", None)

    row = _get_task(plane, task["id"])

    assert row["status"] == "in_review"
    assert (
        _attempt_store(plane).get(outcome["attempt"]["attempt_id"]).task_revision
        == row["revision"]
    )
    assert "review_state" not in path.read_text(encoding="utf-8")


async def test_approving_a_delegated_result_runs_normal_archive_postprocessing(
    tmp_path: Path,
) -> None:
    """Approval still archives via the engine loop when the route runs off-loop."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Learnable work")
    outcome = _delegate(plane, task)
    _agent_says_done(plane)
    await _end_turns(pcm)
    archived: list[str] = []
    postprocessed: list[str] = []

    async def archive_chat(chat_id: str, *, commit_guard) -> Any:
        with commit_guard():
            archived.append(chat_id)
        return SimpleNamespace(path=tmp_path / "archive.md", turn_count=3)

    pcm.archive_chat = archive_chat  # type: ignore[attr-defined]
    async def _postprocess(chat_id, outcome, chat, project):  # type: ignore[no-untyped-def]
        postprocessed.append(chat_id)

    pcm.run_archive_postprocess = _postprocess  # type: ignore[attr-defined]
    current = _get_task(plane, task["id"])

    # The route runs the approval in a worker thread (`asyncio.to_thread`),
    # where there is no running loop: the archive must still be scheduled.
    await asyncio.to_thread(
        plane.workspace_task_action,
        "personal", "complete", task["id"], expected_revision=current["revision"], actor="user",
    )
    for _ in range(20):
        await asyncio.sleep(0)

    assert archived == [outcome["chat_id"]]
    assert postprocessed == [outcome["chat_id"]]


async def test_approving_with_a_long_resolution_still_archives_the_chat(
    tmp_path: Path,
) -> None:
    """The retired pass's prompt limit does not affect normal archive handling."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Long resolution")
    outcome = _delegate(plane, task)
    _agent_says_done(plane)
    await _end_turns(pcm)
    archived: list[str] = []
    postprocessed: list[str] = []

    async def archive_chat(chat_id: str, *, commit_guard) -> Any:
        archived.append(chat_id)
        return SimpleNamespace(path=tmp_path / "archive.md", turn_count=3)

    pcm.archive_chat = archive_chat  # type: ignore[attr-defined]
    async def _postprocess(chat_id, outcome, chat, project):  # type: ignore[no-untyped-def]
        postprocessed.append(chat_id)

    pcm.run_archive_postprocess = _postprocess  # type: ignore[attr-defined]
    current = _get_task(plane, task["id"])

    await asyncio.to_thread(
        plane.workspace_task_action,
        "personal",
        "complete",
        task["id"],
        expected_revision=current["revision"],
        actor="user",
        resolution="x" * 8001,
    )
    for _ in range(20):
        await asyncio.sleep(0)

    assert archived == [outcome["chat_id"]]
    assert postprocessed == [outcome["chat_id"]]


async def test_archive_commit_rechecks_attempt_after_transcript_render(tmp_path: Path, monkeypatch) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Verify ownership at archive commit")
    _delegate(plane, task)
    _agent_says_done(plane)
    await _end_turns(pcm)
    refused: list[str] = []

    async def archive_chat(chat_id, *, commit_guard):
        with commit_guard():
            pcm.chats[chat_id].helper = {}
        with pytest.raises(ControlPlaneError) as error:
            with commit_guard():
                pytest.fail("The replacement session must remain open")
        refused.append(error.value.code)

    monkeypatch.setattr(pcm, "archive_chat", archive_chat, raising=False)
    reviewed = _get_task(plane, task["id"])
    plane.workspace_task_action(
        "personal", "complete", task["id"], expected_revision=reviewed["revision"], actor="user",
    )
    await asyncio.gather(*plane._watchers)
    assert refused == ["task_owner_conflict"]


async def test_approving_a_review_records_the_resolution_on_the_same_write(
    tmp_path: Path,
) -> None:
    """The resolution rides the one write that makes the card Done.

    The review approval is three writes (unlink, the completion, release). The
    resolution goes with the completion, so the recorded note and the Done status
    cannot disagree, and the attempt keeps the result the user reviewed.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Review with a note")
    outcome = _delegate(plane, task)
    attempt_id = outcome["attempt"]["attempt_id"]
    _agent_says_done(plane)
    await _end_turns(pcm)
    settled = _get_task(plane, task["id"])
    assert settled["attempt_state"] == "ready_for_review"

    done = plane.workspace_task_action(
        "personal",
        "complete",
        task["id"],
        expected_revision=settled["revision"],
        actor="user",
        resolution="Reviewed the result; it holds.",
    )

    assert done["status"] == "done"
    assert done["attempt_id"] is None
    assert done["resolution"] == "Reviewed the result; it holds."
    assert [item["attempt_id"] for item in done["completions"]] == [""]
    assert _attempt_store(plane).get(attempt_id).state == "ready_for_review"


async def test_a_refused_resolution_leaves_the_review_linked_and_open(
    tmp_path: Path,
) -> None:
    """A malformed resolution is refused before the unlink, so nothing is released."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Refuse a bad note")
    outcome = _delegate(plane, task)
    attempt_id = outcome["attempt"]["attempt_id"]
    _agent_says_done(plane)
    await _end_turns(pcm)
    settled = _get_task(plane, task["id"])

    with pytest.raises(ControlPlaneError) as excinfo:
        plane.workspace_task_action(
            "personal",
            "complete",
            task["id"],
            expected_revision=settled["revision"],
            actor="user",
            resolution=["not", "text"],
        )

    assert excinfo.value.code == "invalid_task"
    still = _get_task(plane, task["id"])
    assert still["status"] == "in_review"
    assert still["attempt_id"] == settled["attempt_id"]
    assert still["revision"] == settled["revision"]
    assert _attempt_store(plane).get(attempt_id).state == "ready_for_review"


# ── Linked chats (#1334) ─────────────────────────────────────────────


def _register_agent_chat(pcm: _RecordingPcm, chat_id: str = "chat-agent", project_id: str = "project-home") -> None:
    pcm.chats[chat_id] = SimpleNamespace(
        chat_id=chat_id,
        project_id=project_id,
        title="Agent chat",
        mode=None,
        user_turn_count=1,
        user_turn_unattended={},
        user_turn_origin={},
        user_turn_hops={},
        archived=False,
        helper={},
        pending_question="",
        pending_permission="",
    )


async def test_an_agent_links_its_own_chat_and_may_then_add_a_note(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    _register_agent_chat(pcm)
    task = _create(plane, title="Worked in an ordinary chat")

    linked = plane.task_link_chat(_principal(), task["id"], expected_revision=task["revision"])
    assert linked["ok"] is True
    moved = linked["data"]
    assert moved["linked_chats"] == []
    assert moved["chat_id"] == "chat-agent"
    assert moved["attempt_id"] == pcm.chats["chat-agent"].helper["attempt_id"]
    assert moved["attempt_state"] == "needs_you"
    assert not _creates(pcm) and not _starts(pcm)
    noted = plane.task_add_update(
        _principal(), task["id"], expected_revision=moved["revision"], text="Halfway."
    )
    assert noted["data"]["revision"] != moved["revision"]
    body = (_tasks_dir(plane) / f"{task['id']}.md").read_text(encoding="utf-8")
    assert "chat `chat-agent`" in body
    assert moved["attempt_id"] in body


@pytest.mark.parametrize("already_running", [False, True])
async def test_link_follows_the_existing_or_next_turn_through_approval(tmp_path: Path, already_running: bool) -> None:
    plane, pcm = _world(tmp_path)
    _register_agent_chat(pcm)
    task = _create(plane, title="Review work in this conversation")
    if already_running:
        pcm.answer_in_chat("chat-agent", "Work here")
    before = list(pcm.calls)
    linked = plane.task_link_chat(_principal(), task["id"], expected_revision=task["revision"])["data"]
    assert linked["attempt_state"] == ("running" if already_running else "needs_you")
    assert linked["status"] == "in_progress" and linked["assignee"] == "agent"
    again = plane.task_link_chat(_principal(), task["id"], expected_revision=linked["revision"])["data"]
    assert again["attempt_id"] == linked["attempt_id"]
    assert pcm.calls == before
    if not already_running:
        pcm.answer_in_chat("chat-agent", "Work here")
    assert not pcm.streams[0].queued
    assert _get_task(plane, task["id"])["attempt_state"] == "running"
    with pytest.raises(ControlPlaneError, match="only the chat"):
        plane.workspace_task_report("personal", task["id"], chat_id="other", outcome="done", summary="No")
    plane.task_report(_principal(), task["id"], outcome="done", summary="Ready")
    assert _get_task(plane, task["id"])["status"] == "in_progress"
    await _end_turns(pcm)
    reviewed = _get_task(plane, task["id"])
    assert (reviewed["status"], reviewed["attempt_state"]) == ("in_review", "ready_for_review")
    with pytest.raises(ControlPlaneError):
        plane.task_action(_principal(), "complete", task["id"], expected_revision=reviewed["revision"], reason="done")
    approved = plane.workspace_task_action(
        "personal", "complete", task["id"], expected_revision=reviewed["revision"], actor="user",
    )
    assert approved["status"] == "done"
    await asyncio.gather(*plane._watchers)
    assert not pcm.chats["chat-agent"].archived and not pcm.chats["chat-agent"].helper


async def test_link_preserves_other_references_and_refuses_conflicting_ownership(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    _register_agent_chat(pcm)
    _register_agent_chat(pcm, "other")
    task = _create(plane, title="Promote an old reference")
    store = plane._task_store("personal")
    old = store.set_linked_chats(task["id"], expected_revision=task["revision"], add="chat-agent")
    old = store.set_linked_chats(task["id"], expected_revision=old.revision, add="other")
    with pytest.raises(ControlPlaneError) as stale:
        plane.task_link_chat(_principal(), task["id"], expected_revision=task["revision"])
    assert stale.value.code == "task_revision_conflict"
    linked = plane.task_link_chat(_principal(), task["id"], expected_revision=old.revision)["data"]
    assert linked["linked_chats"] == ["other"]
    second = _create(plane, title="Another task")
    for row, chat in [(linked, "other"), (second, "chat-agent")]:
        with pytest.raises(ControlPlaneError) as conflict:
            plane.workspace_task_link_chat("personal", row["id"], expected_revision=row["revision"], chat_id=chat)
        assert conflict.value.code == "task_owner_conflict"
    await _act(plane, linked["attempt_id"], "detach")
    assert not pcm.chats["chat-agent"].helper
    assert not _starts(pcm) and not _creates(pcm)


async def test_linking_a_chat_from_another_workspace_is_refused(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    _register_agent_chat(pcm, chat_id="chat-work", project_id="project-work")
    task = _create(plane, title="Stay in your lane")
    with pytest.raises(ControlPlaneError) as refused:
        plane.workspace_task_link_chat(
            "personal", task["id"], expected_revision=task["revision"], chat_id="chat-work"
        )
    assert refused.value.code == "chat_not_found"
    assert _get_task(plane, task["id"])["linked_chats"] == []


@pytest.mark.parametrize("case", ["archived", "helper", "done", "mode"])
async def test_link_rejects_unsafe_assignment_before_creating_attempt(tmp_path: Path, case: str) -> None:
    plane, pcm = _world(tmp_path)
    _register_agent_chat(pcm)
    _register_agent_chat(pcm, "target")
    task = _create(plane, title="Protect the conversation")
    target = pcm.chats["target"]
    if case == "archived":
        target.archived = True
    elif case == "helper":
        target.helper = {"kind": "memory_pass"}
    elif case == "done":
        task = plane.workspace_task_action(
            "personal", "complete", task["id"], expected_revision=task["revision"], actor="user",
        )
    else:
        target.mode = "bypass"
    with pytest.raises(ControlPlaneError) as refused:
        plane.task_link_chat(_principal(), task["id"], expected_revision=task["revision"], chat_id="target")
    assert refused.value.code == {
        "archived": "attempt_chat_archived", "helper": "task_owner_conflict",
        "done": "invalid_task", "mode": "mode_ceiling_refused",
    }[case]
    assert not _attempt_store(plane).list_for_task(task["id"])
    assert _get_task(plane, task["id"])["revision"] == task["revision"]
    assert not _starts(pcm) and not _creates(pcm)


async def test_link_rolls_back_stamp_when_board_write_fails(tmp_path: Path, monkeypatch) -> None:
    from ciao.task_board import TaskBoardError, TaskBoardStore

    plane, pcm = _world(tmp_path)
    _register_agent_chat(pcm)
    task = _create(plane, title="Fail during the revision-checked write")

    def conflict(*args, **kwargs):
        raise TaskBoardError("revision_conflict", "Concurrent edit")

    monkeypatch.setattr(TaskBoardStore, "link", conflict)
    with pytest.raises(ControlPlaneError) as refused:
        plane.task_link_chat(_principal(), task["id"], expected_revision=task["revision"])
    assert refused.value.code == "task_revision_conflict"
    assert not pcm.chats["chat-agent"].helper
    assert not _attempt_store(plane).get_live(task["id"])
    assert _get_task(plane, task["id"])["revision"] == task["revision"]


@pytest.mark.parametrize("verb", ["stop", "detach"])
@pytest.mark.parametrize("own", [False, True])
async def test_linked_attempt_cannot_bypass_mcp_stop_guards(tmp_path: Path, verb: str, own: bool) -> None:
    plane, pcm = _world(tmp_path)
    _register_agent_chat(pcm)
    _register_agent_chat(pcm, "target")
    chat = "chat-agent" if own else "target"
    task = _create(plane, title="Work already underway")
    pcm.answer_in_chat(chat, "Continue")
    linked = plane.task_link_chat(
        _principal(), task["id"], expected_revision=task["revision"], chat_id=chat,
    )["data"]
    pcm.chats["target"].mode = "bypass"
    with pytest.raises(ControlPlaneError) as refused:
        await plane.task_attempt_action(_principal(), linked["attempt_id"], verb)
    assert refused.value.code == ("self_stop_forbidden" if own else "mode_ceiling_refused")
    assert not pcm.stop_awaited
    assert _get_task(plane, task["id"])["attempt_state"] == "running"
    await _end_turns(pcm)


@pytest.mark.parametrize("action", ["delete", "retry"])
async def test_delete_or_retry_frees_the_original_conversation(tmp_path: Path, action: str) -> None:
    plane, pcm = _world(tmp_path)
    _register_agent_chat(pcm)
    task = _create(plane, title="Release this existing conversation")
    linked = plane.task_link_chat(_principal(), task["id"], expected_revision=task["revision"])["data"]
    attempt_id = linked["attempt_id"]
    assert _attempt_store(plane).get(attempt_id).existing_chat
    if action == "delete":
        plane.workspace_task_delete("personal", task["id"], expected_revision=linked["revision"], actor="user")
        await asyncio.gather(*plane._watchers)
        assert not _starts(pcm)
    else:
        await _act(plane, attempt_id, "stop")
        retried = await _act(plane, attempt_id, "retry")
        assert retried["chat_id"] != "chat-agent"
        await _end_turns(pcm)
    assert not _attempt_store(plane).get(attempt_id).is_live
    assert not pcm.chats["chat-agent"].helper
    assert not pcm.stop_awaited


@pytest.mark.parametrize("existing", [False, True])
async def test_approval_never_archives_a_replacement_session(tmp_path: Path, existing: bool, monkeypatch) -> None:
    from unittest.mock import AsyncMock

    plane, pcm = _world(tmp_path)
    archive = AsyncMock()
    monkeypatch.setattr(pcm, "archive_chat", archive, raising=False)
    task = _create(plane, title="Review before resetting the session")
    if existing:
        _register_agent_chat(pcm)
        chat_id = "chat-agent"
        plane.task_link_chat(_principal(), task["id"], expected_revision=task["revision"])
        pcm.answer_in_chat(chat_id, "Go")
    else:
        chat_id = _delegate(plane, task)["chat_id"]
    _agent_says_done(plane)
    await _end_turns(pcm)
    reviewed = _get_task(plane, task["id"])
    pcm.chats[chat_id].helper = {}
    done = plane.workspace_task_action(
        "personal", "complete", task["id"], expected_revision=reviewed["revision"], actor="user",
    )
    await asyncio.gather(*plane._watchers)
    assert done["status"] == "done"
    archive.assert_not_awaited()


async def test_an_unlinked_chat_still_cannot_add_a_note(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    _register_agent_chat(pcm)
    task = _create(plane, title="Not linked")
    with pytest.raises(ControlPlaneError) as refused:
        plane.task_add_update(
            _principal(), task["id"], expected_revision=task["revision"], text="Progress."
        )
    assert refused.value.code == "task_report_not_holder"
    assert "task link-chat" in refused.value.args[0]


# ── Decision log (#1726) ─────────────────────────────────────────────


def _decisions(plane: CiaoControlPlane) -> list[dict[str, Any]]:
    return read_decisions(plane.config.workspace_vault_root("personal"))


async def _review_ready(
    tmp_path: Path, title: str = "Reviewed"
) -> tuple[CiaoControlPlane, _RecordingPcm, dict[str, Any], str]:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title=title)
    attempt_id = _delegate(plane, task)["attempt"]["attempt_id"]
    _agent_says_done(plane)
    await _end_turns(pcm)
    return plane, pcm, _get_task(plane, task["id"]), attempt_id


async def test_approving_a_review_records_an_approve_decision_with_its_reason(
    tmp_path: Path,
) -> None:
    plane, _pcm, reviewed, attempt_id = await _review_ready(tmp_path)
    plane.workspace_task_action(
        "personal",
        "complete",
        reviewed["id"],
        expected_revision=reviewed["revision"],
        actor="user",
        reason="good as is",
    )
    rows = _decisions(plane)
    assert len(rows) == 1
    assert rows[0]["kind"] == "approve"
    assert rows[0]["reason"] == "good as is"
    assert rows[0]["attempt_id"] == attempt_id
    assert rows[0]["attempt_state"] == "ready_for_review"
    assert rows[0]["task_id"] == reviewed["id"]


async def test_approving_without_a_reason_records_an_approve_row_with_an_empty_reason(
    tmp_path: Path,
) -> None:
    plane, _pcm, reviewed, _attempt_id = await _review_ready(tmp_path)
    plane.workspace_task_action(
        "personal",
        "complete",
        reviewed["id"],
        expected_revision=reviewed["revision"],
        actor="user",
    )
    assert [(row["kind"], row["reason"]) for row in _decisions(plane)] == [("approve", "")]


def test_a_reason_on_a_completion_with_no_review_ready_attempt_is_refused_and_writes_nothing(
    tmp_path: Path,
) -> None:
    plane, _pcm = _world(tmp_path)
    task = _create(plane, title="Plain task")
    with pytest.raises(ControlPlaneError) as excinfo:
        plane.workspace_task_action(
            "personal",
            "complete",
            task["id"],
            expected_revision=task["revision"],
            actor="user",
            reason="x",
        )
    assert excinfo.value.code == "invalid_action"
    assert _get_task(plane, task["id"])["status"] == "backlog"
    assert _decisions(plane) == []


def test_a_reason_on_a_non_complete_action_is_refused(tmp_path: Path) -> None:
    plane, _pcm = _world(tmp_path)
    task = _create(plane, title="Plain task")
    with pytest.raises(ControlPlaneError) as excinfo:
        plane.workspace_task_action(
            "personal",
            "move",
            task["id"],
            expected_revision=task["revision"],
            status="in_progress",
            actor="user",
            reason="x",
        )
    assert excinfo.value.code == "invalid_action"
    assert _get_task(plane, task["id"])["status"] == "backlog"


async def test_a_failed_approval_records_no_decision(tmp_path: Path) -> None:
    plane, _pcm, reviewed, attempt_id = await _review_ready(tmp_path)
    with pytest.raises(ControlPlaneError):
        plane.workspace_task_action(
            "personal",
            "complete",
            reviewed["id"],
            expected_revision=reviewed["revision"],
            status="done",
            project_id="nope-bogus",
            actor="user",
            reason="good as is",
        )
    assert _decisions(plane) == []
    assert _get_task(plane, reviewed["id"])["attempt_id"] == attempt_id


async def test_detaching_a_review_ready_attempt_records_a_reject_decision(
    tmp_path: Path,
) -> None:
    plane, _pcm, reviewed, attempt_id = await _review_ready(tmp_path)
    await _act(plane, attempt_id, "detach", reason="not a task")
    rows = _decisions(plane)
    assert len(rows) == 1
    assert rows[0]["kind"] == "reject"
    assert rows[0]["reason"] == "not a task"
    assert rows[0]["attempt_id"] == attempt_id
    assert rows[0]["attempt_state"] == "ready_for_review"
    assert rows[0]["task_id"] == reviewed["id"]
    assert (rows[0]["actor"], rows[0]["via"]) == ("user", "pwa")


async def test_detaching_a_review_ready_attempt_without_a_reason_still_records_a_reject_row(
    tmp_path: Path,
) -> None:
    plane, _pcm, _reviewed, attempt_id = await _review_ready(tmp_path)
    await _act(plane, attempt_id, "detach")
    assert [(row["kind"], row["reason"]) for row in _decisions(plane)] == [("reject", "")]


async def test_a_reason_on_detach_of_a_running_attempt_is_refused_before_it_stops(
    tmp_path: Path,
) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Still running")
    attempt_id = _delegate(plane, task)["attempt"]["attempt_id"]
    with pytest.raises(ControlPlaneError) as excinfo:
        await _act(plane, attempt_id, "detach", reason="x")
    assert excinfo.value.code == "invalid_action"
    assert _attempt_store(plane).get(attempt_id).state == "running"
    assert pcm.stop_awaited == 0
    assert _decisions(plane) == []


async def test_a_reason_on_stop_is_refused(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Still running")
    attempt_id = _delegate(plane, task)["attempt"]["attempt_id"]
    with pytest.raises(ControlPlaneError) as excinfo:
        await _act(plane, attempt_id, "stop", reason="x")
    assert excinfo.value.code == "invalid_action"
    assert _attempt_store(plane).get(attempt_id).state == "running"
    assert pcm.stop_awaited == 0
    assert _decisions(plane) == []


async def test_detaching_a_running_attempt_without_a_reason_records_no_decision(
    tmp_path: Path,
) -> None:
    plane, _pcm = _world(tmp_path)
    task = _create(plane, title="Still running")
    attempt_id = _delegate(plane, task)["attempt"]["attempt_id"]
    await _act(plane, attempt_id, "detach")
    assert _decisions(plane) == []


async def test_approving_with_a_stale_revision_records_nothing(tmp_path: Path) -> None:
    plane, _pcm, reviewed, attempt_id = await _review_ready(tmp_path)
    with pytest.raises(ControlPlaneError) as excinfo:
        plane.workspace_task_action(
            "personal",
            "complete",
            reviewed["id"],
            expected_revision="0" * 64,
            actor="user",
            reason="good as is",
        )
    assert excinfo.value.code == "task_revision_conflict"
    assert _decisions(plane) == []
    assert _get_task(plane, reviewed["id"])["attempt_id"] == attempt_id


async def test_agent_detach_of_a_review_ready_attempt_is_left_to_the_user(
    tmp_path: Path,
) -> None:
    plane, _pcm, _reviewed, attempt_id = await _review_ready(tmp_path)
    with pytest.raises(ControlPlaneError) as excinfo:
        await plane.task_attempt_action(_principal(), attempt_id, "detach")
    assert excinfo.value.code == "task_review_requires_user"
    assert _decisions(plane) == []


async def test_agent_completion_of_a_review_ready_task_records_no_approve_row(
    tmp_path: Path,
) -> None:
    plane, _pcm, reviewed, _attempt_id = await _review_ready(tmp_path)
    with pytest.raises(ControlPlaneError) as excinfo:
        plane.task_action(
            _principal(), "complete", reviewed["id"], expected_revision=reviewed["revision"]
        )
    assert excinfo.value.code == "task_completion_requires_user"
    assert _decisions(plane) == []


async def test_task_rules_are_quoted_when_present_and_skipped_when_absent(tmp_path: Path) -> None:
    plane, pcm = _world(tmp_path)
    _delegate(plane, _create(plane, title="Draft the first runbook", body="Steps, links and criteria one."))
    baseline = _starts(pcm)[0][1]
    assert "task-rules" not in baseline

    rules = plane.config.workspace_vault_root("personal") / "Workspace" / "Task-Rules.md"
    rules.write_text(
        "<!-- ciao:rules:start source=0123456789abcdef -->\n- **Drop** chores <!-- rule:chip:not mine verdict=drop -->\n<!-- ciao:rules:end -->\n",
        encoding="utf-8",
    )
    _delegate(plane, _create(plane, title="Draft the second runbook", body="Steps, links and criteria two."))
    prompt = _starts(pcm)[-1][1]
    assert "<task-rules>" in prompt and "- **Drop** chores" in prompt
    assert prompt.index("</task-board-task>") < prompt.index("<task-rules>")


async def test_agent_delegation_is_capped_at_the_callers_mode_not_the_workspace_override(
    tmp_path: Path,
) -> None:
    """A workspace permission-mode override never reaches a chat an agent creates.

    The agent's delegated chat (and a retry of it) take the caller's mode; the
    user/PWA path passes no mode and keeps the workspace default.
    """
    plane, pcm = _world(tmp_path)
    plane.config.workspaces["personal"].provider_overrides = {
        "claude": {"permission_mode": "bypass"}
    }
    pcm.chats["chat-agent"] = SimpleNamespace(
        chat_id="chat-agent", mode="normal", user_turn_count=1, user_turn_hops={}, user_turn_unattended={},
    )
    principal = _principal()
    created = plane.task_create(
        principal, title="Review the diff", body="Read the diff and report any defects."
    )["data"]

    outcome = plane.task_delegate(
        principal, created["id"], expected_revision=created["revision"]
    )
    assert outcome["data"]["created"] is True
    creates = [c for c in pcm.calls if c[0] == "create_chat"]
    assert creates[-1][2]["mode"] == "normal"

    await _end_turns(pcm)
    attempt_id = outcome["data"]["attempt"]["attempt_id"]
    await plane.task_attempt_action(principal, attempt_id, "stop")
    await plane.task_attempt_action(principal, attempt_id, "retry")
    creates = [c for c in pcm.calls if c[0] == "create_chat"]
    assert len(creates) == 2
    assert creates[-1][2]["mode"] == "normal"

    other = _create(plane, title="Second job")
    _delegate(plane, other)
    assert [c for c in pcm.calls if c[0] == "create_chat"][-1][2]["mode"] is None


async def test_the_delegated_chat_is_created_on_the_requested_runtime(
    tmp_path: Path,
) -> None:
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Pick a runtime")

    plane.workspace_task_delegate(
        "personal",
        task["id"],
        expected_revision=task["revision"],
        provider="claude",
        model="sonnet",
    )

    assert pcm.runtimes == [("claude", "sonnet")]


async def test_retry_keeps_the_provider_and_model_of_the_attempt_it_retries(
    tmp_path: Path,
) -> None:
    """One-click Retry re-delegates on the runtime the person confirmed.

    A retry with no runtime used to fall through to the workspace default: a
    different model nobody chose for this task, started without the confirmation
    the first delegation required.
    """
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Retry on the same runtime")
    first = _delegate(plane, task, provider="codex", model="gpt-5.5")
    await _act(plane, first["attempt"]["attempt_id"], "stop")

    retried = await _act(plane, first["attempt"]["attempt_id"], "retry")

    assert retried["created"] is True
    assert pcm.runtimes == [("codex", "gpt-5.5"), ("codex", "gpt-5.5")]
    # The retry is held to the same confirmation as the delegation it repeats.
    assert pcm.chats[retried["chat_id"]].helper["require_selected_model"] is True


async def test_retry_keeps_the_runtime_after_the_attempt_chat_is_deleted(
    tmp_path: Path,
) -> None:
    """Retry is the way on from a deleted chat, so the runtime lives on the attempt."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Retry after the chat is gone")
    first = _delegate(plane, task, provider="codex", model="gpt-5.5")
    await _act(plane, first["attempt"]["attempt_id"], "stop")
    del pcm.chats[first["chat_id"]]

    await _act(plane, first["attempt"]["attempt_id"], "retry")

    assert pcm.runtimes[-1] == ("codex", "gpt-5.5")


async def test_retry_of_a_default_runtime_attempt_keeps_the_resolved_runtime(
    tmp_path: Path,
) -> None:
    """An attempt delegated on the defaults ran on the provider/model its chat
    resolved; a retry repeats those rather than whatever the default is now."""
    plane, pcm = _world(tmp_path)
    pcm.default_runtime = ("claude", "opus")
    task = _create(plane, title="Retry the default runtime")
    first = _delegate(plane, task)
    await _act(plane, first["attempt"]["attempt_id"], "stop")
    pcm.default_runtime = ("codex", "gpt-5.5")

    await _act(plane, first["attempt"]["attempt_id"], "retry")

    assert pcm.runtimes == [(None, None), ("claude", "opus")]


async def test_retry_of_an_attempt_recorded_before_runtimes_reads_its_chat(
    tmp_path: Path,
) -> None:
    """A row written before attempts kept their runtime takes it from its chat."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Retry an older attempt")
    first = _delegate(plane, task, provider="codex", model="gpt-5.5")
    await _act(plane, first["attempt"]["attempt_id"], "stop")
    path = _attempt_store(plane).path
    document = json.loads(path.read_text(encoding="utf-8"))
    for entry in document["attempts"].values():
        entry.pop("provider")
        entry.pop("model")
    path.write_text(json.dumps(document), encoding="utf-8")

    await _act(plane, first["attempt"]["attempt_id"], "retry")

    assert pcm.runtimes[-1] == ("codex", "gpt-5.5")


async def test_retry_of_an_older_attempt_whose_chat_is_gone_uses_the_defaults(
    tmp_path: Path,
) -> None:
    """With neither a recorded runtime nor a chat to read it from, nothing says
    what the attempt ran on: the retry takes the workspace defaults, as any
    delegation without a choice does, and asks no confirmation of them."""
    plane, pcm = _world(tmp_path)
    task = _create(plane, title="Retry an older attempt with no chat")
    first = _delegate(plane, task, provider="codex", model="gpt-5.5")
    await _act(plane, first["attempt"]["attempt_id"], "stop")
    path = _attempt_store(plane).path
    document = json.loads(path.read_text(encoding="utf-8"))
    for entry in document["attempts"].values():
        entry.pop("provider")
        entry.pop("model")
    path.write_text(json.dumps(document), encoding="utf-8")
    del pcm.chats[first["chat_id"]]

    retried = await _act(plane, first["attempt"]["attempt_id"], "retry")

    assert pcm.runtimes[-1] == (None, None)
    assert not pcm.chats[retried["chat_id"]].helper.get("require_selected_model")
