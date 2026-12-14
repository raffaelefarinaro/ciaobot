"""Tests for the /api/workspace-file endpoint.

The handler resolves a relative or absolute path, canonicalises it, and
serves any file on disk that matches the allowed extension list — there is
no workspace sandbox. Relative paths anchor to ``config.workspace_root``.
These tests spin up a minimal Starlette app around the handler with a tmp
workspace to exercise each guard.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote

import pytest
from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.web.routes_api import workspace_file


@dataclass
class _FakeConfig:
    workspace_root: Path


def _make_client(workspace_root: Path) -> TestClient:
    app = Starlette(routes=[Route("/api/workspace-file", workspace_file, methods=["GET"])])
    app.state.config = _FakeConfig(workspace_root=workspace_root)
    return TestClient(app)


@pytest.fixture
def workspace(tmp_path: Path) -> Path:
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "docs").mkdir()
    (ws / "docs" / "readme.md").write_text("# hello\n", encoding="utf-8", newline="")
    (ws / "script.py").write_text("print('ok')\n", encoding="utf-8", newline="")
    (ws / "photo.jpg").write_bytes(b"\xff\xd8\xff\xe0fake-jpeg")
    return ws


def test_valid_relative_path_returns_content(workspace: Path) -> None:
    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": "docs/readme.md"})
    assert resp.status_code == 200
    assert resp.text == "# hello\n"
    assert "text/plain" in resp.headers["content-type"]


def test_excalidraw_extension_is_no_longer_served(workspace: Path) -> None:
    drawing = workspace / "diagram.excalidraw"
    drawing.write_text(
        '{"type":"excalidraw","version":2,"source":"https://excalidraw.com"}',
        encoding="utf-8", newline=""
    )
    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": "diagram.excalidraw"})
    assert resp.status_code == 415
    assert resp.json() == {"error": "Cannot preview as text: the .excalidraw file extension is unsupported."}


@pytest.mark.parametrize(
    ("filename", "reason"),
    [
        ("private-filename", "the file has no extension"),
        ("private-filename." + "x" * 80, "the file extension is unsupported"),
    ],
)
def test_unsupported_text_preview_describes_type_without_exposing_filename(
    workspace: Path, filename: str, reason: str,
) -> None:
    (workspace / filename).write_text("example", encoding="utf-8")
    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": filename})
    assert resp.status_code == 415
    assert resp.json() == {"error": f"Cannot preview as text: {reason}."}


def test_valid_absolute_path_inside_workspace_returns_content(workspace: Path) -> None:
    client = _make_client(workspace)
    resp = client.get(
        "/api/workspace-file",
        params={"path": str(workspace / "docs" / "readme.md")},
    )
    assert resp.status_code == 200
    assert resp.text == "# hello\n"


def test_line_suffix_is_stripped(workspace: Path) -> None:
    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": "docs/readme.md:42"})
    assert resp.status_code == 200
    assert resp.text == "# hello\n"


def test_missing_path_returns_400(workspace: Path) -> None:
    client = _make_client(workspace)
    resp = client.get("/api/workspace-file")
    assert resp.status_code == 400


# macOS names screenshots with U+202F (narrow no-break space) before AM.
SHOT = "Screenshot 2026-11-10 at 10.15.30\u202fAM"


def test_macos_screenshot_name_is_served(workspace: Path) -> None:
    (workspace / f"{SHOT}.md").write_text("shot\n", encoding="utf-8", newline="")
    client = _make_client(workspace)
    absolute = client.get(
        "/api/workspace-file",
        params={"path": (workspace / f"{SHOT}.md").as_posix()},
    )
    relative = client.get("/api/workspace-file", params={"path": f"{SHOT}.md"})
    assert absolute.status_code == 200
    assert absolute.text == "shot\n"
    assert relative.status_code == 200
    assert relative.text == "shot\n"


def test_control_character_in_path_is_400(workspace: Path) -> None:
    client = _make_client(workspace)
    for bad in ("do\x01cs/readme.md", "docs/readme.md\x7f"):
        resp = client.get("/api/workspace-file", params={"path": bad})
        assert resp.status_code == 400
        assert resp.json() == {"error": "bad path"}


def test_bidi_override_in_read_path_is_not_refused_as_bad_path(workspace: Path) -> None:
    # Reads accept format characters (only uploads refuse them, to stop spoofed
    # names on disk), so a missing bidi-override path is a plain 404, not a 400.
    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": "docs/inv\u202egnp.md"})
    assert resp.status_code == 404


def test_traversal_relative_escape_is_served(workspace: Path, tmp_path: Path) -> None:
    # No workspace sandbox: a `../` relative path resolves and serves.
    outside = tmp_path / "secret.md"
    outside.write_text("now readable", encoding="utf-8", newline="")
    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": "../secret.md"})
    assert resp.status_code == 200
    assert resp.text == "now readable"


def test_absolute_path_outside_workspace_is_served(workspace: Path, tmp_path: Path) -> None:
    outside = tmp_path / "other.md"
    outside.write_text("served", encoding="utf-8", newline="")
    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": str(outside)})
    assert resp.status_code == 200
    assert resp.text == "served"


def test_symlink_escape_is_served(workspace: Path, tmp_path: Path) -> None:
    outside = tmp_path / "outside.md"
    outside.write_text("via symlink", encoding="utf-8", newline="")
    link = workspace / "escape.md"
    link.symlink_to(outside)
    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": "escape.md"})
    assert resp.status_code == 200
    assert resp.text == "via symlink"


def test_missing_file_returns_404(workspace: Path) -> None:
    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": "docs/nope.md"})
    assert resp.status_code == 404


def test_disallowed_extension_returns_415(workspace: Path) -> None:
    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": "photo.jpg"})
    assert resp.status_code == 415


def test_file_too_large_returns_413(workspace: Path) -> None:
    big = workspace / "big.md"
    big.write_bytes(b"x" * (2 * 1024 * 1024 + 1))
    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": "big.md"})
    assert resp.status_code == 413


def test_large_text_display_requires_explicit_override(workspace: Path, monkeypatch) -> None:
    monkeypatch.setattr("ciao.web.routes_api._WORKSPACE_FILE_DISPLAY_BYTES", 16, raising=False)
    monkeypatch.setattr("ciao.web.routes_api._WORKSPACE_FILE_LARGE_DISPLAY_BYTES", 32, raising=False)
    file = workspace / "log.txt"
    file.write_text("a" * 20)
    client = _make_client(workspace)
    params = {"path": "log.txt"}
    normal = client.get("/api/workspace-file", params={**params, "display": "normal"})
    assert normal.status_code == 413
    resolved = unquote(normal.headers["X-Ciao-Display-Path"])
    assert resolved == str(file.resolve())
    explicit = client.get("/api/workspace-file", params={"path": resolved, "display": "large"})
    assert explicit.text == "a" * 20
    file.write_text("b" * 33)
    large = client.get("/api/workspace-file", params={"path": resolved, "display": "large"})
    assert large.status_code == 413
    assert "X-Ciao-Display-Path" not in large.headers
    file.unlink()
    other = workspace / "docs" / "log.txt"
    other.write_text("a different file")
    file.symlink_to(other)
    assert client.get("/api/workspace-file", params={"path": resolved, "display": "large"}).status_code == 404
    file.unlink()
    assert client.get("/api/workspace-file", params={"path": resolved, "display": "large"}).status_code == 404


def test_directory_path_returns_404(workspace: Path) -> None:
    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": "docs"})
    assert resp.status_code == 404


# ── files outside the workspace (e.g. ~/repos) ────────────────────────────


def test_repo_absolute_path_returns_content(workspace: Path, tmp_path: Path) -> None:
    """Files outside the workspace resolve via absolute path. This is the
    path that comes back from the PWA viewer when the user clicks a
    `~/repos/<name>/<file>` link in chat."""
    repos = tmp_path / "repos"
    repos.mkdir()
    (repos / "myrepo").mkdir()
    (repos / "myrepo" / "README.md").write_text("# repo readme\n", encoding="utf-8", newline="")

    client = _make_client(workspace)
    resp = client.get(
        "/api/workspace-file",
        params={"path": str(repos / "myrepo" / "README.md")},
    )
    assert resp.status_code == 200
    assert resp.text == "# repo readme\n"


def test_relative_paths_anchor_to_workspace_not_elsewhere(workspace: Path, tmp_path: Path) -> None:
    """Relative paths still anchor to the primary workspace root. A bare
    `REPO_ONLY_FILE.md` request hits `<ws>/REPO_ONLY_FILE.md`, not a same-named
    file elsewhere, avoiding shadowing surprises."""
    repos = tmp_path / "repos"
    repos.mkdir()
    (repos / "REPO_ONLY_FILE.md").write_text("# repo (should not be served)\n", encoding="utf-8", newline="")

    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": "REPO_ONLY_FILE.md"})
    # No REPO_ONLY_FILE.md under the workspace fixture, so this must 404 rather than
    # silently fall through to the repos folder.
    assert resp.status_code == 404


def test_path_outside_all_roots_is_served(workspace: Path, tmp_path: Path) -> None:
    """With the sandbox removed, a file that lives outside the workspace is
    served as long as the extension is allowlisted."""
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    secret = elsewhere / "secret.md"
    secret.write_text("served", encoding="utf-8", newline="")

    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": str(secret)})
    assert resp.status_code == 200
    assert resp.text == "served"


def test_repo_still_enforces_extension_allowlist(workspace: Path, tmp_path: Path) -> None:
    """The extension allowlist is the same regardless of where the file
    lives; .env-style files should never be readable."""
    repos = tmp_path / "repos"
    repos.mkdir()
    secret = repos / ".env"
    secret.write_text("API_KEY=super-secret", encoding="utf-8", newline="")

    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": str(secret)})
    # Either 415 (unsupported type) or 404 if Path() rejects the dotfile;
    # both are acceptable as long as the secret never lands in the body.
    assert resp.status_code in (404, 415)


def test_symlink_to_outside_is_served(workspace: Path, tmp_path: Path) -> None:
    """A symlink that points outside the workspace is followed and served."""
    repos = tmp_path / "repos"
    repos.mkdir()
    outside = tmp_path / "outside.md"
    outside.write_text("now allowed", encoding="utf-8", newline="")
    link = repos / "escape.md"
    link.symlink_to(outside)

    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": str(link)})
    assert resp.status_code == 200
    assert resp.text == "now allowed"


@pytest.mark.parametrize(
    "requested",
    [
        pytest.param("docs/target.md", id="suffix"),
        pytest.param("docs/target.nd", id="suffix-wrong-extension"),
        pytest.param("target.md", id="filename"),
        pytest.param("target.nd", id="filename-wrong-extension"),
        pytest.param("target", id="filename-no-extension"),
    ],
)
def test_fuzzy_path_resolves_to_the_nested_file(workspace: Path, requested: str) -> None:
    """A suffix or bare filename, even with a typo'd or missing extension, finds the file."""
    nested_dir = workspace / "subdir" / "docs"
    nested_dir.mkdir(parents=True)
    (nested_dir / "target.md").write_text("fuzzy target content", encoding="utf-8", newline="")

    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": requested})
    assert resp.status_code == 200
    assert resp.text == "fuzzy target content"


def test_fuzzy_match_multiple_options_sorts_by_closeness(workspace: Path) -> None:
    """Multiple matches are sorted by match quality, primary root, and shortest path."""
    (workspace / "dir1").mkdir()
    (workspace / "dir2").mkdir()
    (workspace / "dir1" / "testfile.md").write_text("first option", encoding="utf-8", newline="")
    (workspace / "dir2" / "testfile.md").write_text("second option", encoding="utf-8", newline="")

    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": "testfile.md"})
    assert resp.status_code == 200
    # "dir1/testfile.md" is sorted first alphabetically/by path
    assert resp.text == "first option"


def test_absolute_outside_path_serves(workspace: Path, tmp_path: Path) -> None:
    """An absolute path outside the workspace serves, as long as the
    extension is allowlisted."""
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    outside = elsewhere / "notes.md"
    outside.write_text("from outside", encoding="utf-8", newline="")

    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": str(outside)})
    assert resp.status_code == 200
    assert resp.text == "from outside"


def test_relative_path_still_anchors_to_workspace(workspace: Path, tmp_path: Path) -> None:
    """Relative paths still anchor to the workspace root. A relative name that
    doesn't exist anywhere in the workspace (so fuzzy can't rescue it) must
    NOT resolve to a same-named file living outside the workspace."""
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "unique_outside.md").write_text("not anchored here", encoding="utf-8", newline="")

    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": "unique_outside.md"})
    assert resp.status_code == 404


def test_extension_allowlist_still_enforced_outside_workspace(workspace: Path, tmp_path: Path) -> None:
    """Removing the root check does not loosen the extension allowlist: .env /
    secret files are still blocked regardless of where they live."""
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    secret = elsewhere / ".env"
    secret.write_text("API_KEY=super-secret", encoding="utf-8", newline="")

    client = _make_client(workspace)
    resp = client.get("/api/workspace-file", params={"path": str(secret)})
    assert resp.status_code in (404, 415)
    assert "super-secret" not in resp.text
