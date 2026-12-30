from __future__ import annotations

import json
from types import SimpleNamespace

from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.web.routes_api import menubar_chats_endpoint


def _client(pcm=None, config=None) -> TestClient:
    if pcm is not None and not hasattr(pcm, "result_pending"):
        pcm.result_pending = lambda chat_id: False
    app = Starlette(routes=[Route("/api/menubar-chats", menubar_chats_endpoint, methods=["GET"])])
    app.state.project_chat_manager = pcm
    app.state.config = config
    return TestClient(app)


def test_menubar_chats_endpoint_without_manager_returns_empty() -> None:
    resp = _client(pcm=None).get("/api/menubar-chats")
    assert resp.status_code == 200
    assert resp.json() == {"chats": [], "attention_count": 0}


def test_progress_stays_working_until_the_final_reply() -> None:
    active = {"agent", "question"}
    chats = [
        SimpleNamespace(
            chat_id=cid, title=cid, project_id="p", archived=False,
            last_activity_at="2026-12-20", last_read_at="2026-12-19",
            pending_question="", pending_permission="approve" if cid == "question" else "",
            helper={},
        )
        for cid in ("agent", "question", "shell-only")
    ]
    client = _client(
        pcm=SimpleNamespace(
            list_chats=lambda: chats, result_pending=active.__contains__,
            get_project=lambda _: SimpleNamespace(name="Inbox", workspace="personal", kind=""),
        ),
        config=SimpleNamespace(workspaces={"personal": SimpleNamespace(color="cyan")}),
    )
    payload = client.get("/api/menubar-chats?widget=1").json()
    assert payload["attention_count"] == 2
    for rows in (payload["chats"], payload["widget_workspaces"][0]["chats"]):
        by_id = {row["chat_id"]: row for row in rows}
        assert by_id["agent"]["working"] and not by_id["agent"]["unread"]
        assert by_id["question"]["needs_input"] and not by_id["question"]["unread"]
        assert by_id["shell-only"]["unread"]
    active.remove("agent")
    settled = client.get("/api/menubar-chats").json()
    assert settled["attention_count"] == 3
    reply = next(row for row in settled["chats"] if row["chat_id"] == "agent")
    assert reply["unread"] and "working" not in reply


def test_widget_details_keep_projects_and_a_separate_page_for_each_workspace() -> None:
    workspaces = {
        "personal": SimpleNamespace(color="cyan"),
        "work": SimpleNamespace(color="emerald"),
        "empty": SimpleNamespace(color="pink"),
    }
    projects = {
        "p1": SimpleNamespace(workspace="personal", name="Writing", kind=""),
        "p2": SimpleNamespace(workspace="work", name="Release", kind=""),
    }
    chats = [
        SimpleNamespace(
            chat_id=f"chat-{index}", title=f"Title {index}", project_id=project_id,
            archived=False, last_activity_at=f"2026-12-0{index}", last_read_at="",
            pending_question="", pending_permission="", helper={},
        )
        for index, project_id in enumerate(("p2", "p1", "p1", "p1"), start=1)
    ]
    chats[-1].schedule_id = "system-memory-curation@personal"
    client = _client(
        pcm=SimpleNamespace(list_chats=lambda: chats, get_project=projects.get),
        config=SimpleNamespace(workspaces=workspaces),
    )
    tray = client.get("/api/menubar-chats").json()
    assert [row["chat_id"] for row in tray["chats"]] == ["chat-3", "chat-2", "chat-1"]
    assert tray["attention_count"] == 3
    payload = client.get("/api/menubar-chats?limit=1&widget=1").json()
    assert [row["chat_id"] for row in payload["chats"]] == ["chat-3"]
    assert payload["attention_count"] == 3
    slices = {item["name"]: item for item in payload["widget_workspaces"]}
    assert [row["chat_id"] for row in slices["personal"]["chats"]] == ["chat-3"]
    assert slices["work"]["color"] == "emerald"
    assert [(chat["chat_id"], chat["project_name"]) for chat in slices["work"]["chats"]] == [
        ("chat-1", "Release")
    ]
    assert slices["empty"]["chats"] == []
    assert "widget_workspaces" not in client.get("/api/menubar-chats").json()


def test_menubar_chats_endpoint_filters_sorts_and_flags() -> None:
    personal = SimpleNamespace(workspace="personal", kind="")
    work = SimpleNamespace(workspace="work", kind="")
    chats = [
        SimpleNamespace(
            chat_id="old",
            project_id="p-personal",
            title="Older",
            archived=False,
            last_activity_at="2026-07-01T00:00:00Z",
            last_read_at="2026-07-01T00:00:00Z",
            pending_question="",
            helper={},
        ),
        SimpleNamespace(
            chat_id="working",
            project_id="p-work",
            title="Needs eyes",
            archived=False,
            last_activity_at="2026-07-27T12:00:00Z",
            last_read_at="2026-07-27T11:00:00Z",
            pending_question="",
            helper={},
        ),
        SimpleNamespace(
            chat_id="blocked",
            project_id="p-personal",
            title="Waiting",
            archived=False,
            last_activity_at="2026-07-27T11:00:00Z",
            last_read_at="2026-07-27T11:30:00Z",
            pending_question=json.dumps({"questions": [{"id": "q1"}]}),
            helper={},
        ),
        SimpleNamespace(
            chat_id="archived",
            project_id="p-work",
            title="Gone",
            archived=True,
            last_activity_at="2026-07-28T00:00:00Z",
            last_read_at="",
            pending_question="",
            helper={},
        ),
        SimpleNamespace(
            chat_id="orphan",
            project_id="missing",
            title="Orphan",
            archived=False,
            last_activity_at="2026-07-29T00:00:00Z",
            last_read_at="",
            pending_question="",
            helper={},
        ),
    ]
    pcm = SimpleNamespace(
        list_chats=lambda: chats,
        get_project=lambda project_id: {
            "p-personal": personal,
            "p-work": work,
        }.get(project_id),
    )

    resp = _client(pcm=pcm).get("/api/menubar-chats?limit=10")

    assert resp.status_code == 200
    payload = resp.json()
    assert payload["attention_count"] == 2
    assert [row["chat_id"] for row in payload["chats"]] == ["working", "blocked", "old"]
    assert payload["chats"][0] == {
        "chat_id": "working",
        "title": "Needs eyes",
        "workspace": "work",
        "last_activity_at": "2026-07-27T12:00:00Z",
        "unread": True,
        "needs_input": False,
    }
    assert payload["chats"][1]["needs_input"] is True
    assert payload["chats"][1]["unread"] is False


def test_a_chat_needing_attention_is_never_truncated_out_of_the_list() -> None:
    # attention_count is counted over every non-archived chat while the list is
    # capped at `limit`. If a stale chat needing attention fell outside the cap,
    # the menu bar badge would show a count with no row explaining it.
    work = SimpleNamespace(workspace="work", kind="")
    chats = [
        SimpleNamespace(
            chat_id="stale-but-unread",
            project_id="p-work",
            title="Finished ages ago, never read",
            archived=False,
            last_activity_at="2026-01-01T00:00:00Z",
            last_read_at="2025-12-31T00:00:00Z",
            pending_question="",
            helper={},
        )
    ] + [
        SimpleNamespace(
            chat_id=f"recent-{index}",
            project_id="p-work",
            title=f"Recent {index}",
            archived=False,
            last_activity_at=f"2026-07-{index + 10:02d}T00:00:00Z",
            last_read_at=f"2026-07-{index + 10:02d}T00:00:00Z",
            pending_question="",
            helper={},
        )
        for index in range(12)
    ]
    pcm = SimpleNamespace(
        list_chats=lambda: chats,
        get_project=lambda project_id: work if project_id == "p-work" else None,
    )

    payload = _client(pcm=pcm).get("/api/menubar-chats?limit=5").json()

    assert payload["attention_count"] == 1
    ids = [row["chat_id"] for row in payload["chats"]]
    assert len(ids) == 5
    assert ids[0] == "stale-but-unread", ids
    # Recency order still holds among the chats that need nothing.
    assert ids[1:] == ["recent-11", "recent-10", "recent-9", "recent-8"], ids
    flagged = [row for row in payload["chats"] if row["unread"] or row["needs_input"]]
    assert len(flagged) == payload["attention_count"]


def test_a_pending_permission_flags_needs_input() -> None:
    work = SimpleNamespace(workspace="work", kind="")
    chats = [
        SimpleNamespace(
            chat_id="blocked-on-approval",
            project_id="p-work",
            title="Waiting on approval",
            archived=False,
            last_activity_at="2026-07-27T11:00:00Z",
            last_read_at="2026-07-27T11:30:00Z",
            pending_question="",
            pending_permission=json.dumps({
                "request_id": "req-1", "tool_name": "Bash", "message": "Approve use of Bash?",
            }),
            helper={},
        ),
    ]
    pcm = SimpleNamespace(
        list_chats=lambda: chats,
        get_project=lambda project_id: work if project_id == "p-work" else None,
    )

    payload = _client(pcm=pcm).get("/api/menubar-chats").json()

    assert payload["attention_count"] == 1
    assert payload["chats"][0]["needs_input"] is True


def test_memory_passes_are_excluded_before_count_and_limit() -> None:
    """The menu bar is a notification surface, so no pass is counted or listed.

    That includes a pass blocked on a question or approval, and a pass whose
    helper failed closed in a Memory project. The filter must run before the
    limit, or a newer pass would push an ordinary unread chat out of the rows
    while the bare count still pointed at something the list cannot show.
    """
    ordinary_project = SimpleNamespace(workspace="personal", kind="")
    memory_project = SimpleNamespace(workspace="personal", kind="memory")
    chats = [
        SimpleNamespace(
            chat_id="pass-declared",
            project_id="p-mem",
            title="Memory pass · Pricing rework",
            archived=False,
            last_activity_at="2026-07-29T00:00:00Z",
            last_read_at="",
            pending_question="",
            helper={"kind": "memory_pass"},
        ),
        SimpleNamespace(
            chat_id="pass-fallback",
            project_id="p-mem",
            title="Memory pass · Deck figures",
            archived=False,
            last_activity_at="2026-07-28T00:00:00Z",
            last_read_at="",
            pending_question="",
            helper={"kind": "legacy-memory-pass"},
        ),
        SimpleNamespace(
            chat_id="pass-blocked",
            project_id="p-mem",
            title="Memory pass · Needs approval",
            archived=False,
            last_activity_at="2026-07-27T00:00:00Z",
            last_read_at="",
            pending_question=json.dumps({"questions": [{"id": "q1"}]}),
            pending_permission=json.dumps({"request_id": "req-1"}),
            helper={"kind": "memory_pass"},
        ),
        SimpleNamespace(
            chat_id="ordinary",
            project_id="p-personal",
            title="Pricing rework",
            archived=False,
            last_activity_at="2026-07-26T00:00:00Z",
            last_read_at="",
            pending_question="",
            helper={},
        ),
    ]
    pcm = SimpleNamespace(
        list_chats=lambda: chats,
        get_project=lambda project_id: {
            "p-personal": ordinary_project,
            "p-mem": memory_project,
        }.get(project_id),
    )

    payload = _client(pcm=pcm).get("/api/menubar-chats?limit=1").json()

    assert payload["attention_count"] == 1
    assert [row["chat_id"] for row in payload["chats"]] == ["ordinary"]
    assert payload["chats"][0]["unread"] is True


def test_an_ordinary_chat_named_memory_is_still_listed() -> None:
    """A user project may be called Memory; only its kind marks a pass."""
    ordinary_project = SimpleNamespace(workspace="personal", kind="")
    chats = [
        SimpleNamespace(
            chat_id="c-mem",
            project_id="p-user-memory",
            title="Memory pass · my own notes",
            archived=False,
            last_activity_at="2026-07-27T11:00:00Z",
            last_read_at="",
            pending_question="",
            helper={},
        ),
    ]
    pcm = SimpleNamespace(
        list_chats=lambda: chats,
        get_project=lambda project_id: ordinary_project if project_id == "p-user-memory" else None,
    )

    payload = _client(pcm=pcm).get("/api/menubar-chats").json()

    assert payload["attention_count"] == 1
    assert [row["chat_id"] for row in payload["chats"]] == ["c-mem"]
