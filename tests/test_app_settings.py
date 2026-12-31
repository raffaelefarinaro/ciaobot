"""Tests for the runtime app-settings store (Settings → Models tab)."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from ciao.app_settings import COLOR_THEMES, DEFAULT_FONT_SCALE, AppSettings, AppSettingsStore


def test_new_install_backup_seed_preserves_explicit_flags(tmp_path):
    path = tmp_path / "app_settings.json"
    path.write_text('{"backup_enabled": true, "backup_paused": true}\n')
    store = AppSettingsStore(path)
    assert store.seed_new_install_backup_default() is False
    assert path.read_text() == '{"backup_enabled": true, "backup_paused": true}\n'


def test_backup_seed_is_byte_identical_when_already_explicit(tmp_path):
    path = tmp_path / "app_settings.json"
    path.write_bytes(b'{ "backup_enabled": false }\n')
    store = AppSettingsStore(path)
    assert store.seed_new_install_backup_default() is False
    assert path.read_bytes() == b'{ "backup_enabled": false }\n'


def test_backup_seed_does_not_overwrite_unreadable_settings(tmp_path):
    path = tmp_path / "app_settings.json"
    path.write_bytes(b'{invalid')
    store = AppSettingsStore(path)
    assert store.seed_new_install_backup_default() is False
    assert path.read_bytes() == b'{invalid'


class FakeConfig:
    """Just the fields apply_to_config touches."""

    def __init__(self) -> None:
        self.insights_model = "sonnet"
        # Per-provider default models / thinking / routine models; no
        # env-backed defaults.
        self.provider_default_models: dict[str, str] = {}
        self.provider_default_thinking: dict[str, str] = {}
        self.provider_insights_models: dict[str, str] = {}


def test_load_missing_file_gives_defaults(tmp_path):
    store = AppSettingsStore(tmp_path / "app_settings.json")
    assert store.settings == AppSettings()


def test_keyboard_preferences_persist_and_validate(tmp_path):
    path = tmp_path / "app_settings.json"
    store = AppSettingsStore(path)
    store.update({
        "keyboard_shortcuts": {"archiveChat": "Mod+KeyK", "workspace2": "Digit2"},
        "keyboard_send_mode": "enter",
    })

    fresh = AppSettingsStore(path)
    assert fresh.settings.keyboard_shortcuts == {"archiveChat": "Mod+KeyK", "workspace2": "Digit2"}
    assert fresh.settings.keyboard_send_mode == "enter"


def test_keyboard_preferences_accept_chat_step_shortcuts(tmp_path):
    path = tmp_path / "app_settings.json"
    store = AppSettingsStore(path)
    store.update({
        "keyboard_shortcuts": {"previousChat": "Alt+BracketLeft", "nextChat": "disabled"},
    })

    fresh = AppSettingsStore(path)
    assert fresh.settings.keyboard_shortcuts == {"previousChat": "Alt+BracketLeft", "nextChat": "disabled"}


@pytest.mark.parametrize("shortcut", ["recentChats", "quickActions"])
def test_keyboard_preferences_accept_navigation_shortcuts(tmp_path, shortcut):
    path = tmp_path / "app_settings.json"
    store = AppSettingsStore(path)
    store.update({"keyboard_shortcuts": {shortcut: "Mod+KeyR"}})

    fresh = AppSettingsStore(path)
    assert fresh.settings.keyboard_shortcuts == {shortcut: "Mod+KeyR"}

    fresh.update({"keyboard_shortcuts": {shortcut: "disabled"}})
    assert AppSettingsStore(path).settings.keyboard_shortcuts == {shortcut: "disabled"}


@pytest.mark.parametrize("binding", ["Ctrl+KeyK", "Ctrl+Mod+KeyS", "Ctrl+Mod+Alt+Shift+KeyS"])
def test_keyboard_preferences_accept_ctrl_as_its_own_modifier(tmp_path, binding):
    path = tmp_path / "app_settings.json"
    AppSettingsStore(path).update({"keyboard_shortcuts": {"newChat": binding}})
    assert AppSettingsStore(path).settings.keyboard_shortcuts == {"newChat": binding}


def test_keyboard_preferences_accept_side_by_side_shortcuts(tmp_path):
    path = tmp_path / "app_settings.json"
    store = AppSettingsStore(path)
    store.update({
        "keyboard_shortcuts": {
            "splitChat": "Mod+Backslash",
            "focusPaneLeft": "Mod+Alt+BracketLeft",
            "focusPaneRight": "disabled",
        },
    })

    fresh = AppSettingsStore(path)
    assert fresh.settings.keyboard_shortcuts == {
        "splitChat": "Mod+Backslash",
        "focusPaneLeft": "Mod+Alt+BracketLeft",
        "focusPaneRight": "disabled",
    }


@pytest.mark.parametrize("changes", [
    {"keyboard_shortcuts": {"unknown": "Mod+KeyK"}},
    {"keyboard_shortcuts": {"archiveChat": "KeyK"}},
    {"keyboard_shortcuts": {"archiveChat": "Control+KeyK"}},
    {"keyboard_send_mode": "sometimes"},
])
def test_keyboard_preferences_reject_invalid_values(tmp_path, changes):
    with pytest.raises(ValueError):
        AppSettingsStore(tmp_path / "app_settings.json").update(changes)


def test_load_ignores_unknown_keys_and_non_strings(tmp_path):
    path = tmp_path / "app_settings.json"
    path.write_text(
        json.dumps(
            {
                "bogus": "x",
                "insights_enabled": False,
                # Retired with trajectory capture: an old file still carries it.
                "trajectories_enabled": "false",
            }
        )
    )
    store = AppSettingsStore(path)
    assert not hasattr(store.settings, "insights_enabled")
    assert not hasattr(store.settings, "trajectories_enabled")


def test_load_corrupt_file_gives_defaults(tmp_path):
    path = tmp_path / "app_settings.json"
    path.write_text("{not json")
    assert AppSettingsStore(path).settings == AppSettings()


def test_update_persists_and_roundtrips(tmp_path):
    path = tmp_path / "app_settings.json"
    store = AppSettingsStore(path)
    store.update({"app_repo": "/src/example", "ignored": "x"})
    assert json.loads(path.read_text()) == {
        "app_repo": "/src/example",
        "backup_enabled": True,
        "backup_paused": False,
    }
    # Fresh instance sees the persisted value.
    assert AppSettingsStore(path).settings.app_repo == "/src/example"


_RETIRED_KEYS = {
    "dev_mode": True,
    "log_level": "debug",
    "resume_after_restart": False,
    "insights_enabled": False,
    "mid_turn_delivery": "steer",
    "verify_vault_answers": False,
    "auto_update_enabled": True,
    "auto_update_attempt_at": "2026-10-01T00:00:00Z",
    "auto_update_attempt_id": "abc",
    "auto_update_error": "",
    "auto_update_next_check_at": "2026-10-02T00:00:00Z",
    "auto_update_outcome": "applied",
    "auto_update_snooze_until": "",
}


@pytest.mark.parametrize("key", sorted(_RETIRED_KEYS))
def test_a_retired_key_is_ignored_and_dropped_on_the_next_save(tmp_path, key):
    """A key an older version saved loads as nothing, is not rewritten on load,
    cannot be set again through update, and is gone after the next save."""
    path = tmp_path / "app_settings.json"
    original = json.dumps({key: _RETIRED_KEYS[key], "theme": "dark"})
    path.write_text(original)

    store = AppSettingsStore(path)

    assert store.settings.theme == "dark"
    assert not hasattr(store.settings, key)
    assert path.read_text() == original
    store.update({key: _RETIRED_KEYS[key], "theme": "light"})
    saved = json.loads(path.read_text())
    assert key not in saved and saved["theme"] == "light"


def test_update_rejects_a_non_string_value(tmp_path):
    store = AppSettingsStore(tmp_path / "app_settings.json")
    # Engine-value validation went with the cloud engines; type checking is
    # what is left.
    with pytest.raises(ValueError):
        store.update({"app_repo": 3})


@pytest.mark.parametrize(
    ("legacy", "existing", "expected"),
    [
        # A bare id was a Claude model.
        ("haiku", None, {"claude": "haiku"}),
        # opencode was qualified so the global knob did not route through Claude.
        ("opencode:vendor/model", None, {"opencode": "vendor/model"}),
        # A provider that already has its own pick keeps it.
        ("haiku", {"claude": "opus"}, {"claude": "opus"}),
        ("opencode:vendor/model", {"claude": "opus"}, {"claude": "opus", "opencode": "vendor/model"}),
        # Automatic and the retired on-device sentinel carry nothing over.
        ("", None, None),
        ("apple", None, None),
    ],
)
def test_global_insights_model_moves_to_its_provider(tmp_path, legacy, existing, expected):
    path = tmp_path / "app_settings.json"
    raw: dict[str, object] = {"insights_model": legacy}
    if existing is not None:
        raw["provider_insights_models"] = existing
    path.write_text(json.dumps(raw))

    store = AppSettingsStore(path)

    assert store.settings.provider_insights_models == expected
    on_disk = json.loads(path.read_text())
    # Rewritten once, so the retired key does not linger in the file.
    assert "insights_model" not in on_disk
    assert on_disk.get("provider_insights_models") == expected
    config = FakeConfig()
    store.apply_to_config(config)
    assert config.provider_insights_models == (expected or {})


def test_a_file_without_the_global_insights_model_is_not_rewritten(tmp_path):
    path = tmp_path / "app_settings.json"
    path.write_text('{"backup_enabled": false}')
    AppSettingsStore(path)
    assert path.read_text() == '{"backup_enabled": false}'


def test_provider_routine_models_persist_and_apply(tmp_path):
    store = AppSettingsStore(tmp_path / "app_settings.json")
    config = FakeConfig()

    store.update({
        "provider_insights_models": {"opencode": "anthropic/claude-sonnet-4-6"},
        "provider_default_thinking": {"claude": "high"},
    })
    store.apply_to_config(config)
    assert config.provider_insights_models == {"opencode": "anthropic/claude-sonnet-4-6"}
    assert config.provider_default_thinking == {"claude": "high"}
    path = tmp_path / "app_settings.json"
    assert json.loads(path.read_text()) == {
        "backup_enabled": True,
        "backup_paused": False,
        "provider_insights_models": {"opencode": "anthropic/claude-sonnet-4-6"},
        "provider_default_thinking": {"claude": "high"},
    }
    # Fresh instance sees the persisted maps.
    fresh = AppSettingsStore(path)
    assert fresh.settings.provider_insights_models == {"opencode": "anthropic/claude-sonnet-4-6"}
    assert fresh.settings.provider_default_thinking == {"claude": "high"}


def test_provider_maps_reject_non_objects(tmp_path):
    store = AppSettingsStore(tmp_path / "app_settings.json")
    with pytest.raises(ValueError, match="must be an object"):
        store.update({"provider_default_models": "gpt-5.6-sol"})
    with pytest.raises(ValueError, match="must be an object"):
        store.update({"provider_insights_models": "gpt-5.6-luna"})


def test_provider_maps_load_ignores_junk(tmp_path):
    path = tmp_path / "app_settings.json"
    path.write_text(
        json.dumps(
            {
                "provider_default_models": {
                    "opencode": "anthropic/claude-sonnet-4-6",
                    "bogus": "auto",
                },
                "provider_insights_models": {
                    "opencode": "anthropic/claude-sonnet-4-6",
                    "claude": 42,
                },
            }
        )
    )
    store = AppSettingsStore(path)
    assert store.settings.provider_default_models == {
        "opencode": "anthropic/claude-sonnet-4-6"
    }
    assert store.settings.provider_insights_models == {"opencode": "anthropic/claude-sonnet-4-6"}


def test_default_mode_for_provider_builtin_defaults(tmp_path):
    from ciao.config import CiaoConfig

    config = CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=tmp_path,
        state_path=tmp_path / ".runtime" / "state.json",
        media_root=tmp_path / ".runtime" / "media",
    )
    # With no operator pin, every provider starts on the app-wide auto default.
    assert config.default_mode_for_provider("opencode") == "auto"
    assert config.default_mode_for_provider("claude") == "auto"


def test_provider_default_modes_roundtrip(tmp_path):
    from ciao.config import CiaoConfig

    path = tmp_path / "app_settings.json"
    store = AppSettingsStore(path)
    # The PWA-facing "manual" persists as stored and applies to the live
    # config as the BridgeMode "normal" the providers understand.
    store.update({"provider_default_modes": {"claude": "manual", "opencode": "bypass"}})
    assert store.settings.provider_default_modes == {
        "claude": "manual",
        "opencode": "bypass",
    }
    config = CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=tmp_path,
        state_path=tmp_path / ".runtime" / "state.json",
        media_root=tmp_path / ".runtime" / "media",
    )
    store.apply_to_config(config)
    assert config.default_mode_for_provider("claude") == "normal"
    assert config.default_mode_for_provider("opencode") == "bypass"


def test_provider_default_modes_reject_bad_values(tmp_path):
    store = AppSettingsStore(tmp_path / "app_settings.json")
    with pytest.raises(ValueError, match="must be one of"):
        store.update({"provider_default_modes": {"claude": "yolo"}})
    with pytest.raises(ValueError, match="must be an object"):
        store.update({"provider_default_modes": "bypass"})
    # Junk on load is dropped, not fatal.
    path = tmp_path / "app_settings.json"
    path.write_text(
        json.dumps({"provider_default_modes": {"claude": "plan", "opencode": "manual", "x": "auto"}})
    )
    fresh = AppSettingsStore(path)
    assert fresh.settings.provider_default_modes == {"opencode": "manual"}


# -- server settings that used to be workspace `.env` variables --------------


def test_server_settings_default_and_apply(tmp_path):
    from pathlib import Path

    store = AppSettingsStore(tmp_path / "app_settings.json")
    config = FakeConfig()
    store.apply_to_config(config)
    assert config.app_repo is None
    store.update({
        "app_repo": str(tmp_path / "checkout"),
    })
    store.apply_to_config(config)

    assert config.app_repo == Path(tmp_path / "checkout").resolve()


def test_a_stored_bind_address_is_ignored_and_dropped_on_save(tmp_path):
    """The engine always listens on every interface; an older install's
    `pwa_host` neither reaches the config nor survives the next save."""
    path = tmp_path / "app_settings.json"
    path.write_text(json.dumps({"pwa_host": "127.0.0.1", "log_level": "debug"}))
    store = AppSettingsStore(path)
    config = FakeConfig()
    store.apply_to_config(config)
    assert not hasattr(config, "pwa_host")  # the overlay never sets a bind address
    assert not hasattr(store.settings, "pwa_host")
    store.update({"pwa_host": "127.0.0.1"})  # unknown keys are ignored
    store.update({"theme": "dark"})
    assert "pwa_host" not in json.loads(path.read_text())


@pytest.mark.parametrize(
    "change",
    [
        {"app_repo": "relative/checkout"},
    ],
)
def test_server_settings_reject_bad_values(tmp_path, change):
    store = AppSettingsStore(tmp_path / "app_settings.json")
    with pytest.raises(ValueError):
        store.update(change)


def test_the_import_marker_cannot_be_patched(tmp_path):
    store = AppSettingsStore(tmp_path / "app_settings.json")
    store.update({"legacy_env_imported": True})
    assert store.settings.legacy_env_imported is False


def test_legacy_env_values_are_imported_once(tmp_path):
    path = tmp_path / "app_settings.json"
    store = AppSettingsStore(path)

    imported = store.import_legacy_env({
        "PWA_HOST": "127.0.0.1",
        "CIAO_LOG_LEVEL": "10",
        "CIAO_APP_REPO": "/src/ciaobot",
    })

    assert imported == ["CIAO_APP_REPO"]
    s = AppSettingsStore(path).settings
    assert s.app_repo == str(Path("/src/ciaobot").resolve())
    assert s.legacy_env_imported is True

    # A value cleared in Settings stays cleared while `.env` still says it.
    again = AppSettingsStore(path)
    again.update({"app_repo": ""})
    assert again.import_legacy_env({"CIAO_APP_REPO": "/later"}) == []
    assert AppSettingsStore(path).settings.app_repo == ""


def test_a_relative_legacy_app_repo_is_imported_absolute(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    store = AppSettingsStore(tmp_path / "app_settings.json")
    store.import_legacy_env({"CIAO_APP_REPO": "checkout"})
    assert store.settings.app_repo == str((tmp_path / "checkout").resolve())


def test_a_rejected_patch_applies_none_of_its_keys(tmp_path):
    path = tmp_path / "app_settings.json"
    store = AppSettingsStore(path)

    with pytest.raises(ValueError):
        store.update({"backup_enabled": False, "app_repo": "relative"})

    assert store.settings.backup_enabled is True
    store.update({"app_repo": "/src/ciaobot"})
    assert AppSettingsStore(path).settings.backup_enabled is True


def test_the_import_runs_once_even_when_there_is_nothing_to_import(tmp_path):
    path = tmp_path / "app_settings.json"
    assert AppSettingsStore(path).import_legacy_env({}) == []
    # Added to `.env` after the import ran: no longer read, never imported.
    assert AppSettingsStore(path).import_legacy_env({"CIAO_LOG_LEVEL": "debug"}) == []
    assert not hasattr(AppSettingsStore(path).settings, "log_level")


def test_unusable_legacy_values_are_skipped(tmp_path):
    store = AppSettingsStore(tmp_path / "app_settings.json")
    assert store.import_legacy_env({"CIAO_LOG_LEVEL": "chatty"}) == []
    assert not hasattr(store.settings, "log_level")


def test_read_app_settings_writes_nothing(tmp_path):
    from ciao.app_settings import read_app_settings

    path = tmp_path / "app_settings.json"
    path.write_text(json.dumps({"insights_model": "opencode:x", "log_level": "debug"}))
    before = path.read_text()

    settings = read_app_settings(path)

    assert not hasattr(settings, "log_level")
    assert path.read_text() == before
    assert read_app_settings(tmp_path / "missing.json") == AppSettings()


@pytest.mark.parametrize("value", [[], {}, ["enter"], 5, None])
def test_non_string_composer_preferences_are_a_value_error(tmp_path, value):
    with pytest.raises(ValueError):
        AppSettingsStore(tmp_path / "app_settings.json").update({"keyboard_send_mode": value})


def test_non_string_composer_preferences_on_disk_load_as_default(tmp_path):
    path = tmp_path / "app_settings.json"
    path.write_text(json.dumps({"keyboard_send_mode": ["enter"]}))
    assert AppSettingsStore(path).settings.keyboard_send_mode == ""



def test_theme_and_font_scale_start_unset_and_roundtrip(tmp_path):
    path = tmp_path / "app_settings.json"
    store = AppSettingsStore(path)
    payload = store.appearance_payload()
    assert payload["theme"] is None
    assert payload["font_scale"] is None

    store.update({"theme": "light", "font_scale": 1.35})
    reloaded = AppSettingsStore(path).appearance_payload()
    assert reloaded["theme"] == "light"
    assert reloaded["font_scale"] == 1.35
    assert reloaded["revision"] != payload["revision"]

    # "system" is a stored choice, distinct from never having stored one.
    store.update({"theme": "system"})
    assert AppSettingsStore(path).appearance_payload()["theme"] == "system"


@pytest.mark.parametrize("value", ["blue", "", 5, None, ["dark"]])
def test_theme_rejects_unknown(tmp_path, value):
    with pytest.raises(ValueError, match="theme must be dark, light or system"):
        AppSettingsStore(tmp_path / "app_settings.json").update({"theme": value})


@pytest.mark.parametrize("value", [0.5, 1.6, 1.07, "1.2", True, None, float("nan")])
def test_font_scale_rejects_out_of_range_or_off_step(tmp_path, value):
    with pytest.raises(ValueError, match="font_scale must be"):
        AppSettingsStore(tmp_path / "app_settings.json").update({"font_scale": value})


def test_theme_and_font_scale_garbage_on_disk_load_as_unset(tmp_path):
    path = tmp_path / "app_settings.json"
    path.write_text(json.dumps({"theme": "blue", "font_scale": 9}))
    payload = AppSettingsStore(path).appearance_payload()
    assert payload["theme"] is None
    assert payload["font_scale"] is None
    path.write_text(json.dumps({"theme": ["x"], "font_scale": "1.2"}))
    payload = AppSettingsStore(path).appearance_payload()
    assert payload["theme"] is None
    assert payload["font_scale"] is None


def test_huge_integer_font_scale_is_invalid_not_a_crash(tmp_path):
    path = tmp_path / "app_settings.json"
    huge = 10 ** 400
    with pytest.raises(ValueError, match="font_scale must be"):
        AppSettingsStore(path).update({"font_scale": huge})
    path.write_text('{"font_scale": 1' + "0" * 400 + "}")
    assert AppSettingsStore(path).appearance_payload()["font_scale"] is None


def test_legacy_default_font_scale_moves_to_the_new_default_once(tmp_path):
    path = tmp_path / "app_settings.json"
    path.write_text(json.dumps({"font_scale": 1.2, "theme": "dark"}))
    store = AppSettingsStore(path)
    assert store.appearance_payload()["font_scale"] == DEFAULT_FONT_SCALE == 1.15
    on_disk = json.loads(path.read_text())
    assert on_disk["font_scale"] == 1.15
    assert on_disk["font_scale_migrated"] is True
    assert on_disk["theme"] == "dark"
    # A 1.2 picked after the migration is kept: the marker stops a second move.
    store.update({"font_scale": 1.2})
    assert AppSettingsStore(path).appearance_payload()["font_scale"] == 1.2


@pytest.mark.parametrize(
    ("stored", "expected"),
    [
        ({"font_scale": 1.3}, 1.3),
        ({"theme": "dark"}, None),
        ({"font_scale": 1.2, "font_scale_migrated": True}, 1.2),
    ],
)
def test_font_scale_without_the_legacy_default_is_left_alone(tmp_path, stored, expected):
    path = tmp_path / "app_settings.json"
    path.write_text(json.dumps(stored))
    before = path.read_bytes()
    store = AppSettingsStore(path)
    assert path.read_bytes() == before
    assert store.appearance_payload()["font_scale"] == expected


def test_font_scale_chosen_on_a_new_install_is_not_migrated(tmp_path):
    path = tmp_path / "app_settings.json"
    AppSettingsStore(path).update({"font_scale": 1.2})
    assert AppSettingsStore(path).appearance_payload()["font_scale"] == 1.2


def test_the_font_scale_marker_cannot_be_patched(tmp_path):
    path = tmp_path / "app_settings.json"
    store = AppSettingsStore(path)
    store.update({"font_scale_migrated": True})
    assert store.settings.font_scale_migrated is False
    assert "font_scale_migrated" not in json.loads(path.read_text())


_DEFAULT_DARK = {"bg": "#1a1a2e", "fg": "#e8e8f0"}
_DEFAULT_LIGHT = {"bg": "#f4f4fa", "fg": "#1a1a2e"}
_OWN_DARK = {"bg": "#101018", "fg": "#e8e8f0"}
_OWN_LIGHT = {"bg": "#fdf6e3", "fg": "#2b2b2b"}


@pytest.mark.parametrize(
    ("stored", "theme"),
    [
        ({"custom_colors": {"dark": {"bg": "#101018", "fg": "#E8E8F0"}}}, {"dark": _OWN_DARK, "light": _DEFAULT_LIGHT}),
        ({"custom_colors": {"light": _OWN_LIGHT}}, {"dark": _DEFAULT_DARK, "light": _OWN_LIGHT}),
        (
            {"custom_colors": {"dark": _OWN_DARK, "light": _OWN_LIGHT}, "body_font": "mono"},
            {"dark": _OWN_DARK, "light": _OWN_LIGHT, "font": "mono"},
        ),
        # Soft never dimmed custom colours, so the chosen text colour stays exact.
        (
            {"custom_colors": {"dark": _OWN_DARK}, "text_contrast": "soft"},
            {"dark": _OWN_DARK, "light": _DEFAULT_LIGHT},
        ),
        ({"text_contrast": "soft"}, {"dark": _DEFAULT_DARK, "light": _DEFAULT_LIGHT, "contrast": "soft"}),
        ({"body_font": "serif"}, {"dark": _DEFAULT_DARK, "light": _DEFAULT_LIGHT, "font": "serif"}),
        (
            {"text_contrast": "soft", "body_font": "serif"},
            {"dark": _DEFAULT_DARK, "light": _DEFAULT_LIGHT, "font": "serif", "contrast": "soft"},
        ),
    ],
)
def test_retired_appearance_settings_become_a_selected_theme_once(tmp_path, stored, theme):
    path = tmp_path / "app_settings.json"
    path.write_text(json.dumps({**stored, "theme": "dark", "font_scale": 1.3}))
    expected = {"custom-my-theme": {"label": "My theme", **theme}}

    store = AppSettingsStore(path)
    assert store.settings.custom_themes == expected
    assert store.settings.color_theme == "custom-my-theme"
    assert store.settings.theme == "dark"
    assert store.settings.font_scale == 1.3
    on_disk = json.loads(path.read_text())
    assert not {"custom_colors", "text_contrast", "body_font"} & set(on_disk)
    assert on_disk["custom_themes"] == expected
    assert AppSettingsStore(path).settings == store.settings

    # Once migrated, deleting the theme is final: a restart does not bring it back.
    store.update({"custom_themes": {}})
    again = AppSettingsStore(path)
    assert again.settings.custom_themes is None
    assert again.appearance_payload()["color_theme"] == "default"


def test_retired_colours_migration_keeps_existing_themes(tmp_path):
    path = tmp_path / "app_settings.json"
    mine = {"label": "Mine", "dark": _OWN_DARK, "light": _OWN_LIGHT}
    path.write_text(json.dumps({
        "custom_colors": {"dark": _OWN_DARK},
        "custom_themes": {"custom-mine": mine},
        "color_theme": "nord",
    }))
    settings = AppSettingsStore(path).settings
    assert list(settings.custom_themes) == ["custom-mine", "custom-my-theme"]
    assert settings.custom_themes["custom-mine"] == mine
    # Custom colours were what the person saw, over any colour theme.
    assert settings.color_theme == "custom-my-theme"


def test_retired_font_and_contrast_join_the_worn_own_theme(tmp_path):
    path = tmp_path / "app_settings.json"
    mine = {"label": "Mine", "dark": _OWN_DARK, "light": _OWN_LIGHT}
    path.write_text(json.dumps({
        "body_font": "serif", "text_contrast": "soft",
        "custom_themes": {"custom-mine": mine}, "color_theme": "custom-mine",
    }))
    settings = AppSettingsStore(path).settings
    assert settings.color_theme == "custom-mine"
    assert settings.custom_themes == {"custom-mine": {**mine, "font": "serif", "contrast": "soft"}}


@pytest.mark.parametrize("stored", [
    {"custom_colors": "nope"},
    {"custom_colors": {}},
    {"custom_colors": {"dark": {"bg": "red", "fg": "#fff"}}},
    {"text_contrast": "loud", "body_font": 5},
    {"text_contrast": ["soft"], "body_font": ["serif"]},
])
def test_malformed_retired_appearance_settings_are_dropped(tmp_path, stored):
    path = tmp_path / "app_settings.json"
    path.write_text(json.dumps({**stored, "color_theme": "nord"}))
    settings = AppSettingsStore(path).settings
    assert settings.custom_themes is None
    assert settings.color_theme == "nord"
    assert not set(stored) & set(json.loads(path.read_text()))


def test_theme_font_and_contrast_validate_and_store_only_what_differs(tmp_path):
    store = AppSettingsStore(tmp_path / "app_settings.json")
    base = {"label": "Mine", "dark": _OWN_DARK, "light": _OWN_LIGHT}
    store.update({"custom_themes": {"custom-mine": {**base, "font": "serif", "contrast": "soft"}}})
    assert store.settings.custom_themes["custom-mine"] == {**base, "font": "serif", "contrast": "soft"}
    store.update({"custom_themes": {"custom-mine": {**base, "font": "system", "contrast": "normal"}}})
    assert store.settings.custom_themes["custom-mine"] == base
    for bad in ({"font": "comic"}, {"font": ["serif"]}, {"contrast": "loud"}, {"contrast": None}):
        with pytest.raises(ValueError, match="custom_themes (font|contrast) must be"):
            store.update({"custom_themes": {"custom-mine": {**base, **bad}}})


def test_appearance_migration_matches_the_pwa_default_pair():
    """The PWA paints exactly this pair as the stock palette."""
    source = (
        Path(__file__).resolve().parents[1] / "web" / "src" / "lib" / "colorThemes.ts"
    ).read_text(encoding="utf-8")
    default = source[source.index("id: DEFAULT_COLOR_THEME"):]
    for mode, pair in (("dark", _DEFAULT_DARK), ("light", _DEFAULT_LIGHT)):
        values = re.findall(r"#[0-9a-f]{6}", re.search(rf"{mode}: tokens\((.*)\)", default).group(1))
        assert {"bg": values[0], "fg": values[4]} == pair


def test_color_theme_persists_and_garbage_on_disk_loads_as_default(tmp_path):
    path = tmp_path / "app_settings.json"
    store = AppSettingsStore(path)
    assert store.appearance_payload()["color_theme"] == "default"
    store.update({"color_theme": "gruvbox"})
    assert json.loads(path.read_text())["color_theme"] == "gruvbox"
    assert AppSettingsStore(path).appearance_payload()["color_theme"] == "gruvbox"
    store.update({"color_theme": "default"})
    assert json.loads(path.read_text()).get("color_theme", "") == ""

    for garbage in ("no-such-theme", "custom-missing", ["nord"], 7):
        path.write_text(json.dumps({"color_theme": garbage}))
        assert AppSettingsStore(path).appearance_payload()["color_theme"] == "default"


def test_color_theme_ids_match_the_pwa_catalogue():
    """The PWA owns the palettes; the engine only knows which ids exist."""
    source = (
        Path(__file__).resolve().parents[1] / "web" / "src" / "lib" / "colorThemes.ts"
    ).read_text(encoding="utf-8")
    ids = re.findall(r"^    id: (?:'([a-z-]+)'|DEFAULT_COLOR_THEME),$", source, flags=re.MULTILINE)
    assert [theme or "default" for theme in ids] == list(COLOR_THEMES)
    assert "export const DEFAULT_COLOR_THEME = 'default'" in source


def test_custom_themes_survive_a_reload_and_a_bad_file_loads_with_none(tmp_path):
    path = tmp_path / "app_settings.json"
    theme = {
        "label": "Mine",
        "dark": {"bg": "#101018", "fg": "#e8e8f0", "link": "#80c0ff"},
        "light": {"bg": "#fdf6e3", "fg": "#2b2b2b"},
    }
    store = AppSettingsStore(path)
    store.update({"custom_themes": {"custom-mine": theme}, "color_theme": "custom-mine"})
    reloaded = AppSettingsStore(path)
    assert reloaded.settings.custom_themes == {"custom-mine": theme}
    assert reloaded.appearance_payload()["color_theme"] == "custom-mine"

    # The 40-character cap refuses, it does not cut: what is stored is what was sent.
    with pytest.raises(ValueError, match="1 to 40 printable characters"):
        store.update({"custom_themes": {"custom-mine": {**theme, "label": "x" * 41}}})
    assert store.settings.custom_themes == {"custom-mine": theme}
    store.update({"custom_themes": {"custom-mine": {**theme, "label": "x" * 40}}})
    assert store.settings.custom_themes["custom-mine"]["label"] == "x" * 40

    raw = json.loads(path.read_text())
    raw["custom_themes"]["custom-mine"]["dark"]["fg"] = "not-a-colour"
    path.write_text(json.dumps(raw))
    broken = AppSettingsStore(path)
    assert broken.settings.custom_themes is None
    assert broken.appearance_payload()["color_theme"] == "default"

