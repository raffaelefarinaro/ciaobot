from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from acp.exceptions import RequestError

from ciao.models import AgentRequest, ManagedMcpAttachment
from ciao.providers.acp.connection import StderrRing
from ciao.providers.acp.connection import AcpConnection
from ciao.providers.acp.permissions import PermissionBroker
from ciao.providers.acp.session import AcpSession, ManagedMcpError
from ciao.providers.acp.agents import CLAUDE
from tests.acp_helpers import read_calls, write_scenario
from tests.test_acp_session import _Client


def _missing(session_id: str) -> RequestError:
    """The reply of claude-agent-acp and codex-acp for a session their CLI no longer has."""
    return RequestError(-32002, "Resource not found", {"sessionId": session_id})


def test_attachment_identity_and_diagnostics() -> None:
    attachment = ManagedMcpAttachment(url="http://127.0.0.1:123/mcp", generation="generation-1", bearer="sentinel-secret")
    request = AgentRequest(prompt="", model="", mode="auto", managed_mcp=attachment)
    assert "sentinel-secret" not in repr(request)
    ring = StderrRing()
    ring.add_secret(attachment.bearer)
    ring.feed("error sentinel-secret")
    assert "sentinel-secret" not in ring.tail()


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["new", "load", "resume", "replace_load", "replace_resume"])
async def test_attachment_on_establishment(tmp_path: Path, path: str) -> None:
    attachment = ManagedMcpAttachment(url="http://127.0.0.1:123/mcp", generation="g", bearer="sentinel-secret")
    wire = SimpleNamespace(new_session=AsyncMock(return_value=SimpleNamespace(session_id="new")),
                           load_session=AsyncMock(return_value=SimpleNamespace()),
                           resume_session=AsyncMock(return_value=SimpleNamespace()))
    if path.startswith("replace_"):
        getattr(wire, path.removeprefix("replace_") + "_session").side_effect = _missing("old")
    caps = {"mcpCapabilities": {"http": True}}
    if path.endswith("load"):
        caps["loadSession"] = True
    elif path.endswith("resume"):
        caps["sessionCapabilities"] = {"resume": {}}
    conn = SimpleNamespace(conn=wire, agent_capabilities=caps, register_secret=lambda _: None)
    session, replaced = await AcpSession.open(conn, CLAUDE, cwd=tmp_path, resume=None if path == "new" else "old",
        additional_dirs=(), journal_dir=tmp_path, broker=PermissionBroker(lambda _: None), managed_mcp=attachment)
    assert replaced == path.startswith("replace_")
    assert session.session_id == ("new" if path == "new" or replaced else "old")
    calls = [call for method in (wire.new_session, wire.load_session, wire.resume_session) for call in method.call_args_list]
    for call in calls:
        assert call.kwargs["mcp_servers"] == [{"type": "http", "name": "ciaobot", "url": attachment.url,
                                               "headers": [{"name": "Authorization", "value": "Bearer sentinel-secret"}]}]
        assert "sentinel-secret" not in repr(call.kwargs.get("_meta"))


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["load", "resume"])
@pytest.mark.parametrize("error", [RequestError.auth_required(), RequestError.invalid_params(),
                                   RequestError.resource_not_found(), RequestError.resource_not_found("old"), _missing("other"),
                                   RequestError(-32602, "Invalid params: session not found: old", {"sessionId": "old"})])
async def test_attachment_errors_never_replace_session(tmp_path: Path, method: str, error: RequestError) -> None:
    wire = SimpleNamespace(new_session=AsyncMock(), load_session=AsyncMock(), resume_session=AsyncMock())
    getattr(wire, method + "_session").side_effect = error
    caps = {"mcpCapabilities": {"http": True}, **({"loadSession": True} if method == "load" else {"sessionCapabilities": {"resume": {}}})}
    conn = SimpleNamespace(conn=wire, agent_capabilities=caps, register_secret=lambda _: None)
    with pytest.raises(ManagedMcpError):
        await AcpSession.open(conn, CLAUDE, cwd=tmp_path, resume="old", additional_dirs=(), journal_dir=tmp_path,
                              broker=PermissionBroker(lambda _: None),
                              managed_mcp=ManagedMcpAttachment(url="http://127.0.0.1/mcp", generation="g", bearer="secret"))
    wire.new_session.assert_not_awaited()


@pytest.mark.asyncio
async def test_attachment_requires_http_capability(tmp_path: Path) -> None:
    wire = SimpleNamespace(new_session=AsyncMock())
    conn = SimpleNamespace(conn=wire, agent_capabilities={}, register_secret=lambda _: None)
    with pytest.raises(ManagedMcpError):
        await AcpSession.open(conn, CLAUDE, cwd=tmp_path, resume=None, additional_dirs=(), journal_dir=tmp_path,
                              broker=PermissionBroker(lambda _: None),
                              managed_mcp=ManagedMcpAttachment(url="http://127.0.0.1/mcp", generation="g", bearer="secret"))
    wire.new_session.assert_not_awaited()


@pytest.mark.asyncio
async def test_attachment_serializes_on_real_sdk_wire(tmp_path: Path) -> None:
    spec, calls = write_scenario(tmp_path, initialize={"mcpCapabilities": {"http": True}})
    broker = PermissionBroker(lambda _: None)
    client = _Client(broker)
    connection = await AcpConnection.open(spec, cwd=tmp_path, env={}, client=client)
    try:
        session, _ = await AcpSession.open(
            connection, spec, cwd=tmp_path, resume=None, additional_dirs=(), journal_dir=tmp_path,
            broker=broker, managed_mcp=ManagedMcpAttachment(
                url="http://127.0.0.1:123/mcp", generation="g", bearer="wire-secret"),
        )
        call = next(call for call in read_calls(calls) if call["method"] == "session/new")
        assert call["params"]["mcpServers"] == [{
            "type": "http", "name": "ciaobot", "url": "http://127.0.0.1:123/mcp",
            "headers": [{"name": "Authorization", "value": "Bearer wire-secret"}],
        }]
        assert "wire-secret" not in repr(session._meta)
    finally:
        await connection.close()
