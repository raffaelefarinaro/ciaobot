"""Route-level coverage for the in-PWA editor's save (POST /api/workspace-file)."""

from __future__ import annotations

from pathlib import Path

from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.config import CiaoConfig
from ciao.web.routes_api import workspace_file_write


def _make_client(tmp_path: Path) -> TestClient:
    runtime = tmp_path / ".runtime"
    runtime.mkdir()
    config = CiaoConfig(
        pwa_auth_token="t",
        workspace_root=tmp_path,
        state_path=runtime / "state.json",
        media_root=runtime / "media",
    )
    app = Starlette(routes=[
        Route("/api/workspace-file", workspace_file_write, methods=["POST"]),
    ])
    app.state.config = config
    return TestClient(app)


def test_pwa_edit_writes_back(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    target = tmp_path / "new.md"
    r = client.post("/api/workspace-file", json={"path": str(target), "content": "from PWA editor"})
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True}
    assert target.read_text() == "from PWA editor"


def test_pwa_edit_writes_outside_workspace(tmp_path: Path) -> None:
    # The in-PWA editor is no longer sandboxed to the workspace: an absolute
    # path outside workspace_root is written (subject to OS permissions and
    # the extension allowlist).
    client = _make_client(tmp_path)
    outside = tmp_path.parent / "ciao_outside_edit.txt"
    try:
        r = client.post("/api/workspace-file", json={"path": str(outside), "content": "x"})
        assert r.status_code == 200, r.text
        assert outside.read_text() == "x"
    finally:
        outside.unlink(missing_ok=True)


def test_pwa_edit_rejects_disallowed_extension(tmp_path: Path) -> None:
    # The extension allowlist is still enforced regardless of path.
    client = _make_client(tmp_path)
    r = client.post("/api/workspace-file", json={"path": str(tmp_path / "secret.env"), "content": "x"})
    assert r.status_code == 415, r.text


def test_pwa_edit_rejects_fuzzy_match_on_write(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    existing = tmp_path / "existing.md"
    existing.write_text("original content")
    # A close filename (fuzzy match candidate) is written as a new file.
    fuzzy_path = tmp_path / "existin.md"
    r = client.post("/api/workspace-file", json={"path": str(fuzzy_path), "content": "mutated content"})
    assert r.status_code == 200, r.text
    assert fuzzy_path.read_text() == "mutated content"
    assert existing.read_text() == "original content"
