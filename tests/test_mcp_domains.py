"""Public discovery and dispatch must agree without exposing internal operation names."""
from types import SimpleNamespace

import pytest
from jsonschema import Draft202012Validator

from ciao.mcp_server import CiaoMcpService


@pytest.fixture
def service(tmp_path):
    return CiaoMcpService(SimpleNamespace(state_path=tmp_path / "state"))


def test_catalog_covers_every_operation_and_advertises_conservative_hints(service):
    from ciao.mcp_domains import domain_tools, resolve_call

    tools = {tool.name: tool for tool in domain_tools(service)}
    assert set(tools) == {
        "chat", "task", "project", "schedule", "loop", "webhook", "memory",
        "vault", "artifact", "context", "request_action", "request_input", "file_surface",
    }
    covered = set()
    for name, tool in tools.items():
        schema = tool.input_schema
        Draft202012Validator.check_schema(schema)
        if name in ("request_input", "file_surface"):
            covered.add(name)
            continue
        assert schema["required"] == ["action"]
        assert schema["additionalProperties"] is False
        for action in schema["properties"]["action"]["enum"]:
            op, _ = resolve_call(service, name, {"action": action})
            covered.add(op)
    assert covered == set(service.operation_table)
    assert "follow_up():" in tools["chat"].description
    assert tools["context"].annotations.read_only_hint
    assert not tools["task"].annotations.read_only_hint
    assert tools["task"].annotations.destructive_hint
    assert tools["request_action"].meta == {"anthropic/alwaysLoad": True}


def test_discovery_scopes_revision_fields_to_existing_records(service):
    from ciao.mcp_domains import domain_tools

    tools = {t.name: t for t in domain_tools(service)}
    for domain in ("task", "webhook"):
        fields = tools[domain].input_schema["properties"]
        guidance = fields["expected_revision"]["description"]
        assert "update" in guidance and "delete" in guidance
        assert "create" not in guidance and "list" not in guidance
    assert "default" not in tools["task"].input_schema["properties"]["body"]
    assert "expected_revision" not in tools["task"].description.split("create(")[1].split(")")[0]


def test_routes_preserve_nested_verbs_and_refuse_selector_injection(service):
    from ciao.mcp_domains import resolve_call

    assert resolve_call(service, "chat", {"action": "retry", "retry_action": "set"}) == (
        "chat_retry", {"action": "set"},
    )
    assert resolve_call(service, "task", {"action": "retry", "attempt_id": "a"}) == (
        "task_attempt_action", {"action": "retry", "attempt_id": "a"},
    )
    assert resolve_call(service, "request_action", {"action": "restart"}) == (
        "chat_needs_action", {"kind": "restart"},
    )
    for name, args in [
        ("task_get", {}), ("propose_mail_draft", {}), ("task", {"action": []}),
        ("chat", {"action": "complete"}), ("request_action", {"action": "command", "kind": "limit"}),
    ]:
        with pytest.raises(ValueError):
            resolve_call(service, name, args)


async def test_workspace_tool_denials_survive_grouping(tmp_path, monkeypatch):
    from mcp.shared.exceptions import MCPError
    from tests.test_managed_chat_tools import _session, _world

    world = _world(tmp_path, monkeypatch)
    world.pcm._config.workspace("personal").disallowed_tools = [
        "mcp__ciaobot__chat_send", "mcp__ciaobot__task",
    ]
    async with _session(world) as session:
        catalog = {t.name: t for t in (await session.list_tools()).tools}
        assert "task" not in catalog
        assert "send" not in catalog["chat"].input_schema["properties"]["action"]["enum"]
        assert (await session.call_tool("chat", {"action": "get"})).structured_content["ok"]
        with pytest.raises(MCPError):
            await session.call_tool("chat", {
                "action": "send", "chat_id": world.target.chat_id, "prompt": "Blocked",
            })
        with pytest.raises(MCPError):
            await session.call_tool("task", {"action": "list"})
        assert not world.started
