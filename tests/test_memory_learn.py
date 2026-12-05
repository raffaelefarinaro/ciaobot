"""Old CLI and MCP clients get an explicit refusal and leave history intact."""

from pathlib import Path
from types import SimpleNamespace

import pytest

from ciao import agent_cli, mcp_server
from ciao.control_plane import AgentPrincipal, CiaoControlPlane, ControlPlaneError


@pytest.mark.parametrize("has_history", [False, True])
def test_legacy_learning_calls_do_not_touch_history(tmp_path: Path, has_history: bool) -> None:
    plane = CiaoControlPlane.__new__(CiaoControlPlane)
    plane.config = SimpleNamespace(workspace_root=tmp_path)
    principal = AgentPrincipal(
        token_id="fixture", chat_id="chat-1", project_id="project-1", workspace="personal", provider="claude",
    )
    history = tmp_path / "Workspace" / "Learnings.md"
    original = b"# Learnings\r\n\r\n- settled legacy text\r\n"
    if has_history:
        history.parent.mkdir()
        history.write_bytes(original)
    text_file = tmp_path / "lesson.txt"
    text_file.write_text("A lesson.\n", encoding="utf-8")
    op, payload = agent_cli.resolve(agent_cli.build_parser().parse_args(
        ["memory", "learn", "--text-file", str(text_file), "--source", "chat-a", "--request", "req-1"],
    ))
    assert op == "memory_learn"
    assert payload == {"text": "A lesson.", "source": "chat-a", "request": "req-1"}
    assert op in {entry.name for entry in mcp_server.OPERATIONS}
    with pytest.raises(ControlPlaneError) as refusal:
        plane.memory_learn(principal, **payload)
    assert refusal.value.code == "learnings_retired"
    assert (history.read_bytes() if history.exists() else None) == (original if has_history else None)
