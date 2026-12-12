"""Name-only updates through the managed project operation."""

import pytest

from ciao.agent_surface import AgentDispatcher

from .test_managed_chat_tools import _call, _session, _world


@pytest.fixture
def rename_project(tmp_path, monkeypatch):
    world = _world(tmp_path, monkeypatch)
    service = world.pcm._mcp_service
    token = service.attachment_for_chat(world.caller, world.caller_project).bearer
    assert service.registry.mark_discovered(token)
    dispatcher = AgentDispatcher(service)

    async def rename(**fields):
        _, result = await dispatcher.dispatch(token, "project", {"action": "update", **fields})
        return result

    return world, rename, lambda: service.registry.begin_execution(token, unattended=False)


async def test_rename_changes_only_display_name(tmp_path, monkeypatch):
    world = _world(tmp_path, monkeypatch)
    project = world.project
    folder = project.vault_folder
    async with _session(world) as session:
        result = await _call(session, "project", {
            "action": "update", "project_id": project.project_id, "name": "  Jugon  ",
        })
        assert result["ok"], result
        saved = await _call(session, "project", {"action": "get", "project_id": "Jugon"})
        assert saved["data"]["project_id"] == project.project_id
        assert project.name == "Jugon"
        assert project.vault_folder == folder
        assert world.caller_project.name == "Home"
        assert (await _call(session, "project", {"action": "update", "name": "Current"}))["ok"]
    assert world.caller_project.name == "Current"


async def test_rename_requires_live_writable_execution_and_local_project(rename_project):
    world, rename, begin = rename_project
    assert (await rename(name="Blocked"))["error"]["code"] == "execution_unverified"
    assert begin()
    foreign = await rename(project_id=world.foreign_project.project_id, name="Blocked")
    assert foreign["error"]["code"] == "project_not_found"
    assert world.foreign_project.name == "Elsewhere"
    assert (await rename(name="../escape"))["error"]["code"] == "invalid_name"
    world.caller.mode = "plan"
    assert (await rename(name="Blocked"))["error"]["code"] == "plan_mode_read_only"
    assert world.caller_project.name == "Home"


async def test_rename_cannot_authorize_other_project_writes(rename_project):
    world, rename, begin = rename_project
    assert begin()
    for fields in ({"context": "new"}, {"vault_folder": ""}, {"repo_path": ""}, {"repo_path": "/repo"}):
        result = await rename(name="Blocked", **fields)
        assert result["error"]["code"] == "managed_write_forbidden", fields
    assert world.caller_project.name == "Home"


@pytest.mark.parametrize("reserved", ["General", "Automations", "Claude Code CLI"])
async def test_managed_project_names_cannot_trigger_startup_migrations(tmp_path, monkeypatch, reserved):
    world = _world(tmp_path, monkeypatch)
    async with _session(world) as session:
        for action in ("create", "update"):
            refused = await _call(session, "project", {"action": action, "name": f" {reserved} "})
            assert refused["error"]["code"] == "invalid_name"
    assert world.caller_project.name == "Home"


async def test_rename_preserves_engine_owned_projects(rename_project):
    world, rename, begin = rename_project
    assert begin()
    for name, kind in (("General", ""), ("Memory", "memory")):
        world.caller_project.name = name
        world.caller_project.kind = kind
        assert (await rename(name="New"))["error"]["code"] == "managed_write_forbidden"
        assert world.caller_project.name == name
