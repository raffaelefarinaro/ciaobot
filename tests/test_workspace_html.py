"""Tests for the /api/workspace-html endpoint (HTML artifact rendering).

The Preview side of an artifact: same file ``/api/workspace-file`` serves as
``text/plain`` for the Code view, served here as ``text/html`` under a CSP that
sandboxes it. The header assertions below are the contract that makes embedding
model-authored script in the PWA safe, so they are written as "this exact
directive must be present", not as a loose substring check on the whole policy.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote

import pytest
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.web.routes_api import workspace_html
from ciao.web.security import SecurityHeadersMiddleware

_ARTIFACT = "<!DOCTYPE html><title>t</title><script>document.title='ran'</script>"

# The bridge is spliced in after the doctype, so the artifact is no longer one
# contiguous substring of the response. Assert on its parts instead.
_ARTIFACT_HEAD = "<!DOCTYPE html>"
_ARTIFACT_BODY = "<title>t</title><script>document.title='ran'</script>"


def _assert_document_preserved(text: str) -> None:
    assert text.startswith(_ARTIFACT_HEAD)
    assert text.endswith(_ARTIFACT_BODY)
    assert "data-ciao-artifact-bridge" in text


@dataclass
class _FakeConfig:
    workspace_root: Path
    state_path: Path


def _make_client(workspace_root: Path, *, with_middleware: bool = False) -> TestClient:
    app = Starlette(
        routes=[Route("/api/workspace-html", workspace_html, methods=["GET"])],
        middleware=[Middleware(SecurityHeadersMiddleware)] if with_middleware else [],
    )
    app.state.config = _FakeConfig(
        workspace_root=workspace_root,
        state_path=workspace_root / "state.json",
    )
    return TestClient(app)


@pytest.fixture
def workspace(tmp_path: Path) -> Path:
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "Workspace").mkdir()
    (ws / "Workspace" / "dashboard.html").write_text(_ARTIFACT, encoding="utf-8")
    (ws / "Workspace" / "legacy.htm").write_text(_ARTIFACT, encoding="utf-8")
    (ws / "Workspace" / "report.md").write_text("# hello\n", encoding="utf-8")
    (ws / "Workspace" / "app.py").write_text("print('x')\n", encoding="utf-8")
    return ws


def test_serves_html_as_html(workspace: Path) -> None:
    client = _make_client(workspace)
    resp = client.get("/api/workspace-html", params={"path": "Workspace/dashboard.html"})
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("text/html")
    # The original document is preserved (plus the injected comment bridge).
    _assert_document_preserved(resp.text)


def test_injects_comment_bridge(workspace: Path) -> None:
    # The bridge script is what makes the preview commentable: it watches
    # selections inside the sandboxed frame and posts anchors to the panel.
    client = _make_client(workspace)
    resp = client.get("/api/workspace-html", params={"path": "Workspace/dashboard.html"})
    assert "data-ciao-artifact-bridge" in resp.text
    assert "ciao:artifact-comment" in resp.text
    assert "X-Artifact-Template" not in resp.headers
    assert "data-template=" not in resp.text


def test_bridge_tag_is_syntactically_valid_javascript() -> None:
    """The injected <script> must actually parse.

    ``BRIDGE_TAG`` was built with ``\\n`` in a non-raw f-string, so it shipped
    a literal backslash where a newline belonged. A stray ``\\`` at statement
    position is a JS SyntaxError, and the whole bridge silently never
    initialized — while a substring assertion on the script body still passed.
    """
    from ciao.web.artifact_bridge import BRIDGE_SCRIPT, BRIDGE_TAG

    body = BRIDGE_TAG.partition(">")[2].rpartition("</script>")[0]
    assert body == f"\n{BRIDGE_SCRIPT}\n"
    # `\s` inside the regexes in BRIDGE_SCRIPT is legitimate; a backslash
    # anywhere in the glue around it is not.
    assert "\\" not in body.replace(BRIDGE_SCRIPT, "")


def _state_tag(prefix: str, suffix: str) -> str:
    import hashlib

    from ciao.web.artifact_bridge import BRIDGE_TAG

    digest = hashlib.sha256((prefix + BRIDGE_TAG + suffix).encode()).hexdigest()
    return BRIDGE_TAG.replace(">", f' data-state-template="{digest}">', 1)


def test_bridge_injection_is_idempotent() -> None:
    from ciao.web.artifact_bridge import inject_bridge

    once = inject_bridge("<html><head></head><body></body></html>")
    assert once.count("data-ciao-artifact-bridge") == 1
    assert inject_bridge(once) == once
    # A bare fragment (no doctype, no structural tags) is still prepended
    # rather than dropped.
    fragment = inject_bridge("<p>hello</p>")
    assert fragment.startswith(_state_tag("", "<p>hello</p>"))
    assert "<p>hello</p>" in fragment


def test_bridge_never_precedes_the_doctype() -> None:
    """A <script> ahead of the doctype puts the artifact into quirks mode.

    Different box model, ``line-height``, and percentage heights than the same
    file rendered before injection existed — a visible regression in every
    head-less artifact, which is a shape the model writes often.
    """
    from ciao.web.artifact_bridge import inject_bridge

    for doc in (
        "<!DOCTYPE html><html><body><p>x</p></body></html>",
        "<!doctype html><p>x</p>",
        "<!DOCTYPE html><title>t</title>",
    ):
        out = inject_bridge(doc)
        assert out.lower().startswith("<!doctype html>"), out[:60]
        assert out.count("data-ciao-artifact-bridge") == 1


def test_bridge_placement_prefers_head_then_body() -> None:
    from ciao.web.artifact_bridge import inject_bridge

    head = inject_bridge("<!DOCTYPE html><html><head><title>t</title></head><body></body></html>")
    prefix = "<!DOCTYPE html><html><head>"
    assert head.startswith(prefix + _state_tag(prefix, "<title>t</title></head><body></body></html>"))

    body = inject_bridge("<!DOCTYPE html><html><body><p>x</p></body></html>")
    prefix = "<!DOCTYPE html><html><body>"
    assert body.startswith(prefix + _state_tag(prefix, "<p>x</p></body></html>"))


def test_bridge_precedes_scripts_in_implicit_head() -> None:
    from ciao.web.artifact_bridge import inject_bridge

    prefix = '<!-- <head> --><!doctype html><html lang="x>y">'
    script = '<script>ciao.send("<head>")</script><body></body>'
    assert inject_bridge(prefix + script) == prefix + _state_tag(prefix, script) + script


def test_managed_template_excludes_only_first_data_contents() -> None:
    import hashlib

    from ciao.web.artifact_bridge import inject_managed_bridge

    opener = '<script type="application/json" id="artifact-data">'
    suffix = f'</script><script>ciao.onUpdate(draw)</script>{opener}42</script><img src="data:,a">'
    expected = hashlib.sha256((opener + suffix).encode()).hexdigest()
    for data in ("{}", r'"\u003c/script>"'):
        page, digest = inject_managed_bridge(opener + data + suffix)
        assert digest == expected
        assert page.index(f'data-template="{digest}"') < page.index("ciao.onUpdate(draw)")
    for change in (suffix.replace("42", "43"), suffix.replace("data:,a", "data:,b")):
        assert inject_managed_bridge(opener + "{}" + change)[1] != expected


def test_bridge_defers_its_ready_handshake_to_the_parsed_dom() -> None:
    """``ready`` is the parent's cue to push highlights.

    The script runs from ``<head>``, so posting it during parse would have the
    parent query a tree with no ``<body>`` and match nothing.
    """
    from ciao.web.artifact_bridge import BRIDGE_SCRIPT

    assert "DOMContentLoaded" in BRIDGE_SCRIPT
    assert "document.readyState === 'loading'" in BRIDGE_SCRIPT


def test_bridge_anchors_whole_elements_without_a_quote() -> None:
    """Alt+Click exists for nodes with no text (an SVG shape, a chart bar).

    Those anchors are an outline on the element, not a <mark> around text, so
    the reapplication path must not gate them on a non-empty quote.
    """
    from ciao.web.artifact_bridge import BRIDGE_SCRIPT

    assert "ciao-comment-el" in BRIDGE_SCRIPT
    # The quote gate applies only after the whole-element branch has returned.
    assert BRIDGE_SCRIPT.index("if (c.wholeElement)") < BRIDGE_SCRIPT.index("if (!c.quote) continue")


def test_htm_extension_also_renders(workspace: Path) -> None:
    client = _make_client(workspace)
    resp = client.get("/api/workspace-html", params={"path": "Workspace/legacy.htm"})
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("text/html")


def test_inline_script_is_permitted(workspace: Path) -> None:
    # Load-bearing, not an oversight: an artifact inlines its own <script>, so
    # dropping 'unsafe-inline' does not harden this endpoint, it breaks every
    # artifact and leaves a blank frame. Containment lives in the directives
    # asserted by the next two tests.
    client = _make_client(workspace)
    resp = client.get("/api/workspace-html", params={"path": "Workspace/dashboard.html"})
    csp = resp.headers["content-security-policy"]
    assert "script-src 'unsafe-inline'" in csp


def test_artifact_is_sandboxed_into_an_opaque_origin(workspace: Path) -> None:
    client = _make_client(workspace)
    resp = client.get("/api/workspace-html", params={"path": "Workspace/dashboard.html"})
    csp = resp.headers["content-security-policy"]
    # No allow-same-origin: with it, model-authored script would run with the
    # user's session cookie and full same-origin access to the PWA.
    assert "sandbox allow-scripts" in csp
    assert "allow-same-origin" not in csp


def test_hostile_artifact_cannot_reach_native_or_local_controls(workspace: Path) -> None:
    hostile = (
        "<!doctype html><script>"
        "fetch('/api/node/status');"
        "window.__TAURI__?.core.invoke('trigger_app_update');"
        "parent.postMessage({kind:'escape'}, '*');"
        "</script>"
    )
    (workspace / "Workspace" / "hostile.html").write_text(hostile, encoding="utf-8")
    client = _make_client(workspace)

    response = client.get(
        "/api/workspace-html", params={"path": "Workspace/hostile.html"}
    )

    assert response.status_code == 200
    csp = response.headers["content-security-policy"]
    assert "sandbox allow-scripts" in csp
    assert "allow-same-origin" not in csp
    assert "connect-src 'none'" in csp
    assert "form-action 'none'" in csp
    assert "frame-ancestors 'self'" in csp
    assert "trigger_app_update" in response.text


def test_artifact_cannot_reach_the_network(workspace: Path) -> None:
    client = _make_client(workspace)
    resp = client.get("/api/workspace-html", params={"path": "Workspace/dashboard.html"})
    csp = resp.headers["content-security-policy"]
    for directive in (
        "default-src 'none'",
        "connect-src 'none'",   # fetch / XHR / WebSocket / EventSource
        "img-src data:",        # no https: image beacon
        "media-src data:",      # self-contained audio/video only
        "form-action 'none'",
        "base-uri 'none'",
    ):
        assert directive in csp, directive
    # An https: source anywhere in the policy would reopen an exfiltration path.
    assert "https:" not in csp


def test_frame_headers_allow_same_origin_embedding(workspace: Path) -> None:
    client = _make_client(workspace)
    resp = client.get("/api/workspace-html", params={"path": "Workspace/dashboard.html"})
    assert resp.headers["x-frame-options"] == "SAMEORIGIN"
    assert "frame-ancestors 'self'" in resp.headers["content-security-policy"]


def test_middleware_does_not_downgrade_artifact_headers(workspace: Path) -> None:
    # SecurityHeadersMiddleware sets X-Frame-Options: DENY and a default-src
    # 'self' CSP through setdefault. If that ever becomes an unconditional
    # assignment, the panel's frame stops loading and every artifact breaks.
    client = _make_client(workspace, with_middleware=True)
    resp = client.get("/api/workspace-html", params={"path": "Workspace/dashboard.html"})
    assert resp.status_code == 200
    assert resp.headers["x-frame-options"] == "SAMEORIGIN"
    csp = resp.headers["content-security-policy"]
    assert "sandbox allow-scripts" in csp
    assert "default-src 'none'" in csp


def test_response_is_not_heuristically_cached(workspace: Path) -> None:
    # The panel reloads the frame after the model revises an artifact; a
    # heuristically fresh cache entry would show the pre-edit page.
    client = _make_client(workspace)
    resp = client.get("/api/workspace-html", params={"path": "Workspace/dashboard.html"})
    assert resp.headers["cache-control"] == "no-cache"


@pytest.mark.parametrize("name", ["Workspace/report.md", "Workspace/app.py"])
def test_non_html_is_rejected(workspace: Path, name: str) -> None:
    client = _make_client(workspace)
    resp = client.get("/api/workspace-html", params={"path": name})
    assert resp.status_code == 415


_LIMIT = 10 * 1024 * 1024


@pytest.mark.parametrize("size", [int(4.1 * 1024 * 1024), _LIMIT])
def test_preview_through_normal_display_limit(workspace: Path, size: int) -> None:
    page = workspace / "Workspace/dashboard.html"
    page.write_bytes(_ARTIFACT.encode().ljust(size - 5) + b"final")
    resp = _make_client(workspace).get("/api/workspace-html", params={"path": "dashboard.html"})
    assert resp.status_code == 200
    assert resp.content.endswith(b"final")
    assert b"data-ciao-artifact-bridge" in resp.content


@pytest.mark.parametrize("size,status", [(_LIMIT, 200), (_LIMIT + 1, 413)])
def test_head_checks_size_without_reading_or_rendering(workspace, monkeypatch, size, status):
    page = workspace / "Workspace/dashboard.html"
    with page.open("wb") as stream:
        stream.truncate(size)
    client = _make_client(workspace, with_middleware=True)
    monkeypatch.setattr(Path, "open", lambda *a, **kw: pytest.fail("opened file"))
    monkeypatch.setattr("ciao.web.artifact_bridge.inject_bridge", lambda *_: pytest.fail("rendered"))
    resp = client.head("/api/workspace-html", params={"path": "Workspace/dashboard.html"})
    assert resp.status_code == status
    assert resp.content == b""
    assert resp.headers["x-frame-options"] == "SAMEORIGIN"
    assert "sandbox" in resp.headers["content-security-policy"]
    if status == 413:
        assert resp.headers["x-ciao-file-size"] == str(size)
        assert resp.headers["x-ciao-display-path"] == quote(page.resolve().as_posix(), safe="")


def test_preview_bounds_read_if_file_grows_after_stat(workspace, monkeypatch):
    page = workspace / "Workspace/dashboard.html"
    original_open = Path.open
    reads = []

    def grow_then_open(path, *args, **kwargs):
        with original_open(path, "ab") as writer:
            writer.truncate(_LIMIT + 100)
        stream = original_open(path, *args, **kwargs)
        read = stream.read

        def record_read(size=-1):
            reads.append(size)
            return read(size)

        stream.read = record_read
        return stream

    monkeypatch.setattr(Path, "open", grow_then_open)
    resp = _make_client(workspace).get("/api/workspace-html", params={"path": str(page)})
    assert reads == [_LIMIT + 1]
    assert resp.status_code == 413
    assert resp.headers["x-ciao-file-size"] == str(_LIMIT + 100)


def test_managed_head_skips_render_and_ordinary_size_limit(workspace, monkeypatch):
    page = workspace / "Workspace/dashboard.html"
    with page.open("wb") as stream:
        stream.truncate(_LIMIT + 1)
    monkeypatch.setattr("ciao.web.routes_api._managed_html_store", lambda *_: object())
    resp = _make_client(workspace).head("/api/workspace-html", params={"path": str(page)})
    assert resp.status_code == 200
    assert resp.content == b""


def test_over_cap_is_rejected(workspace: Path) -> None:
    big = workspace / "Workspace" / "café #1.htm"
    with big.open("wb") as stream:
        stream.truncate(_LIMIT + 1)
    resp = _make_client(workspace).get("/api/workspace-html", params={"path": big.name})
    assert resp.status_code == 413
    assert resp.headers["x-ciao-file-size"] == str(_LIMIT + 1)
    assert resp.headers["x-ciao-display-path"] == quote(big.resolve().as_posix(), safe="")


def test_missing_path_returns_400(workspace: Path) -> None:
    client = _make_client(workspace)
    resp = client.get("/api/workspace-html")
    assert resp.status_code == 400


def test_missing_file_returns_404(workspace: Path) -> None:
    client = _make_client(workspace)
    resp = client.get("/api/workspace-html", params={"path": "Workspace/nope.html"})
    assert resp.status_code == 404


def test_absolute_path_outside_workspace_is_served(workspace: Path, tmp_path: Path) -> None:
    # Parity with the sibling endpoints: there is no workspace sandbox, the
    # extension allowlist is the gate.
    outside = tmp_path / "elsewhere.html"
    outside.write_text(_ARTIFACT, encoding="utf-8")
    client = _make_client(workspace)
    resp = client.get("/api/workspace-html", params={"path": str(outside)})
    assert resp.status_code == 200


def test_fuzzy_match_resolves_bare_filename(workspace: Path) -> None:
    # Kept deliberately, so the same path string that shows source in Code view
    # also renders in Preview.
    client = _make_client(workspace)
    resp = client.get("/api/workspace-html", params={"path": "dashboard.html"})
    assert resp.status_code == 200
    _assert_document_preserved(resp.text)


def test_non_utf8_artifact_still_renders(workspace: Path) -> None:
    """A cp1252 HTML export streamed fine as a FileResponse.

    Injecting the comment bridge means decoding the file in the handler, and a
    strict decode turned one stray byte into a 500 for the whole preview.
    """
    (workspace / "Workspace" / "legacy-cp1252.html").write_bytes(
        "<html><body><p>caf\u00e9 \u2014 r\u00e9sum\u00e9</p></body></html>".encode("cp1252")
    )
    client = _make_client(workspace)

    resp = client.get(
        "/api/workspace-html", params={"path": "Workspace/legacy-cp1252.html"}
    )

    assert resp.status_code == 200
    assert "<p>caf" in resp.text
    # The bridge is still injected into the salvaged document.
    assert "data-ciao-artifact-bridge" in resp.text


@pytest.mark.parametrize(
    ("setup", "params", "status"),
    [
        ("huge", {"path": "Workspace/huge.html"}, 413),
        (None, {"path": "Workspace/nope.html"}, 404),
        ("notes", {"path": "Workspace/notes.txt"}, 415),
        (None, {}, 400),
    ],
)
def test_error_pages_are_frameable_under_middleware(
    workspace: Path, setup: str | None, params: dict[str, str], status: int
) -> None:
    # An error body without frame headers is blocked by the middleware's
    # X-Frame-Options: DENY, so the Preview iframe shows "refused to connect"
    # instead of the reason. Every error must stay frameable by the PWA.
    if setup == "huge":
        (workspace / "Workspace" / "huge.html").write_text(
            "<p>" + "x" * _LIMIT, encoding="utf-8"
        )
    elif setup == "notes":
        (workspace / "Workspace" / "notes.txt").write_text("plain\n", encoding="utf-8")
    client = _make_client(workspace, with_middleware=True)

    resp = client.get("/api/workspace-html", params=params)

    assert resp.status_code == status
    assert resp.headers["x-frame-options"] == "SAMEORIGIN"
    assert resp.headers["content-type"].startswith("text/html")
    directives = [d.strip() for d in resp.headers["content-security-policy"].split(";")]
    assert "default-src 'none'" in directives
    assert "frame-ancestors 'self'" in directives
    assert "sandbox" in directives
    assert "frame-ancestors 'none'" not in directives


def test_over_cap_error_page_explains_size_and_download(workspace: Path) -> None:
    (workspace / "Workspace" / "huge.html").write_text(
        "<p>" + "x" * _LIMIT, encoding="utf-8"
    )
    client = _make_client(workspace)

    resp = client.get("/api/workspace-html", params={"path": "Workspace/huge.html"})

    assert resp.status_code == 413
    assert "MiB, over the 10 MiB preview limit" in resp.text
    assert "Download" in resp.text
    assert "<script" not in resp.text


def test_error_page_escapes_nothing_user_controlled(workspace: Path) -> None:
    # The requested path is never echoed into the error body, so a crafted
    # file name cannot inject markup into the frame.
    client = _make_client(workspace)

    resp = client.get(
        "/api/workspace-html", params={"path": "Workspace/<img src=x>.html"}
    )

    assert resp.status_code == 404
    assert "<img" not in resp.text
