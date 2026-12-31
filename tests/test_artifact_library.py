"""Published artifacts across the HTTP, chat and automation boundaries."""
from dataclasses import replace

import pytest
from starlette.applications import Starlette
from starlette.testclient import TestClient

from ciao.artifacts import ArtifactStore
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.schedules import ScheduleManager, ScheduleStore
from ciao.sessions import StateStore
from ciao.transcripts import TranscriptStore
from ciao.web.app import create_app
from ciao.web.project_chats import ProjectChatManager


def manager(config):
    root = config.workspace_root
    runtime = config.state_path.parent
    return ProjectChatManager(
        config, state_store=StateStore(config.state_path, root, config.media_root),
        transcript_store=TranscriptStore(runtime, root / "transcripts"),
        path=runtime / "web_projects.json",
    )


@pytest.fixture
def library(tmp_path):
    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    config = CiaoConfig(
        pwa_auth_token="test-token", workspace_root=tmp_path, state_path=runtime / "state.json",
        media_root=runtime / "media",
        workspaces={name: WorkspaceConfig(name=name, vault_root=f"{name}/vault")
                    for name in ("studio", "other")},
    )
    for name in config.workspace_names():
        config.workspace_vault_root(name).mkdir(parents=True)
    pcm = manager(config)
    schedules = ScheduleStore(runtime)
    app = Starlette(routes=[r for r in create_app(config).routes
                            if r.path.startswith("/api/artifacts") or r.path in {
                                "/api/schedules", "/api/workspace-html", "/api/chats/{chat_id}",
                            }])
    app.state.config = config
    app.state.project_chat_manager = pcm
    app.state.schedule_manager = ScheduleManager(schedules)
    with TestClient(app) as client:
        yield client, pcm, schedules, config


def create(client, **kwargs):
    result = client.post("/api/artifacts", json={"workspace": "studio", "title": "Report", **kwargs})
    assert result.status_code == 201, result.text
    return result.json()


WS = "?workspace=studio"


def test_weekly_automation_appears_on_dashboard(library):
    client, _, _, _ = library
    item = create(client)
    body = {
        "workspace": "studio", "artifact_id": item["id"], "prompt": "Refresh last week",
        "frequency": "weekly", "days_of_week": ["mon"], "time": "08:00",
        "timezone": "Europe/Zurich", "title": "Monday report",
    }
    result = client.post("/api/schedules", json=body)
    assert result.is_success, result.text
    record = client.get("/api/artifacts/" + item["id"] + WS).json()
    assert record["updated_at"] == item["updated_at"]
    schedule, = record["schedules"]
    assert schedule["name"] == "Monday report"
    assert schedule["enabled"] and schedule["next_run"]
    assert not schedule["last_checked"]
    assert client.get("/api/schedules").json()[0]["artifact_id"] == item["id"]
    assert client.post("/api/schedules", json={**body, "workspace": "other"}).status_code == 400


def test_import_preview_and_restore(library):
    client, _, _, config = library
    vault = config.workspace_vault_root("studio")
    source = vault / "report.html"
    source.write_text("<main>First</main><script>doWork()</script>")
    item = create(client, path="studio/vault/report.html")
    assert (config.workspace_root / item["folder"] / "index.html").is_file()
    url = "/api/artifacts/" + item["id"]
    source.unlink()
    view = client.get(url + "/preview" + WS)
    assert "First" in view.text
    assert "data-ciao-artifact-bridge" in view.text
    assert "sandbox allow-scripts" in view.headers["content-security-policy"]
    card = client.get(url + "/preview" + WS + "&thumbnail=1")
    assert "data-ciao-artifact-bridge" not in card.text
    assert "script-src 'none'" in card.headers["content-security-policy"]
    assert "allow-scripts" not in card.headers["content-security-policy"]
    assert client.get(url + "?workspace=other").status_code == 404
    assert client.get(url + "/preview?workspace=other").status_code == 404
    assert client.get("/api/artifacts?workspace=other").json()["artifacts"] == []
    store = ArtifactStore(vault)
    head = store.publish(item["id"], html="<p>Second</p>", expected_revision=item["revision"], summary="New")
    assert "Second" in client.get(url + "/preview" + WS).text
    history = client.get(url + "/history" + WS).json()["history"]
    assert item["revision"] in {row["revision"] for row in history}
    restore = {"revision": item["revision"], "expected_revision": item["revision"]}
    assert client.post(url + "/restore" + WS, json=restore).status_code == 409
    restore["expected_revision"] = head["revision"]
    assert client.post(url + "/restore" + WS, json=restore).is_success
    assert "First" in client.get(url + "/preview" + WS).text


def test_reject_cross_workspace_sources_and_metadata(library):
    client, pcm, _, config = library
    external = config.workspace_vault_root("other") / "elsewhere.html"
    external.write_text("private")
    (config.agent_root("studio") / "bad.html").symlink_to(external)
    for values in [
        {"path": str(external)}, {"path": "bad.html"}, {"path": "studio/../other/vault/elsewhere.html"},
        {"project_id": pcm.find_project("General", "other").project_id},
        {"origin_chat_id": pcm.create_chat(pcm.find_project("General", "other").project_id).chat_id},
        {"saved": "false"}, {"workspace": "missing"}, {"archived": True},
    ]:
        assert client.post("/api/artifacts", json={
            "workspace": "studio", "title": "Unsafe", **values,
        }).status_code == 400
    assert client.get("/api/artifacts" + WS).json() == {"artifacts": []}


def test_import_matches_viewer_and_script_only_home_preview(library):
    client, _, _, config = library
    page = config.workspace_vault_root("studio") / "forecast.html"
    page.write_text('<title>Forecast</title><div id="app"></div><script>startApp()</script>')
    missing = page.parent / "moved" / page.name
    assert client.post("/api/artifacts", json={
        "workspace": "studio", "title": "Missing", "path": str(missing),
    }).status_code == 400
    item = create(client, path="forecast.html", title="Forecast <monthly>")
    url = "/api/artifacts/" + item["id"] + "/preview" + WS
    assert "startApp()" in client.get(url).text
    card = client.get(url + "&thumbnail=1")
    assert "Forecast &lt;monthly&gt;" in card.text
    assert "startApp()" not in card.text


def test_imports_share_source_chat_and_client_selects_pin(library):
    client, pcm, _, config = library
    project = pcm.create_project("Growth", "studio")
    origin = pcm.create_chat(project.project_id, title="Source")
    source = config.workspace_vault_root("studio") / "report.html"
    source.write_text("<main>Report</main>")
    pcm.set_chat_pin(origin.chat_id, str(source), expected_revision=0)
    first, second = [
        create(client, path=str(source), origin_chat_id=origin.chat_id, project_id=pid)
        for pid in (project.project_id, "")
    ]
    chat_url = "/api/chats/" + origin.chat_id
    for revision, item in enumerate((first, second, first), start=1):
        url = "/api/artifacts/" + item["id"]
        path = (config.workspace_root / item["folder"] / "index.html").resolve().as_posix()
        assert item["chat_id"] == origin.chat_id
        before = origin.pinned_file_path
        assert client.post(url + "/chat" + WS).json() == {"chat_id": origin.chat_id, "path": path}
        assert origin.pinned_file_path == before and origin.pin_revision == revision
        pin = {"pin": {"path": path, "expected_revision": revision}}
        assert client.patch(chat_url, json=pin).is_success
        assert client.patch(chat_url, json=pin).status_code == 409
        assert manager(config).get_chat(origin.chat_id).pinned_file_path == path
    assert pcm.list_chats() == [origin]
    assert client.patch(url + WS, json={"title": "Renamed"}).is_success
    assert client.patch(url + WS, json={"archived": True}).is_success
    assert not manager(config).get_chat(origin.chat_id).pinned_file_path
    assert origin.pin_revision == 5
    assert client.post(url + "/chat" + WS).status_code == 409
    assert client.patch(url + WS, json={"archived": False}).is_success
    assert client.post(url + "/chat" + WS).json()["chat_id"] == origin.chat_id
    assert client.patch(url + WS, json={"archived": True}).is_success
    # Simulate a stale active pin persisted by an older archive.
    pcm.set_chat_pin(origin.chat_id, path, expected_revision=5)
    assert client.delete(url + WS + "&confirm=" + first["id"]).is_success
    persisted = manager(config).get_chat(origin.chat_id)
    assert not persisted.pinned_file_path and persisted.pin_revision == 7
    assert persisted.title == "Source" and persisted.project_id == project.project_id
    assert not persisted.archived and not persisted.artifact_id


@pytest.mark.parametrize("operation", ["archive", "delete"])
@pytest.mark.parametrize("selection", ["entry", "other", "race", "reselect", "failure"])
def test_source_pin_cleanup(library, monkeypatch, operation, selection):
    client, pcm, _, config = library
    project = pcm.find_project("General", "studio")
    origin = pcm.create_chat(project.project_id)
    other = pcm.create_chat(project.project_id)
    source = config.workspace_vault_root("studio") / "report.html"
    source.write_text("<main>Report</main>")
    item = create(client, path=str(source), origin_chat_id=origin.chat_id)
    url = "/api/artifacts/" + item["id"] + WS
    if operation == "delete":
        item = client.patch(url, json={"archived": True}).json()
    entry = (config.workspace_root / item["folder"] / "index.html").resolve().as_posix()
    unrelated = source.resolve().as_posix()
    initial = unrelated if selection == "other" else entry
    pcm.set_chat_pin(origin.chat_id, initial, expected_revision=0)
    pcm.set_chat_pin(other.chat_id, entry, expected_revision=0)

    if selection in ("race", "reselect", "failure"):
        method = "delete" if operation == "delete" else "update"
        original = getattr(ArtifactStore, method)

        def interleave(store, *args, **kwargs):
            if selection == "failure":
                raise OSError("storage unavailable")
            pcm.set_chat_pin(origin.chat_id, unrelated, expected_revision=1)
            if selection == "reselect":
                pcm.set_chat_pin(origin.chat_id, entry, expected_revision=2)
            return original(store, *args, **kwargs)

        monkeypatch.setattr(ArtifactStore, method, interleave)

    response = (client.delete(url + "&confirm=" + item["id"]) if operation == "delete"
                else client.patch(url, json={"archived": True}))
    if selection == "failure":
        assert response.status_code == (500 if operation == "delete" else 409)
    else:
        assert response.is_success, response.text
    persisted = manager(config)
    chat = persisted.get_chat(origin.chat_id)
    assert (chat.pinned_file_path, chat.pin_revision) == {
        "entry": ("", 2), "other": (unrelated, 1), "race": (unrelated, 2), "reselect": (entry, 3),
        "failure": (entry, 1),
    }[selection]
    assert persisted.get_chat(other.chat_id).pinned_file_path == entry


@pytest.mark.parametrize("reason", ["archived", "missing", "moved", "nonlocal"])
def test_unavailable_origin_falls_back_to_stable_dedicated_chat(library, monkeypatch, reason):
    client, pcm, _, config = library
    origin = pcm.create_chat(pcm.find_project("General", "studio").project_id)
    source = config.workspace_vault_root("studio") / "report.html"
    source.write_text("<main>Report</main>")
    item = create(client, path=str(source), origin_chat_id=origin.chat_id)
    url = "/api/artifacts/" + item["id"]
    with monkeypatch.context() as patch:
        if reason == "archived":
            patch.setattr(origin, "archived", True)
        elif reason == "missing":
            patch.delitem(pcm._chats, origin.chat_id)
        elif reason == "moved":
            patch.setattr(origin, "project_id", pcm.find_project("General", "other").project_id)
        else:
            patch.setattr(pcm, "is_session_local", lambda chat: False)
        opened = client.post(url + "/chat" + WS).json()
        dedicated = pcm.get_chat(opened["chat_id"])
        assert dedicated.chat_id != origin.chat_id and dedicated.artifact_id == item["id"]
        assert dedicated.project_id == pcm.find_project("General", "studio").project_id
    assert client.post(url + "/chat" + WS).json() == opened
    assert not origin.artifact_id and not origin.pinned_file_path


def test_archive_dedicated_chat_and_restore_schedules(library):
    client, pcm, schedules, config = library
    project = pcm.create_project("Growth", "studio")
    origin = pcm.create_chat(project.project_id, title="Source")
    item = create(client, origin_chat_id=origin.chat_id, project_id=project.project_id)
    url = "/api/artifacts/" + item["id"]
    discussion = client.post(url + "/chat" + WS).json()["chat_id"]
    assert discussion != origin.chat_id
    assert client.post(url + "/chat" + WS).json()["chat_id"] == discussion
    assert manager(config).get_chat(discussion).artifact_id == item["id"]
    assert item["id"] in pcm._build_prompt_prefix(pcm.get_chat(discussion))
    entries = [schedules.create(
        daily_time_utc="08:00", days_of_week=["mon"], prompt="Refresh", model="", chat_id=0,
        workspace="studio", artifact_id=item["id"],
    ) for _ in range(2)]
    schedules.replace(replace(entries[1], enabled=False))
    assert client.patch(url + WS, json={"project_id": ""}).status_code == 409
    assert client.patch(url + WS, json={"saved": False}).is_success
    assert schedules.get(entries[0].schedule_id).enabled
    assert client.patch(url + WS, json={"saved": True}).json()["saved"]
    assert client.delete(url + WS + "&confirm=" + item["id"]).status_code == 409
    archived = client.patch(url + WS, json={"archived": True})
    assert archived.is_success, archived.text
    assert archived.json()["archived"]
    assert not archived.json()["saved"]
    assert not pcm.get_chat(origin.chat_id).archived
    assert pcm.get_chat(discussion).archived
    assert all(not schedules.get(entry.schedule_id).enabled for entry in entries)
    assert client.post(url + "/chat" + WS).status_code == 409
    assert client.delete(url + WS + "&confirm=" + item["id"]).status_code == 409
    restored = client.patch(url + WS, json={"archived": False, "resume_schedules": True})
    assert restored.is_success and not restored.json()["saved"]
    assert schedules.get(entries[0].schedule_id).enabled
    assert not schedules.get(entries[1].schedule_id).enabled
    assert client.post(url + "/chat" + WS).json()["chat_id"] != discussion
    assert client.patch(url + WS, json={"archived": True}).is_success
    assert client.patch(url + WS, json={"archived": False}).is_success
    assert all(not schedules.get(entry.schedule_id).enabled for entry in entries)


def test_standalone_chat_and_confirmed_removal(library):
    client, pcm, _, _ = library
    item = create(client)
    url = "/api/artifacts/" + item["id"]
    chat = pcm.get_chat(client.post(url + "/chat" + WS).json()["chat_id"])
    assert chat.project_id == pcm.find_project("General", "studio").project_id
    assert client.patch(url + WS, json={"archived": True}).is_success
    assert client.delete(url + WS).status_code == 409
    assert client.delete(url + WS + "&confirm=" + item["id"]).is_success
    assert client.get(url + WS).status_code == 404


def test_regular_chat_pin_loads_managed_data_and_comments(library):
    client, pcm, _, config = library
    item = create(client)
    store = ArtifactStore(config.workspace_vault_root("studio"))
    store.publish(item["id"], data={"trials": 24}, expected_revision=item["revision"])
    url = "/api/artifacts/" + item["id"]
    opened = client.post(url + "/chat" + WS).json()
    chat = pcm.get_chat(opened["chat_id"])
    expected = (config.workspace_root / item["folder"] / "index.html").resolve().as_posix()
    assert chat.pinned_file_path == opened["path"] == expected
    assert chat.pin_revision == 1
    response = client.get("/api/workspace-html", params={"path": expected})
    assert response.is_success
    assert 'id="artifact-data"' in response.text and '"trials": 24' in response.text
    assert "data-ciao-artifact-bridge" in response.text
    template = response.headers["X-Artifact-Template"]
    assert len(template) == 64
    assert f'data-template="{template}"' in response.text
    assert "connect-src 'none'" in response.headers["content-security-policy"]
    pcm._apply_pin(chat, "", manual=True)
    assert client.post(url + "/chat" + WS).json() == opened
    assert not chat.pinned_file_path
    create(client, title="Unrelated")
    assert client.patch(url + WS, json={"archived": True}).is_success
    assert client.get("/api/workspace-html", params={"path": expected}).status_code == 404


def test_run_chats_follow_original_artifact_when_schedule_changes(library, monkeypatch):
    client, pcm, schedules, _ = library
    original, later = create(client), create(client)
    project = pcm.find_project("General", "studio")
    run = pcm.create_chat(project.project_id, title="Earlier run")
    schedule = schedules.create(
        daily_time_utc="08:00", days_of_week=["mon"], prompt="Refresh", model="", chat_id=0,
        workspace="studio", artifact_id=later["id"],
    )
    run.schedule_id = schedule.schedule_id
    run.schedule_artifact_id = original["id"]
    archive = {"archived": True}
    assert client.patch("/api/artifacts/" + later["id"] + WS, json=archive).is_success
    assert not run.archived
    schedules.delete(schedule.schedule_id)
    url = "/api/artifacts/" + original["id"] + WS
    with monkeypatch.context() as patch:
        patch.setattr(pcm, "workspace_busy_chat_ids", lambda _: [run.chat_id])
        assert client.patch(url, json=archive).status_code == 409
    assert not run.archived
    assert client.patch(url, json=archive).is_success
    assert run.archived


def test_archive_retry_keeps_original_pause_state(library, monkeypatch):
    client, _, schedules, _ = library
    item = create(client)
    url = "/api/artifacts/" + item["id"]
    entry = schedules.create(
        daily_time_utc="08:00", days_of_week=["mon"], prompt="Refresh", model="", chat_id=0,
        workspace="studio", artifact_id=item["id"],
    )

    def unavailable(*args, **kwargs):
        raise OSError("Storage unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(ArtifactStore, "update", unavailable)
        assert client.patch(url + WS, json={"archived": True}).status_code == 409
    assert not schedules.get(entry.schedule_id).enabled
    assert client.patch(url + WS, json={"archived": True}).is_success
    restore = {"archived": False, "resume_schedules": True}
    with monkeypatch.context() as patch:
        patch.setattr(ScheduleManager, "resume_artifact", unavailable)
        assert client.patch(url + WS, json=restore).status_code == 409
    assert client.get(url + WS).json()["archived"]
    assert client.patch(url + WS, json=restore).is_success
    assert schedules.get(entry.schedule_id).enabled
