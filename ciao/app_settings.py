"""Runtime-mutable app settings persisted under the runtime root.

The env-backed :class:`ciao.config.CiaoConfig` stays the source of
defaults; this store holds the small set of knobs the PWA Settings →
Models tab can change at runtime (internal-routine models), plus the
durable operational state of the unattended backup service
(:mod:`ciao.backup_service`) — whether it is on or paused, and what it has
already pushed. Values are applied as an overlay onto the live
config object so call sites keep reading ``config.*`` and PATCHes take
effect without a restart. Empty string means "no override, use the
config/env default".

The source checkout is imported once from older workspace `.env` files.

The backup fields are the one part of this file that no env var and no
`CiaoConfig` attribute backs: the cadence is a named constant, and
whether a given machine backs up, and what it last managed to push, is
only knowable at runtime. They are read on every gate check rather than
cached, which is what lets a pause survive a restart and a resume take
effect on the next tick.

"""

from __future__ import annotations

import hashlib
import json
import math
import logging
import re
from dataclasses import asdict, dataclass, fields, replace
from pathlib import Path
from typing import Any, Callable, Mapping, TypeGuard

from ciao import provider_registry
from ciao.config import PERMISSION_MODES

logger = logging.getLogger(__name__)


def _clean_provider_map(raw: object) -> dict[str, str]:
    """Normalize a ``{provider: value}`` map, dropping junk."""
    if not isinstance(raw, dict):
        return {}
    known = set(provider_registry.provider_ids())
    return {
        str(provider_id): str(value).strip()
        for provider_id, value in raw.items()
        if str(provider_id) in known and isinstance(value, str) and value.strip()
    }


_KEYBOARD_SHORTCUT_IDS = {
    "newChat", "archiveChat", "toggleSidebar", "modelPicker",
    "fontIncrease", "fontDecrease", "closeChat", "previousChat", "nextChat",
    "recentChats",
    "quickActions",
    "splitChat", "focusPaneLeft", "focusPaneRight",
    *(f"workspace{i}" for i in range(1, 10)),
}


def _clean_default_modes(raw: object) -> dict[str, str]:
    """Normalize a ``{provider: mode}`` map, dropping junk and bad modes."""
    if not isinstance(raw, dict):
        return {}
    known = set(provider_registry.provider_ids())
    return {
        str(provider_id): str(mode).strip()
        for provider_id, mode in raw.items()
        if str(provider_id) in known
        and isinstance(mode, str)
        and mode.strip() in PERMISSION_MODES
    }


# Every per-provider nested map, with the cleaner that normalizes it. One
# table rather than a `nested_fields` set, a parallel key tuple, and a third
# `if key in {...}` branch in `update`: those three had already drifted —
# `provider_default_modes` was missing from the set, so it landed in
# `string_fields` and survived a reload only because the dict failed the
# incidental `isinstance(value, str)` check. A new knob added to one list and
# not the others is silently dropped on every restart, with no error anywhere.
_NESTED_CLEANERS: dict[str, Callable[[object], dict[str, str]]] = {
    "provider_default_models": _clean_provider_map,
    "provider_default_thinking": _clean_provider_map,
    "provider_insights_models": _clean_provider_map,
    "provider_default_modes": _clean_default_modes,
}
_BOOLEAN_FIELDS = {
    "backup_enabled",
    "backup_paused",
    "font_scale_migrated",
    "legacy_env_imported",
}
# Bookkeeping the store owns; a PATCH never sets it.
_INTERNAL_FIELDS = {"font_scale_migrated", "legacy_env_imported"}
# Booleans whose default is False and that are only written once true, so a
# file never grows keys that say nothing.
_SPARSE_BOOLEANS = {"font_scale_migrated", "legacy_env_imported"}


# Retired workspace `.env` variables and the setting each one became. Imported
# once by `import_legacy_env`, then no longer read.
LEGACY_ENV_SETTINGS: dict[str, str] = {
    "CIAO_APP_REPO": "app_repo",
}


# Apple's on-device model used to be an insights option. It is gone, so a
# stored sentinel reads as Automatic instead of reaching a provider as a
# literal model id ("there's an issue with the selected model (apple)").
_RETIRED_MODEL_IDS = frozenset({"apple", "apfel"})


def _drop_retired_models(settings: "AppSettings") -> None:
    if settings.provider_insights_models:
        settings.provider_insights_models = {
            provider: model
            for provider, model in settings.provider_insights_models.items()
            if model.strip().lower() not in _RETIRED_MODEL_IDS
        } or None


def _default_model_settings(config: object, descriptor: object) -> Any:
    """This provider's default-model settings dataclass on ``config``, if present.

    Returns ``None`` when the provider declares no default-model setting, or
    when the config object simply does not carry it — settings overlays run
    against duck-typed configs in tests and during bootstrap, and a missing
    attribute means "nothing to set", not a failure.
    """
    attr = getattr(descriptor, "default_model_settings_attr", "")
    if not attr:
        return None
    return getattr(config, attr, None)



@dataclass(slots=True)
class AppSettings:
    """One value per overridable knob; empty string = use config default.

    The per-provider maps are the exception: the set of runtime providers is
    dynamic, so each nests a per-provider value rather than a scalar per
    provider.
    """

    # The unattended backup service (ciao/backup_service.py). `backup_enabled`
    # is the owner's standing decision and defaults on for existing installs,
    # so they keep the branch push they have always had; a genuinely new
    # install is seeded to false at setup and enables backup explicitly (the
    # backup settings and the guided setup). `backup_paused` is a hold they can
    # lift. The three timestamps/commit below are the service's own record of
    # what it has already done.
    #
    # Operational metadata only — never a note, a path inside the vault, or any
    # other content. The vault is the user's; this file is a dotfile next to the
    # lock, so the one thing it may not become is a second copy of their data.
    backup_enabled: bool = True
    backup_paused: bool = False
    backup_last_attempt_at: str = ""
    backup_last_success_at: str = ""
    backup_last_success_commit: str = ""
    backup_remote: str = ""

    # Per-runtime-provider default model for new chats, keyed by provider id.
    # There is no env-backed default: a missing entry means the provider's own
    # catalog default applies.
    #
    # A nested map rather than a scalar per provider, so a new provider costs a
    # registry entry instead of a field threaded through the settings route and
    # the PWA.
    provider_default_models: dict[str, str] | None = None
    disabled_providers: tuple[str, ...] = ()

    # Per-provider default execution (permission) mode for new chats. Missing
    # entry = the env-backed ``claude_mode`` (auto), for every provider. Same
    # nested-map rationale as ``provider_default_models``.
    provider_default_modes: dict[str, str] | None = None

    # Per-provider default thinking level for new chats. Missing entry = the
    # provider's own default ("auto").
    provider_default_thinking: dict[str, str] | None = None

    # Per-provider Session insights model. Missing entry = the source chat's model.
    provider_insights_models: dict[str, str] | None = None

    # Browser keyboard behavior is engine-owned so a person's clients share it.
    keyboard_shortcuts: dict[str, str] | None = None
    keyboard_send_mode: str = ""

    # Appearance preferences are engine-wide so every device agrees. "" and
    # 0.0 mean "never stored": the first browser to load seeds theme from its
    # own local value, after which the engine wins. An unset font_scale is the
    # PWA's shipped default and is never seeded.
    # "dark", "light" or "system" (resolved per device from its OS).
    theme: str = ""
    # color_theme: "" = the default palette, else an id from COLOR_THEMES or a
    # key of custom_themes.
    color_theme: str = ""
    # custom_themes: the person's own themes as {id: {"label", "dark", "light"}},
    # each side {"bg", "fg"} plus optional ink colours, all '#rrggbb', and
    # optionally "font" (serif or mono) and "contrast" (soft). The
    # server checks shape only; the PWA derives the surfaces and keeps the
    # result readable (WCAG AA, lib/contrast.ts).
    custom_themes: dict[str, dict[str, object]] | None = None
    font_scale: float = 0.0

    # Absolute path of the Ciaobot source checkout that Restart redeploys from; "" = the checkout the running engine lives in, if any. Was
    # CIAO_APP_REPO.
    app_repo: str = ""

    # Whether the retired `.env` variables in LEGACY_ENV_SETTINGS have been
    # imported. Set on the first start that runs the import, whatever it found,
    # so a value later cleared in Settings is never brought back from `.env`.
    legacy_env_imported: bool = False
    # Whether the stored font_scale was written by an engine whose default is
    # DEFAULT_FONT_SCALE. A 1.2 without it is the pre-#2707 shipped default,
    # moved once on load by _migrate_legacy_font_scale (#2715).
    font_scale_migrated: bool = False


THEMES = ("dark", "light", "system")
DEFAULT_COLOR_THEME = "default"
# The named palettes of web/src/lib/colorThemes.ts, which owns the colours; a
# test holds the two lists together.
COLOR_THEMES = (
    DEFAULT_COLOR_THEME,
    "solarized",
    "gruvbox",
    "dracula",
    "nord",
    "catppuccin",
    "tokyo-night",
    "rose-pine",
    "one",
    "matrix",
    "amber",
    "synthwave",
    "cyberpunk",
    "hot-dog-stand",
    "eight-bit",
)
_BODY_FONTS = ("serif", "mono")
MIN_FONT_SCALE = 0.8
MAX_FONT_SCALE = 1.5
FONT_SCALE_STEP = 0.05
# Mirrors DEFAULT_FONT_SCALE in web/src/composables/useFontScale.ts.
DEFAULT_FONT_SCALE = 1.15
# The shipped default before #2707; stored by every install that loaded the PWA.
_LEGACY_DEFAULT_FONT_SCALE = 1.2


def _valid_font_scale(value: object) -> TypeGuard[int | float]:
    """A number inside the Settings range that sits on a 0.05 step."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        number = float(value)  # an int beyond float range raises OverflowError
    except OverflowError:
        return False
    if not math.isfinite(number) or not MIN_FONT_SCALE - 1e-9 <= number <= MAX_FONT_SCALE + 1e-9:
        return False
    steps = (number - MIN_FONT_SCALE) / FONT_SCALE_STEP
    return abs(steps - round(steps)) < 1e-6


_HEX_COLOR = re.compile(r"#[0-9a-fA-F]{6}")
_COLOR_MODES = ("dark", "light")


def _clean_custom_colors(value: object) -> dict[str, dict[str, str]] | None:
    """``value`` as ``{mode: {bg, fg}}`` with lowercase hex, else ``None``.

    Returns ``None`` for anything malformed (an unknown mode, a missing or
    extra key, a value that is not ``#rrggbb``) and for an empty map.
    """
    if not isinstance(value, dict):
        return None
    cleaned: dict[str, dict[str, str]] = {}
    for mode, pair in value.items():
        if mode not in _COLOR_MODES or not isinstance(pair, dict) or set(pair) != {"bg", "fg"}:
            return None
        if not all(isinstance(c, str) and _HEX_COLOR.fullmatch(c) for c in pair.values()):
            return None
        cleaned[mode] = {"bg": pair["bg"].lower(), "fg": pair["fg"].lower()}
    return cleaned or None


_USER_THEME_ID = re.compile(r"custom-[a-z0-9]+(?:-[a-z0-9]+)*")
USER_THEME_ID_MAX = 48
USER_THEME_LABEL_MAX = 40
USER_THEMES_MAX = 24
_USER_THEME_KEYS = {"label", "dark", "light", "font", "contrast"}
_INK_ROLES = ("heading", "emphasis", "code", "link", "project", "workspace")


def _clean_user_palette(value: object) -> dict[str, str] | None:
    """One side of a theme: ``bg`` and ``fg``, plus any of the ink roles."""
    if not isinstance(value, dict) or not {"bg", "fg"} <= set(value):
        return None
    if not set(value) <= {"bg", "fg", *_INK_ROLES}:
        return None
    if not all(isinstance(c, str) and _HEX_COLOR.fullmatch(c) for c in value.values()):
        return None
    return {key: value[key].lower() for key in ("bg", "fg", *_INK_ROLES) if key in value}


def _clean_custom_themes(value: object) -> dict[str, dict[str, object]] | None:
    """``value`` as ``{id: {label, dark, light}}``, else raise ``ValueError``.

    The label is the only free text: it is trimmed, must be printable and is
    refused (not cut) when longer than :data:`USER_THEME_LABEL_MAX`, so what is
    stored is exactly what was sent. An empty map is ``None``.
    """
    if not isinstance(value, dict):
        raise ValueError("custom_themes must be an object")
    if len(value) > USER_THEMES_MAX:
        raise ValueError(f"custom_themes holds at most {USER_THEMES_MAX} themes")
    cleaned: dict[str, dict[str, object]] = {}
    for theme_id, theme in value.items():
        if (
            not isinstance(theme_id, str)
            or len(theme_id) > USER_THEME_ID_MAX
            or not _USER_THEME_ID.fullmatch(theme_id)
        ):
            raise ValueError("custom_themes ids must look like custom-my-theme")
        if not isinstance(theme, dict) or not {"label", "dark", "light"} <= set(theme) <= _USER_THEME_KEYS:
            raise ValueError("custom_themes entries must be {label, dark, light} plus optional font, contrast")
        label = theme["label"].strip() if isinstance(theme["label"], str) else ""
        if not label or len(label) > USER_THEME_LABEL_MAX or not label.isprintable():
            raise ValueError(
                f"custom_themes labels must be 1 to {USER_THEME_LABEL_MAX} printable characters"
            )
        dark = _clean_user_palette(theme["dark"])
        light = _clean_user_palette(theme["light"])
        if dark is None or light is None:
            raise ValueError(
                "custom_themes sides must be {bg, fg} hex colours plus optional "
                f"{', '.join(_INK_ROLES)}"
            )
        entry: dict[str, object] = {"label": label, "dark": dark, "light": light}
        # The defaults are not stored, so a theme without them reads the same.
        if theme.get("font", "system") != "system":
            if theme["font"] not in _BODY_FONTS:
                raise ValueError("custom_themes font must be system, serif or mono")
            entry["font"] = theme["font"]
        if theme.get("contrast", "normal") != "normal":
            if theme["contrast"] != "soft":
                raise ValueError("custom_themes contrast must be normal or soft")
            entry["contrast"] = "soft"
        cleaned[theme_id] = entry
    return cleaned or None


def _known_color_theme(settings: AppSettings) -> bool:
    theme = settings.color_theme
    return theme in COLOR_THEMES or theme in (settings.custom_themes or {})


def _parse_settings(raw: object) -> AppSettings:
    """``raw`` (the decoded JSON file) as validated settings. No side effects."""
    settings = AppSettings()
    if not isinstance(raw, dict):
        return settings
    string_fields = {
        field.name
        for field in fields(AppSettings)
        if field.name not in _NESTED_CLEANERS
        and field.name not in _BOOLEAN_FIELDS
        and field.name not in {"font_scale", "custom_themes", "disabled_providers"}
    }
    for key, value in raw.items():
        if key in string_fields and isinstance(value, str):
            setattr(settings, key, value.strip())
    for key in _BOOLEAN_FIELDS:
        if isinstance(raw.get(key), bool):
            setattr(settings, key, raw[key])
    disabled = raw.get("disabled_providers")
    if isinstance(disabled, list):
        settings.disabled_providers = tuple(p for p in provider_registry.provider_ids() if p in disabled)
    for key, cleaner in _NESTED_CLEANERS.items():
        cleaned = cleaner(raw.get(key))
        if cleaned:
            setattr(settings, key, cleaned)
    shortcuts = raw.get("keyboard_shortcuts")
    if isinstance(shortcuts, dict):
        settings.keyboard_shortcuts = {
            key: value for key, value in shortcuts.items()
            if isinstance(key, str) and isinstance(value, str)
        } or None
    # A hand-edited file can hold any JSON type; membership tests on a list or
    # dict would raise TypeError, so anything not a known string is the default.
    if not isinstance(settings.keyboard_send_mode, str) or settings.keyboard_send_mode not in {
        "", "modifier", "enter"
    }:
        settings.keyboard_send_mode = ""
    if settings.theme not in THEMES:
        settings.theme = ""
    # A hand-edited file with one bad theme loads with none of its own themes.
    try:
        settings.custom_themes = _clean_custom_themes(raw.get("custom_themes") or {})
    except ValueError:
        settings.custom_themes = None
    if settings.color_theme == DEFAULT_COLOR_THEME or not _known_color_theme(settings):
        settings.color_theme = ""
    raw_scale = raw.get("font_scale")
    if _valid_font_scale(raw_scale):
        settings.font_scale = round(float(raw_scale), 2)
    _drop_retired_models(settings)
    return settings


def read_app_settings(path: Path) -> AppSettings:
    """The settings stored at ``path``, read without writing anything.

    For :meth:`CiaoConfig.from_env`, which runs in read-only diagnostics too:
    the store's own load may rewrite the file to finish a migration.
    """
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return AppSettings()
    except (OSError, ValueError):
        return AppSettings()
    return _parse_settings(raw)


def _migrate_global_insights_model(raw: dict, settings: AppSettings) -> bool:
    """Move the retired global ``insights_model`` into its provider's slot.

    The one global override sent every chat's memory pass through one provider
    (``opencode:<id>`` for opencode, a bare id for Claude). It is now chosen per
    provider, so the stored choice lands on the provider it named, unless that
    provider already has its own. Returns whether the file needs rewriting.
    """
    if "insights_model" not in raw:
        return False
    legacy = raw["insights_model"]
    model = legacy.strip() if isinstance(legacy, str) else ""
    if not model or model.lower() in _RETIRED_MODEL_IDS:
        return True
    provider, sep, rest = model.partition(":")
    if sep and provider == "opencode":
        model = rest.strip()
    else:
        provider = "claude"
    current = dict(settings.provider_insights_models or {})
    if model and provider not in current:
        current[provider] = model
        settings.provider_insights_models = _clean_provider_map(current) or None
    return True


def _migrate_legacy_font_scale(settings: AppSettings) -> bool:
    """Move a stored pre-#2707 default (1.2) to DEFAULT_FONT_SCALE, once.

    A user who deliberately chose 1.2 is moved too: 1.2 was every install's
    default until then, so the two cannot be told apart. Returns whether the
    file needs rewriting.
    """
    if settings.font_scale_migrated or settings.font_scale != _LEGACY_DEFAULT_FONT_SCALE:
        return False
    settings.font_scale = DEFAULT_FONT_SCALE
    settings.font_scale_migrated = True
    return True


_MIGRATED_THEME_ID = "custom-my-theme"
_MIGRATED_THEME_LABEL = "My theme"
_RETIRED_APPEARANCE_KEYS = ("custom_colors", "text_contrast", "body_font")
# The default palette's own pair, for a mode the person never customised. The
# PWA paints this exact pair as the stock palette, so that mode looks as before.
_DEFAULT_PAIRS = {
    "dark": {"bg": "#1a1a2e", "fg": "#e8e8f0"},
    "light": {"bg": "#f4f4fa", "fg": "#1a1a2e"},
}


def _migrate_appearance_into_theme(raw: dict, settings: AppSettings) -> bool:
    """Move the retired global colours, text contrast and body font into a theme.

    They become one selected theme of the person's own, made from the default
    palette. Soft contrast never dimmed custom colours, so it is dropped when
    there are any and the chosen text colour stays exact. No ink is set: links,
    code and names keep the colours they had. Returns whether the file needs
    rewriting.
    """
    if not any(key in raw for key in _RETIRED_APPEARANCE_KEYS):
        return False
    colors = _clean_custom_colors(raw.get("custom_colors"))
    extras: dict[str, object] = {}
    if raw.get("body_font") in _BODY_FONTS:
        extras["font"] = raw["body_font"]
    if raw.get("text_contrast") == "soft" and colors is None:
        extras["contrast"] = "soft"
    if colors is None and not extras:
        return True
    themes = dict(settings.custom_themes or {})
    if colors is None and settings.color_theme:
        # Only pre-release builds stored a colour theme next to these settings.
        # Its own theme takes them over; a built-in one has no place for them.
        if settings.color_theme in themes:
            themes[settings.color_theme] = {**themes[settings.color_theme], **extras}
            settings.custom_themes = themes
        return True
    if _MIGRATED_THEME_ID not in themes and len(themes) >= USER_THEMES_MAX:
        return True
    pairs = colors or {}
    themes[_MIGRATED_THEME_ID] = {
        "label": _MIGRATED_THEME_LABEL,
        **{mode: dict(pairs.get(mode, _DEFAULT_PAIRS[mode])) for mode in _COLOR_MODES},
        **extras,
    }
    settings.custom_themes = themes
    settings.color_theme = _MIGRATED_THEME_ID
    return True


def needs_new_install_backup_seed(path: Path) -> bool:
    """Whether ``path`` still has no explicit backup decision.

    Checked before constructing :class:`AppSettingsStore`, because loading it
    runs schema migrations that rewrite the file: asking "may I seed?" must not
    change the bytes of a settings file that already carries the owner's
    choice. An unreadable or non-object file is not eligible either.
    """
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return True
    except (OSError, ValueError):
        return False
    return isinstance(raw, dict) and not isinstance(raw.get("backup_enabled"), bool)


class AppSettingsStore:
    """JSON-file-backed store for :class:`AppSettings`."""

    def __init__(self, path: Path) -> None:
        self._path = path
        self._explicit_fields: set[str] = set()
        self.settings = self._load()
        # Per-provider default models captured on the first apply_to_config()
        # call, so clearing an override restores the original value.
        self._defaults: dict[str, str] | None = None

    def _load(self) -> AppSettings:
        try:
            raw = json.loads(self._path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            # Absent is healthy: a new install has no choices yet, and the
            # documented defaults are the answer.
            return AppSettings()
        except (OSError, ValueError):
            logger.warning("Unreadable app settings at %s; using defaults", self._path)
            return AppSettings()
        if isinstance(raw, dict):
            self._explicit_fields.update(
                key for key in _BOOLEAN_FIELDS if isinstance(raw.get(key), bool)
            )
        settings = _parse_settings(raw)
        migrated = isinstance(raw, dict) and _migrate_global_insights_model(raw, settings)
        migrated = _migrate_legacy_font_scale(settings) or migrated
        migrated = (isinstance(raw, dict) and _migrate_appearance_into_theme(raw, settings)) or migrated
        if migrated:
            self.settings = settings
            try:
                self._save()
            except OSError:
                logger.warning("Could not rewrite migrated app settings at %s", self._path)
        return settings

    def _save(self) -> None:
        payload = {}
        for key, value in asdict(self.settings).items():
            if (key in _BOOLEAN_FIELDS and key not in _SPARSE_BOOLEANS) or value:
                payload[key] = value
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._path.write_text(
            json.dumps(payload, indent=2) + "\n", encoding="utf-8", newline=""
        )

    def update(self, changes: dict[str, object]) -> AppSettings:
        """Validate and persist a partial update; returns the new settings.

        Unknown keys are ignored. Raises ``ValueError`` on a bad engine
        value so the API route can 400 instead of persisting garbage.
        """
        known = {f.name for f in fields(AppSettings)} - _INTERNAL_FIELDS
        # Built on a copy and swapped in only once every key validated, so a
        # 400 on one key never leaves an earlier key of the same PATCH applied
        # in memory (shown by the next GET, persisted by the next save).
        updated = replace(self.settings)
        explicit: set[str] = set()
        for key, value in changes.items():
            if key not in known:
                continue
            if key == "disabled_providers":
                if not isinstance(value, list) or any(
                    not isinstance(p, str) or not provider_registry.is_provider(p) for p in value
                ):
                    raise ValueError("disabled_providers must be a list of provider ids")
                updated.disabled_providers = tuple(p for p in provider_registry.provider_ids() if p in value)
                continue
            if key in _BOOLEAN_FIELDS:
                if not isinstance(value, bool):
                    raise ValueError(f"{key} must be a boolean")
                setattr(updated, key, value)
                explicit.add(key)
                continue
            if key in _NESTED_CLEANERS:
                if not isinstance(value, dict):
                    raise ValueError(f"{key} must be an object")
                # Modes carry a closed vocabulary, so a bad one is a 400 rather
                # than a value the cleaner silently drops. The cleaner itself
                # still comes from the table — carving this key out of it was
                # exactly the drift the table exists to prevent.
                if key == "provider_default_modes":
                    unknown = sorted(
                        str(mode)
                        for mode in value.values()
                        if not isinstance(mode, str)
                        or (mode.strip() and mode.strip() not in PERMISSION_MODES)
                    )
                    if unknown:
                        raise ValueError(
                            f"{key} entries must be one of {', '.join(PERMISSION_MODES)}"
                        )
                setattr(updated, key, _NESTED_CLEANERS[key](value))
                continue
            if key == "keyboard_shortcuts":
                if not isinstance(value, dict):
                    raise ValueError("keyboard_shortcuts must be an object")
                cleaned: dict[str, str] = {}
                for shortcut_id, binding in value.items():
                    if not isinstance(shortcut_id, str) or not isinstance(binding, str):
                        raise ValueError("keyboard_shortcuts entries must be strings")
                    if shortcut_id not in _KEYBOARD_SHORTCUT_IDS:
                        raise ValueError(f"Unknown keyboard shortcut: {shortcut_id}")
                    if binding != "disabled" and not re.fullmatch(
                        r"(?:Digit[1-9]|(?:(?:Alt|Ctrl|Mod|Shift)\+){1,4}[A-Za-z0-9]+)", binding
                    ):
                        raise ValueError(f"Invalid keyboard shortcut: {binding}")
                    cleaned[shortcut_id] = binding
                updated.keyboard_shortcuts = cleaned or None
                continue
            if key == "keyboard_send_mode":
                if not isinstance(value, str) or value not in {"modifier", "enter"}:
                    raise ValueError("keyboard_send_mode must be modifier or enter")
                updated.keyboard_send_mode = "enter" if value == "enter" else ""
                continue
            if key == "theme":
                if not isinstance(value, str) or value not in THEMES:
                    raise ValueError("theme must be dark, light or system")
                updated.theme = value
                continue
            if key == "color_theme":
                # Checked after the loop: the same update may add the theme it names.
                if not isinstance(value, str):
                    raise ValueError("color_theme must be a string")
                updated.color_theme = "" if value == DEFAULT_COLOR_THEME else value
                continue
            if key == "custom_themes":
                updated.custom_themes = None if value is None else _clean_custom_themes(value)
                continue
            if key == "font_scale":
                if not _valid_font_scale(value):
                    raise ValueError(
                        f"font_scale must be a multiple of {FONT_SCALE_STEP} "
                        f"between {MIN_FONT_SCALE} and {MAX_FONT_SCALE}"
                    )
                updated.font_scale = round(float(value), 2)
                updated.font_scale_migrated = True
                continue
            if not isinstance(value, str):
                raise ValueError(f"{key} must be a string")
            value = value.strip()
            if key == "app_repo" and value and not Path(value).expanduser().is_absolute():
                raise ValueError("app_repo must be an absolute path")
            setattr(updated, key, value)
        if updated.color_theme and not _known_color_theme(updated):
            if "color_theme" in changes:
                raise ValueError(
                    f"color_theme must be one of {', '.join(COLOR_THEMES)} or a custom theme id"
                )
            # The theme in use was deleted: fall back to the default palette.
            updated.color_theme = ""
        _drop_retired_models(updated)
        self.settings = updated
        self._explicit_fields.update(explicit)
        self._save()
        return self.settings

    def seed_new_install_backup_default(self) -> bool:
        """Persist the opt-out default for a new install without overriding choice.

        Only a genuinely new installation reaches this: the caller has already
        checked the lifecycle receipt and the first-setup classification, and
        an operator's explicit value wins here. A settings file that exists but
        cannot be parsed is left alone rather than replaced with defaults.
        """
        if "backup_enabled" in self._explicit_fields:
            return False
        if self._path.exists():
            try:
                raw = json.loads(self._path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return False
            if not isinstance(raw, dict):
                return False
        self.update({"backup_enabled": False})
        return True

    def appearance_payload(self) -> dict[str, object]:
        """The engine-wide appearance preferences plus a content revision.

        ``theme`` is ``None`` until a browser first stores one, which is the
        signal for that browser to seed it. ``font_scale`` is ``None`` while it
        is the PWA's shipped default; a browser never seeds it.
        """
        body: dict[str, object] = {
            "theme": self.settings.theme or None,
            "color_theme": self.settings.color_theme or DEFAULT_COLOR_THEME,
            "custom_themes": self.settings.custom_themes or {},
            "font_scale": self.settings.font_scale or None,
        }
        digest = hashlib.sha256(
            json.dumps(body, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        return {**body, "revision": digest}

    def import_legacy_env(self, legacy: Mapping[str, str]) -> list[str]:
        """Copy the retired `.env` server variables into Settings, once.

        ``legacy`` is the raw values ``CiaoConfig.from_env`` saw for the keys of
        :data:`LEGACY_ENV_SETTINGS`. The first start that runs this imports every
        usable value and records that it ran, so a later start never imports
        again: a value changed or cleared in Settings stays that way while the
        variable is still in `.env`. Returns the names imported.
        """
        if self.settings.legacy_env_imported:
            return []
        imported: list[str] = []
        for name in LEGACY_ENV_SETTINGS:
            raw = str(legacy.get(name, "") or "").strip()
            if not raw:
                continue
            self.settings.app_repo = str(Path(raw).expanduser().resolve())
            imported.append(name)
        self.settings.legacy_env_imported = True
        self._explicit_fields.add("legacy_env_imported")
        self._save()
        if imported:
            logger.warning(
                "%s no longer read from .env; imported into Settings once. "
                "Remove them from .env.",
                ", ".join(imported),
            )
        return imported

    def apply_to_config(self, config) -> None:
        """Overlay settings onto the live ``CiaoConfig`` object.

        The first call snapshots the per-provider default models so a later
        call with a cleared (empty) setting restores the original default
        instead of keeping a stale override.
        """
        if self._defaults is None:
            self._defaults = {}
            for descriptor in provider_registry.descriptors():
                # A config object that predates this provider (or a duck-typed
                # stand-in) simply has no default to snapshot.
                current = _default_model_settings(config, descriptor)
                if current is None:
                    continue
                self._defaults[f"{descriptor.id}_default_model"] = getattr(
                    current, "default_model", ""
                )
        d = self._defaults
        s = self.settings
        config.app_repo = Path(s.app_repo).expanduser().resolve() if s.app_repo else None
        # Per-provider default models / thinking / routine models have no
        # env-backed default; absence means "use the provider's own default".
        config.provider_default_models = dict(s.provider_default_models or {})
        config.disabled_providers = s.disabled_providers
        config.provider_default_thinking = dict(s.provider_default_thinking or {})
        config.provider_insights_models = dict(s.provider_insights_models or {})
        # Modes carry the PWA-facing "manual" through as the BridgeMode
        # "normal" the providers understand.
        config.provider_default_modes = {
            provider: ("normal" if mode == "manual" else mode)
            for provider, mode in (s.provider_default_modes or {}).items()
        }
        for descriptor in provider_registry.descriptors():
            current = _default_model_settings(config, descriptor)
            if current is None:
                continue
            default = (s.provider_default_models or {}).get(descriptor.id, "")
            setattr(
                config,
                descriptor.default_model_settings_attr,
                replace(
                    current,
                    default_model=default
                    or d.get(f"{descriptor.id}_default_model", ""),
                ),
            )
