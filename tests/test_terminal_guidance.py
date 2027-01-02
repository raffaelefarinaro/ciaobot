"""Drift tests for the terminal and install/settings capability guidance.

The guidance is prose, so these tests pin the facts it has to keep true
rather than its sentences: the MCP command names the Settings inventory
actually hands the user, the Settings tab labels the app actually renders,
the label the terminal button actually carries, and the boundaries a
needs-action command keeps. None of them is a snapshot of the wording, and none
of them is skipped.
"""

from __future__ import annotations

import re
from pathlib import Path

import ciao
import pytest
from ciao.mcp_server import OPERATIONS_BY_NAME

STOCK = Path(ciao.__file__).parent / "stock"
CAPABILITIES = STOCK / "skills" / "ciao-capabilities"
REPO = Path(__file__).resolve().parents[1]

#: Where the guidance must not send a user. The settings sidebar renders no
#: tab called Home — it renders General — and Automations is a page of its
#: own rather than a tab. The general check below covers both arrows; this
#: list names the paths that were actually wrong.
WRONG_SETTINGS_PATHS = ("Settings → Home", "Settings -> Home", "Settings → Automations")

#: Claims that would mislead about what the terminal and the offer do.
WRONG_TERMINAL_CLAIMS = (
    "Repository section",
    "the agent cannot offer",
    "executes the command",
    "safe to run",
    "the card holds the token",
)

#: The boundaries the offer keeps, in the words the guidance uses for them:
#: the card types the text only on the user's click and never presses Enter,
#: it never runs anything, it never brings the shell's output back, the
#: engine has not checked the text, and the provider's own transcript may
#: still hold the tool arguments — so the guidance never promises that a
#: suggested command leaves no trace. ("Never unlocks" used to be one of
#: them: the terminal used to ask for the password again, and the card had no
#: business doing that. There is no unlock secret any more, so the boundary
#: that still matters is the one above.)
OFFER_BOUNDARIES = (
    "never runs",
    "press",
    "Enter",
    "never brings",
    "output",
    "has not checked",
    "transcript",
    "never promise",
)


def _reference(name: str) -> str:
    return (CAPABILITIES / "references" / name).read_text(encoding="utf-8")


def _skill() -> str:
    return (CAPABILITIES / "SKILL.md").read_text(encoding="utf-8")


def _section(text: str, heading: str) -> str:
    """The body of one ``##`` section."""
    start = text.index(f"## {heading}")
    body = text[start + len("## ") :]
    end = body.find("\n## ")
    return body if end == -1 else body[:end]


def _settings_tab_labels() -> set[str]:
    """The labels the settings sidebar renders."""
    nav = (REPO / "web" / "src" / "lib" / "settingsNav.ts").read_text(encoding="utf-8")
    # Read the English source strings of route entries, excluding group names,
    # extension anchors and external resources that also have labels.
    groups = nav.split("export const SETTINGS_NAV_GROUPS =")[1].split("export const SETTINGS_NAV =")[0]
    labels = set(re.findall(r"\bitem\('[^']+',\s*[^,]+,\s*'([^']+)'", groups))
    assert len(labels) == len(re.findall(r"\bitem\(", groups)) > 0, (
        "each settings route must expose its English label"
    )
    return labels


def _terminal_button_label() -> str:
    """The label the terminal button actually carries."""
    button = (REPO / "web" / "src" / "components" / "BrowserTerminalButton.vue").read_text(
        encoding="utf-8"
    )
    labels = re.findall(r">\{\{ t\('([^']+)'\) \}\}</button>", button)
    assert len(labels) == 1, "expected one translated terminal button label"
    return str(labels[0])


def _inventory_command_names(monkeypatch: pytest.MonkeyPatch) -> set[str]:
    """The MCP command names the Settings MCP buttons type for the user.

    Taken from the backend constants the buttons use, so a command the
    buttons start typing has to be documented.
    """
    # Settings -> MCP servers and Chat details render one button per agent that
    # types the agent's launch command (`mcp_command` in /api/settings/providers)
    # and then the follow-up input `mcp_slash`.
    from ciao import setup_status
    from ciao import opencode_cli as opencode

    # The bare form, as the server hands it out when the user's terminal
    # resolves the binary.
    monkeypatch.setattr("ciao.tool_path.resolve_on_terminal_path", lambda cmd: f"/usr/bin/{cmd}")
    return {
        setup_status.claude_launch_command(""),
        opencode.opencode_launch_command(""),
        setup_status.MCP_SLASH_COMMAND,
        opencode.OPENCODE_MCP_SLASH,
    }


def test_settings_inventory_commands_are_the_ones_the_guidance_names(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The guidance must name the commands the Settings panel hands out."""
    emitted = _inventory_command_names(monkeypatch)
    assert emitted, "the inventory hands out no MCP command"
    guidance = _reference("install-and-settings.md")
    missing = sorted(command for command in emitted if command not in guidance)
    assert not missing, f"the guidance does not name {missing}"


def test_guidance_names_every_settings_tab_the_sidebar_renders() -> None:
    """Every real tab label is usable in the guidance."""
    guidance = _reference("install-and-settings.md")
    missing = sorted(label for label in _settings_tab_labels() if label not in guidance)
    assert not missing, f"the guidance never names the {missing} tab"


def test_every_settings_path_names_a_real_tab() -> None:
    """A settings path has to start with a tab the sidebar really renders.

    Both arrow forms are checked, because the guidance is written by hand
    and the ASCII arrow has crept in before.
    """
    labels = _settings_tab_labels()
    guidance = "\n".join(
        path.read_text(encoding="utf-8")
        for path in sorted((CAPABILITIES / "references").glob("*.md"))
    )
    heads = re.findall(r"(?<!System )Settings (?:→|->) (?=([A-Za-z][^\n]*))", guidance)
    assert heads, "no settings path to check"
    unknown = sorted({head[:40] for head in heads if not any(
        # A label can end in punctuation, as in Connections (MCP).
        re.match(re.escape(label) + r"(?!\w)", head) for label in labels
    )})
    assert not unknown, f"these settings paths name no real tab: {unknown}"


def test_the_paths_point_at_the_tab_the_sidebar_renders() -> None:
    """The real tab is named, and the Automations page stays findable."""
    guidance = _reference("install-and-settings.md")
    for wrong in WRONG_SETTINGS_PATHS:
        assert wrong not in guidance, f"{wrong!r} is not a path in the app"
    assert "Settings → General" in guidance
    assert "Automations" in guidance, "the Automations page still has to be findable"


def test_terminal_guidance_avoids_misleading_claims() -> None:
    """The terminal and the offer keep the boundaries they promise."""
    guidance = _reference("terminal.md")
    for claim in WRONG_TERMINAL_CLAIMS:
        assert claim not in guidance, f"{claim!r} misstates the terminal"
    skill = _skill()
    for claim in ("the agent cannot offer", "safe to run"):
        assert claim not in skill, f"{claim!r} misstates the offer"


def test_terminal_guidance_names_the_entry_the_app_offers() -> None:
    """The button label in the guidance is the label the component renders."""
    guidance = _reference("terminal.md")
    assert _terminal_button_label() in guidance


def test_the_offer_keeps_its_boundaries() -> None:
    """The offer is guidance the user acts on, and the guidance says so."""
    section = _section(_reference("terminal.md"), "Asking the user to run a command")
    missing = sorted(term for term in OFFER_BOUNDARIES if term not in section)
    assert not missing, f"the offer section never mentions {missing}"


def test_the_offer_is_registered_as_a_nonexecuting_operation() -> None:
    operation = OPERATIONS_BY_NAME["chat_needs_action"]
    assert operation.annotations.read_only_hint is True
    assert "chat_terminal_offer" not in OPERATIONS_BY_NAME


def _assert_mcp_recovery_location(index: str, settings: str) -> None:
    settings_mcp = "\n".join(
        line for line in settings.splitlines()
        if line.startswith((
            "- **Asked in a chat", "- **Say the next step", "- **MCP servers in Settings",
            "- **Adding a server", "- **Claude Code**", "- **OpenCode**",
            "- **A workspace's `.mcp.json`", "- **Reloading after a change",
            "- **The manual bridge", "- **Never report a step",
        ))
    )
    for text in (index, settings_mcp):
        visible = re.sub(r"\[([^\]]+)\]\(/settings/extensions#mcp\)", r"\1", text)
        assert "Settings → Connections (MCP)" in visible
    for text in (index, settings_mcp):
        assert not re.search(
            r"(?:mcp|sign[ -]in|auth(?:entication)?).{0,60}"
            r"(?:card|tile|above the composer|fold(?:ed|s|ing)?)\b",
            text, re.IGNORECASE,
        )


def _mcp_sources() -> tuple[str, str]:
    return (
        _section(_skill(), "Connecting providers"),
        _reference("install-and-settings.md"),
    )


def test_guidance_places_mcp_signin_in_chat_details_not_inline_cards() -> None:
    _assert_mcp_recovery_location(*_mcp_sources())


def test_the_needs_action_tool_teaches_every_kind_and_its_closed_values() -> None:
    """The agent only sees the tool description, so it must name every kind
    the agent may raise and every value a closed set accepts."""
    from ciao.chat_actions import _DEVICE_TOOLS, AGENT_ACTION_KINDS, RESTART_REASONS, SYSTEM_SETTINGS
    from ciao.execution_modes import MODE_RANK

    doc = OPERATIONS_BY_NAME["chat_needs_action"].description
    expected = {*AGENT_ACTION_KINDS, *SYSTEM_SETTINGS, *RESTART_REASONS, *_DEVICE_TOOLS, *MODE_RANK}
    missing = sorted(term for term in expected if not re.search(rf"\b{re.escape(term)}\b", doc))
    assert not missing, f"chat_needs_action never names {missing}"
    assert "provider_settings" in doc


def test_guidance_sends_agents_to_the_needs_action_tool() -> None:
    """Agents were told the card could not be raised, so they never raised it."""
    prompt = (STOCK.parent / "system_prompt.md").read_text(encoding="utf-8")
    offer = _section(_reference("terminal.md"), "Asking the user to run a command")
    for text in (prompt, offer, _section(_skill(), "Connecting providers")):
        assert "request_action" in text
    assert "action:'command', params:" in offer
    assert "cannot currently raise" not in offer
