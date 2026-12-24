"""Persisted workspace names adopt the registered spelling on load.

Older builds lowercased workspace names, and an install that predates its
registry seeded rows under the fallback ``personal``. With the workspace
registered as ``Personal`` those rows named a workspace that no longer exists:
the PWA grouped them as a separate "Personal" workspace, beside the real one,
and its General never merged with the registered workspace's General.
"""

from __future__ import annotations

import json
from pathlib import Path

from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.schedules import ScheduleStore
from ciao.sessions import StateStore
from ciao.transcripts import TranscriptStore
from ciao.web.project_chats import ProjectChatManager

WORKSPACES = ("work", "Personal")


def _config(tmp_path: Path) -> CiaoConfig:
    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    return CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=tmp_path,
        state_path=runtime / "state.json",
        media_root=runtime / "media",
        workspaces={
            name: WorkspaceConfig(name=name, vault_root=f"memory-vault/{name}")
            for name in WORKSPACES
        },
    )


def _manager(tmp_path: Path, *, schedules: ScheduleStore | None = None) -> ProjectChatManager:
    config = _config(tmp_path)
    runtime = tmp_path / ".runtime"
    return ProjectChatManager(
        config,
        state_store=StateStore(config.state_path, tmp_path, config.media_root),
        transcript_store=TranscriptStore(runtime, tmp_path / "transcripts"),
        path=runtime / "web_projects.json",
        schedule_store=schedules,
    )


def _project(name: str, workspace: str, created_at: str, vault_folder: str = "") -> dict:
    return {
        "name": name,
        "workspace": workspace,
        "context": "",
        "created_at": created_at,
        "order": 0,
        "vault_folder": vault_folder,
        "vault_folder_only": False,
        "kind": "",
    }


def _chat(project_id: str) -> dict:
    return {"project_id": project_id, "title": "Chat", "created_at": "2026-07-09T00:00:00Z"}


def _seed(tmp_path: Path, projects: dict, chats: dict) -> None:
    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    (runtime / "web_projects.json").write_text(
        json.dumps({"version": 1, "projects": projects, "chats": chats}), encoding="utf-8"
    )


def _persisted(tmp_path: Path) -> dict:
    return json.loads((tmp_path / ".runtime" / "web_projects.json").read_text(encoding="utf-8"))


def _her_install(tmp_path: Path) -> None:
    """The reported layout: a July General filed under lowercase ``personal``."""
    (tmp_path / "memory-vault" / "Personal" / "projects" / "active" / "trip").mkdir(parents=True)
    _seed(
        tmp_path,
        projects={
            "proj-workgen": _project("General", "work", "2026-07-08T10:00:00Z", "general"),
            "proj-stalegen": _project("General", "personal", "2026-07-08T10:00:00Z", "general"),
            "proj-realgen": _project("General", "Personal", "2026-09-01T10:00:00Z", "general"),
            "proj-staletrip": _project("trip", "personal", "2026-07-10T10:00:00Z", "trip"),
            "proj-realtrip": _project("trip", "Personal", "2026-09-02T10:00:00Z", "trip"),
            "proj-staleideas": _project("Ideas", "personal", "2026-07-11T10:00:00Z"),
            "proj-ghost": _project("Ghost", "elsewhere", "2026-07-12T10:00:00Z"),
        },
        chats={
            **{f"chat-july-{n}": _chat("proj-stalegen") for n in range(4)},
            "chat-real": _chat("proj-realgen"),
            "chat-oldtrip": _chat("proj-staletrip"),
            "chat-idea": _chat("proj-staleideas"),
            "chat-ghost": _chat("proj-ghost"),
        },
    )


def test_a_lowercase_general_merges_into_the_registered_workspaces_general(tmp_path: Path) -> None:
    _her_install(tmp_path)

    pcm = _manager(tmp_path)

    generals = [p for p in pcm._projects.values() if p.name == "General"]
    assert sorted((p.workspace, p.project_id) for p in generals) == [
        ("Personal", "proj-realgen"),
        ("work", "proj-workgen"),
    ]
    for n in range(4):
        assert pcm._chats[f"chat-july-{n}"].project_id == "proj-realgen"
    assert pcm._chats["chat-real"].project_id == "proj-realgen"
    persisted = _persisted(tmp_path)
    assert "proj-stalegen" not in persisted["projects"]
    assert persisted["chats"]["chat-july-0"]["project_id"] == "proj-realgen"


def test_a_lowercase_vault_project_merges_into_the_registered_one(tmp_path: Path) -> None:
    _her_install(tmp_path)

    pcm = _manager(tmp_path)

    assert "proj-staletrip" not in pcm._projects
    assert pcm._projects["proj-realtrip"].workspace == "Personal"
    assert pcm._chats["chat-oldtrip"].project_id == "proj-realtrip"


def test_a_lowercase_project_without_a_twin_is_renamed_in_place(tmp_path: Path) -> None:
    _her_install(tmp_path)

    pcm = _manager(tmp_path)

    assert pcm._projects["proj-staleideas"].workspace == "Personal"
    assert pcm._chats["chat-idea"].project_id == "proj-staleideas"
    assert _persisted(tmp_path)["projects"]["proj-staleideas"]["workspace"] == "Personal"


def test_no_workspace_is_left_under_an_unregistered_case_variant_and_no_chat_is_lost(
    tmp_path: Path,
) -> None:
    _her_install(tmp_path)

    pcm = _manager(tmp_path)

    workspaces = {p.workspace for p in pcm._projects.values()}
    assert "personal" not in workspaces
    # A name that matches nothing, even ignoring case, is left as it was.
    assert pcm._projects["proj-ghost"].workspace == "elsewhere"
    assert pcm._chats["chat-ghost"].project_id == "proj-ghost"
    assert len(pcm._chats) == 8
    assert all(chat.project_id in pcm._projects for chat in pcm._chats.values())


def test_a_lone_lowercase_general_becomes_the_registered_general(tmp_path: Path) -> None:
    _seed(
        tmp_path,
        projects={
            "proj-workgen": _project("General", "work", "2026-07-08T10:00:00Z", "general"),
            "proj-stalegen": _project("General", "personal", "2026-07-08T10:00:00Z", "general"),
        },
        chats={"chat-july": _chat("proj-stalegen")},
    )

    pcm = _manager(tmp_path)

    personal = [p for p in pcm._projects.values() if p.workspace == "Personal" and p.name == "General"]
    assert [p.project_id for p in personal] == ["proj-stalegen"]
    assert pcm._chats["chat-july"].project_id == "proj-stalegen"


def test_normalisation_is_idempotent(tmp_path: Path) -> None:
    _her_install(tmp_path)
    _manager(tmp_path)
    first = _persisted(tmp_path)

    _manager(tmp_path)

    assert _persisted(tmp_path)["projects"] == first["projects"]


def test_schedules_adopt_the_registered_spelling_and_follow_merged_projects(tmp_path: Path) -> None:
    _her_install(tmp_path)
    runtime = tmp_path / ".runtime"
    (runtime / "schedules.json").write_text(json.dumps({"schedules": [
        {
            "schedule_id": "sched-old", "daily_time_utc": "08:00", "prompt": "p", "chat_id": 0,
            "created_at": "2026-07-09T00:00:00Z", "workspace": "personal",
            "web_project_id": "proj-stalegen",
        },
        {
            "schedule_id": "sched-ghost", "daily_time_utc": "08:00", "prompt": "p", "chat_id": 0,
            "created_at": "2026-07-09T00:00:00Z", "workspace": "elsewhere",
        },
    ]}), encoding="utf-8")
    (runtime / "system_schedules_state.json").write_text(json.dumps({"schedules": {
        "system-memory-curation@personal": {"enabled": False, "workspace": "personal"},
        "system-workspace-care@personal": {"enabled": False},
        "system-workspace-care@Personal": {"enabled": True},
    }}), encoding="utf-8")
    store = ScheduleStore(runtime, include_system=True, workspace_names=lambda: list(WORKSPACES))

    _manager(tmp_path, schedules=store)

    rows = {r["schedule_id"]: r for r in json.loads((runtime / "schedules.json").read_text())["schedules"]}
    assert rows["sched-old"]["workspace"] == "Personal"
    assert rows["sched-old"]["web_project_id"] == "proj-realgen"
    assert rows["sched-ghost"]["workspace"] == "elsewhere"
    state = json.loads((runtime / "system_schedules_state.json").read_text())["schedules"]
    assert "system-memory-curation@personal" not in state
    assert state["system-memory-curation@Personal"]["enabled"] is False
    assert state["system-memory-curation@Personal"]["workspace"] == "Personal"
    # The registered row is the one in use; the stale twin does not overwrite it.
    assert "system-workspace-care@personal" not in state
    assert state["system-workspace-care@Personal"]["enabled"] is True


def test_schedule_store_normalisation_writes_nothing_when_clean(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    store = ScheduleStore(runtime)

    assert store.adopt_registered_workspace_spelling(WORKSPACES) == 0
    assert not (runtime / "schedules.json").exists()
    assert not (runtime / "system_schedules_state.json").exists()
