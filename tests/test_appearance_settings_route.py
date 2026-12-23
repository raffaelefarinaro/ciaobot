from __future__ import annotations

import re

import pytest
from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.app_settings import AppSettingsStore
from ciao.web.routes_api import settings_appearance


class _Events:
    def __init__(self) -> None:
        self.published: list[dict] = []

    def publish(self, payload):
        self.published.append(payload)


class _Manager:
    def __init__(self) -> None:
        self.events = _Events()


def _client(tmp_path) -> tuple[TestClient, _Manager]:
    app = Starlette(routes=[Route("/api/settings/appearance", settings_appearance, methods=["GET", "PATCH"])])
    app.state.app_settings = AppSettingsStore(tmp_path / "app_settings.json")
    manager = _Manager()
    app.state.project_chat_manager = manager
    return TestClient(app), manager


def test_get_defaults(tmp_path):
    client, _ = _client(tmp_path)
    body = client.get("/api/settings/appearance").json()
    assert body["text_contrast"] == "normal"
    assert body["body_font"] == "system"
    assert body["theme"] is None
    assert body["color_theme"] == "default"
    assert body["custom_themes"] == {}
    assert body["font_scale"] is None
    assert body["custom_colors"] == {}
    assert re.fullmatch(r"[0-9a-f]{64}", body["revision"])


def test_patch_publishes_event_and_persists(tmp_path):
    client, manager = _client(tmp_path)
    revision = client.get("/api/settings/appearance").json()["revision"]
    response = client.patch(
        "/api/settings/appearance",
        json={"text_contrast": "soft", "body_font": "serif", "theme": "dark", "font_scale": 1.3, "revision": revision},
    )
    assert response.status_code == 200
    assert response.json()["text_contrast"] == "soft"
    assert response.json()["body_font"] == "serif"
    assert response.json()["theme"] == "dark"
    assert response.json()["font_scale"] == 1.3
    assert client.get("/api/settings/appearance").json() == response.json()
    assert manager.events.published[-1] == {"type": "appearance_settings_changed", **response.json()}


def test_stale_revision_is_409(tmp_path):
    client, _ = _client(tmp_path)
    stale = client.get("/api/settings/appearance").json()["revision"]
    client.patch("/api/settings/appearance", json={"text_contrast": "soft", "revision": stale})
    response = client.patch("/api/settings/appearance", json={"text_contrast": "normal", "revision": stale})
    assert response.status_code == 409
    assert "another device" in response.json()["error"]
    assert client.get("/api/settings/appearance").json()["text_contrast"] == "soft"


def test_missing_revision_is_400(tmp_path):
    client, _ = _client(tmp_path)
    response = client.patch("/api/settings/appearance", json={"text_contrast": "soft"})
    assert response.status_code == 400


@pytest.mark.parametrize("patch", [
    {"text_contrast": "loud"},
    {"body_font": "comic"},
    {"theme": "blue"},
    {"color_theme": "no-such-theme"},
    {"color_theme": ["nord"]},
    {"font_scale": 3},
])
def test_invalid_value_is_400(tmp_path, patch):
    client, _ = _client(tmp_path)
    revision = client.get("/api/settings/appearance").json()["revision"]
    response = client.patch("/api/settings/appearance", json={**patch, "revision": revision})
    assert response.status_code == 400
    assert client.get("/api/settings/appearance").json()["revision"] == revision


def test_color_theme_roundtrips_and_default_clears_it(tmp_path):
    client, manager = _client(tmp_path)
    first = client.get("/api/settings/appearance").json()["revision"]
    response = client.patch(
        "/api/settings/appearance", json={"color_theme": "tokyo-night", "revision": first}
    )
    assert response.status_code == 200
    body = response.json()
    assert body["color_theme"] == "tokyo-night"
    assert body["revision"] != first
    assert manager.events.published[-1]["color_theme"] == "tokyo-night"
    assert client.get("/api/settings/appearance").json() == body
    reset = client.patch(
        "/api/settings/appearance", json={"color_theme": "default", "revision": body["revision"]}
    )
    assert reset.json()["color_theme"] == "default"
    assert reset.json()["revision"] == first


_MINE = {
    "label": "  Mine  ",
    "dark": {"bg": "#101018", "fg": "#E8E8F0", "heading": "#FFCC00"},
    "light": {"bg": "#fdf6e3", "fg": "#2b2b2b"},
}


def test_custom_theme_is_stored_clean_and_can_be_worn_in_the_same_patch(tmp_path):
    client, manager = _client(tmp_path)
    revision = client.get("/api/settings/appearance").json()["revision"]
    response = client.patch(
        "/api/settings/appearance",
        json={"custom_themes": {"custom-mine": _MINE}, "color_theme": "custom-mine", "revision": revision},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["color_theme"] == "custom-mine"
    assert body["custom_themes"] == {
        "custom-mine": {
            "label": "Mine",
            "dark": {"bg": "#101018", "fg": "#e8e8f0", "heading": "#ffcc00"},
            "light": {"bg": "#fdf6e3", "fg": "#2b2b2b"},
        }
    }
    assert manager.events.published[-1]["custom_themes"] == body["custom_themes"]
    assert client.get("/api/settings/appearance").json() == body


def test_deleting_the_worn_custom_theme_returns_to_the_default(tmp_path):
    client, _ = _client(tmp_path)
    revision = client.get("/api/settings/appearance").json()["revision"]
    body = client.patch(
        "/api/settings/appearance",
        json={"custom_themes": {"custom-mine": _MINE}, "color_theme": "custom-mine", "revision": revision},
    ).json()
    cleared = client.patch(
        "/api/settings/appearance", json={"custom_themes": {}, "revision": body["revision"]}
    )
    assert cleared.status_code == 200
    assert cleared.json()["custom_themes"] == {}
    assert cleared.json()["color_theme"] == "default"
    assert cleared.json()["revision"] == revision


@pytest.mark.parametrize("themes", [
    ["custom-mine"],
    {"mine": _MINE},
    {"custom-Mine": _MINE},
    {"custom-" + "a" * 60: _MINE},
    {"nord": _MINE},
    {"custom-mine": {**_MINE, "label": ""}},
    {"custom-mine": {**_MINE, "label": "x" * 41}},
    {"custom-mine": {**_MINE, "label": "bad\u0000name"}},
    {"custom-mine": {**_MINE, "label": 7}},
    {"custom-mine": {**_MINE, "extra": 1}},
    {"custom-mine": {"label": "Mine", "dark": _MINE["dark"]}},
    {"custom-mine": {**_MINE, "dark": {"bg": "#101018"}}},
    {"custom-mine": {**_MINE, "dark": {"bg": "#101018", "fg": "red"}}},
    {"custom-mine": {**_MINE, "light": {"bg": "#fdf6e3", "fg": "#2b2b2b", "accent": "#ff0000"}}},
    {f"custom-t{n}": _MINE for n in range(25)},
])
def test_malformed_custom_themes_are_400_and_store_nothing(tmp_path, themes):
    client, _ = _client(tmp_path)
    revision = client.get("/api/settings/appearance").json()["revision"]
    response = client.patch(
        "/api/settings/appearance", json={"custom_themes": themes, "revision": revision}
    )
    assert response.status_code == 400
    assert client.get("/api/settings/appearance").json()["custom_themes"] == {}
    assert client.app.state.app_settings.settings.custom_themes is None


def test_color_theme_must_name_a_theme_that_exists(tmp_path):
    client, _ = _client(tmp_path)
    revision = client.get("/api/settings/appearance").json()["revision"]
    response = client.patch(
        "/api/settings/appearance", json={"color_theme": "custom-missing", "revision": revision}
    )
    assert response.status_code == 400
    assert client.get("/api/settings/appearance").json()["color_theme"] == "default"


def test_huge_integer_font_scale_is_400(tmp_path):
    client, _ = _client(tmp_path)
    revision = client.get("/api/settings/appearance").json()["revision"]
    response = client.patch(
        "/api/settings/appearance",
        content='{"font_scale": 1' + "0" * 400 + f', "revision": "{revision}"' + "}",
        headers={"content-type": "application/json"},
    )
    assert response.status_code == 400


def test_unrelated_settings_keys_are_refused(tmp_path):
    client, _ = _client(tmp_path)
    store = client.app.state.app_settings
    revision = client.get("/api/settings/appearance").json()["revision"]
    response = client.patch(
        "/api/settings/appearance",
        json={"text_contrast": "soft", "log_level": "debug", "app_repo": "/src", "revision": revision},
    )
    assert response.status_code == 400
    assert "app_repo" in response.json()["error"]
    assert store.settings.text_contrast == ""


def test_custom_colors_in_revision(tmp_path):
    client, manager = _client(tmp_path)
    first = client.get("/api/settings/appearance").json()["revision"]
    response = client.patch(
        "/api/settings/appearance",
        json={"custom_colors": {"dark": {"bg": "#101018", "fg": "#e8e8f0"}}, "revision": first},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["custom_colors"] == {"dark": {"bg": "#101018", "fg": "#e8e8f0"}}
    assert body["revision"] != first
    assert manager.events.published[-1]["custom_colors"] == body["custom_colors"]
    bad = client.patch(
        "/api/settings/appearance",
        json={"custom_colors": {"dark": {"bg": "red", "fg": "#fff"}}, "revision": body["revision"]},
    )
    assert bad.status_code == 400
