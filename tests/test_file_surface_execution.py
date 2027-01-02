"""Managed file surfacing is limited to an attended execution window."""

from types import SimpleNamespace

import httpx2
import pytest
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from ciao.web.app import create_app
from ciao.web.project_chats import chat_pin_payload
from tests.test_agent_surface import _offer_chat, _offer_service


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["auto", "plan"])
@pytest.mark.parametrize("phase", ["before", "unattended", "during", "after"])
async def test_file_surface_mcp_execution_window(tmp_path, monkeypatch, mode, phase):
    service, manager, config = _offer_service(tmp_path)
    project, chat = _offer_chat(manager)
    _, other_chat = _offer_chat(manager, "work")
    chat.mode = mode
    root = config.agent_root("personal")
    root.mkdir(parents=True, exist_ok=True)
    (root / "synthetic.md").write_text("synthetic fixture", encoding="utf-8")
    token, _ = service.registry.issue(
        chat_id=chat.chat_id, project_id=project.project_id,
        workspace="personal", provider="claude",
    )
    monkeypatch.setattr("ciao.setup_status.warm_claude_discovery_cache", lambda: None)
    monkeypatch.setattr("ciao.tool_path.login_shell_path", lambda: "")
    app = create_app(SimpleNamespace(pwa_auth_token="test"), mcp_service=service)
    transport = httpx2.ASGITransport(app=app, client=("127.0.0.1", 1234))
    initial = chat_pin_payload(chat)
    other_initial = chat_pin_payload(other_chat)
    async with app.router.lifespan_context(app):
        async with httpx2.AsyncClient(transport=transport, headers={"Authorization": f"Bearer {token}"}) as http:
            async with streamable_http_client(service.mcp_url, http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    assert "file_surface" in {tool.name for tool in (await session.list_tools()).tools}
                    if phase != "before":
                        assert service.registry.begin_execution(
                            token, unattended=phase == "unattended"
                        )
                    if phase == "after":
                        service.registry.end_execution(token)
                    result = (await session.call_tool("file_surface", {"path": "synthetic.md"})).structured_content
                    if phase in {"during", "unattended"}:
                        # An unattended run surfaces files like an attended one.
                        assert result["ok"] is True and result["data"]["pinned"] is True
                        assert chat_pin_payload(chat)["path"] == (root / "synthetic.md").resolve().as_posix()
                    else:
                        assert result["error"]["code"] == "execution_unverified"
                        assert chat_pin_payload(chat) == initial
                    assert chat_pin_payload(other_chat) == other_initial
