"""The release walkthrough names only API routes the engine serves (#951).

The walkthrough is prose a person follows in a browser, so the failure mode
worth a test is drift: a step tells the walker to compare an endpoint that no
longer exists. The wording itself is reviewed with the release, not pinned.
"""

from __future__ import annotations

import re
from pathlib import Path

from tests.test_pwa_api_docs import _parse_routes

ROOT = Path(__file__).resolve().parents[1]
TASKS = ROOT / "skills" / "ciao-release" / "tasks"
_API_PATH = re.compile(r"/api/[A-Za-z0-9/_{}.-]*[A-Za-z0-9}]")


def test_release_walkthrough_names_only_real_api_routes() -> None:
    app_source = (ROOT / "ciao" / "web" / "app.py").read_text(encoding="utf-8")
    routes = {path for path, _methods in _parse_routes(app_source)}
    routes |= set(re.findall(r'(?:Route|WebSocketRoute)\("([^"]+)"', app_source))
    patterns = [re.compile("^" + re.sub(r"\\\{[^}]+\\\}", "[^/]+", re.escape(path)) + "$") for path in routes]

    named = {
        (task.name, path)
        for task in sorted(TASKS.glob("*.md"))
        for path in _API_PATH.findall(task.read_text(encoding="utf-8"))
    }
    assert named, "the walkthrough names no API route"
    unknown = sorted((name, path) for name, path in named if not any(p.match(path) for p in patterns))
    assert unknown == [], f"the walkthrough names routes the engine does not serve: {unknown}"
