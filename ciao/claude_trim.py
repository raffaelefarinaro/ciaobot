"""Catalog of Claude Code harness features Ciaobot trims from the model's context.

The Claude CLI ships built-in tools, bundled skills and feature switches that
Ciaobot does not want in a chat. Two reasons:

* The PWA owns scheduling, notifications and plan approval. Some CLI surfaces
  (cloud routines, harness-local loops, plan mode, push notifications) would
  bypass those, so they are denied for every workspace.
* Every tool definition and skill listing costs context on every turn, so
  features the workspace never uses are hidden to shrink each request.

Each option has a default. A workspace stores only the options it changed, as a
sparse ``claude_trim`` map of option key -> trimmed. Routine triggers
(``RemoteTrigger``, the ``schedule`` skill) are trimmed by default and can be
un-trimmed: they create claude.ai routines, which the user may want.

The loop family is different. Claude's own cron tools and interval wakeups
(``CronCreate``, ``CronDelete``, ``CronList``, ``ScheduleWakeup``) and the
bundled ``loop`` skill fire prompts on the harness's clock, outside Ciaobot's
schedules and wake turns. They are denied in every Claude chat, with no
Settings switch. So is ``Monitor``: its watch ends with the agent session, for
example on an engine restart, while a Ciaobot loop carries on. None of these are
catalog options: ``ALWAYS_DENIED_TOOLS`` and
``ALWAYS_DENIED_SKILLS`` apply ahead of the workspace's choices. A stored map
that still names a removed key loads without it.

Two levers apply to bundled skills. The adapter passes both to the CLI through
``_meta.claudeCode.options``: ``skillOverrides`` in the settings layer
hides a skill from the model's listing and slash-command picker. A
``Skill(<name>)`` deny rule blocks execution if one is re-enabled downstream;
deny alone is not enough, because a denied skill still appears in the listing
and the model burns a turn on an approval card for a tool it cannot run.
Plugin skills are not affected by ``skillOverrides``: uninstall the plugin or
shadow it with a same-named workspace skill. The ``CLAUDE_CODE_DISABLE_CRON``
environment variable on the adapter (``ciao/providers/acp/agents.py``) also
stops durable cron jobs in a project's ``.claude/scheduled_tasks.json`` from
firing, which a deny rule alone does not do.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal

TrimKind = Literal["tool", "skill", "setting"]

# Always denied in every Claude chat; no catalog entry, no Settings switch.
ALWAYS_DENIED_TOOLS: tuple[str, ...] = ("CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "Monitor")
ALWAYS_DENIED_SKILLS: tuple[str, ...] = ("loop",)
# Keys removed from the catalog. A stored or stale-client map may still name them: they are
# ignored (never stored, never a 400), like the other retired keys in the engine.
RETIRED_KEYS: frozenset[str] = frozenset({
    "tool:CronCreate",
    "tool:CronDelete",
    "tool:CronList",
    "tool:ScheduleWakeup",
    "skill:loop",
})


@dataclass(frozen=True)
class TrimOption:
    key: str  # "<kind>:<name>", e.g. "tool:NotebookEdit"
    kind: TrimKind
    name: str  # tool name, bundled skill name, or CLI settings key
    label: str  # short UI label
    reason: str  # one sentence: what it is and why trim it
    group: str
    default_trimmed: bool
    covers: tuple[str, ...] = ()  # setting options only: tool/skill names the setting removes


def _tool(
    name: str,
    label: str,
    reason: str,
    group: str,
    default_trimmed: bool = True,
) -> TrimOption:
    return TrimOption(f"tool:{name}", "tool", name, label, reason, group, default_trimmed)


def _skill(
    name: str,
    label: str,
    reason: str,
    group: str,
    default_trimmed: bool = True,
) -> TrimOption:
    return TrimOption(f"skill:{name}", "skill", name, label, reason, group, default_trimmed)


def _setting(
    name: str,
    label: str,
    reason: str,
    group: str,
    default_trimmed: bool,
    covers: tuple[str, ...],
) -> TrimOption:
    return TrimOption(
        f"setting:{name}", "setting", name, label, reason, group, default_trimmed, covers
    )


TRIM_OPTIONS: tuple[TrimOption, ...] = (
    _tool(
        "RemoteTrigger",
        "Remote triggers",
        "Fires claude.ai routines outside Ciaobot's schedules.",
        "scheduling",
    ),
    _skill(
        "schedule",
        "/schedule skill",
        "Creates claude.ai routines; Ciaobot's schedules replace it.",
        "scheduling",
    ),
    _tool(
        "EnterPlanMode",
        "Enter plan mode",
        "Built-in plan mode; the PWA owns plan approval.",
        "plan",
    ),
    _tool(
        "ExitPlanMode",
        "Exit plan mode",
        "Built-in plan approval; the PWA owns plan approval.",
        "plan",
    ),
    _tool(
        "PushNotification",
        "Push notifications",
        "Desktop and phone pushes; the PWA owns notifications.",
        "notifications",
    ),
    _tool(
        "DesignSync",
        "Design sync",
        "Syncs a design system; Ciaobot's design surfaces replace it.",
        "design",
    ),
    _skill(
        "design-sync",
        "/design-sync skill",
        "Design-system sync; its DesignSync tool is trimmed with it.",
        "design",
    ),
    _tool(
        "EnterWorktree",
        "Enter worktree",
        "Moves the chat into a separate git worktree, out of the folder Ciaobot gave it.",
        "features",
    ),
    _tool(
        "ExitWorktree",
        "Exit worktree",
        "Leaves a worktree opened with Enter worktree; show or hide the two together.",
        "features",
    ),
    _tool(
        "NotebookEdit",
        "Notebook editing",
        "Edits Jupyter notebooks; rarely needed here and its definition costs context every turn.",
        "features",
    ),
    _tool(
        "PublishPlugin",
        "Publish plugin",
        "Publishes a Claude Code plugin to a marketplace; Ciaobot chats do not author plugins.",
        "features",
    ),
    _tool(
        "ShareOnboardingGuide",
        "Share onboarding guide",
        "Shares a Claude Code team onboarding guide; not a Ciaobot workflow.",
        "features",
    ),
    _tool(
        "ListMcpResourcesTool",
        "List MCP resources",
        "Lists resources MCP servers expose; untrim it if your MCP servers serve resources.",
        "features",
    ),
    _tool(
        "ReadMcpResourceTool",
        "Read MCP resource",
        "Reads one MCP resource; untrim it if your MCP servers serve resources.",
        "features",
    ),
    _tool(
        "ReadMcpResourceDirTool",
        "Read MCP resource directory",
        "Reads an MCP resource directory; untrim it if your MCP servers serve resources.",
        "features",
    ),
    _tool(
        "ReportFindings",
        "Code review findings",
        "Structured output for /code-review; hide it if you never run reviews.",
        "review",
        default_trimmed=False,
    ),
    _skill(
        "update-config",
        "/update-config skill",
        "Writes settings.json; the PWA Settings screen is the surface.",
        "skills",
    ),
    _skill(
        "fewer-permission-prompts",
        "/fewer-permission-prompts skill",
        "Edits permissions from local transcripts; Ciaobot manages approvals.",
        "skills",
    ),
    _skill(
        "doctor",
        "/doctor skill",
        "Duplicates the PWA diagnostics.",
        "skills",
    ),
    _skill(
        "run",
        "/run skill",
        "Bundled run stub; Ciaobot uses per-project run skills.",
        "skills",
    ),
    _skill(
        "run-skill-generator",
        "/run-skill-generator skill",
        "Creates per-project run skills that Ciaobot does not use.",
        "skills",
    ),
    _skill(
        "dataviz",
        "/dataviz skill",
        "Bundled Artifacts guidance; Ciaobot has its own dataviz skill.",
        "skills",
    ),
    _skill(
        "slides",
        "/slides skill",
        "Bundled slide-deck guidance; Ciaobot has its own presentation skills.",
        "skills",
    ),
    _skill(
        "whiteboard",
        "/whiteboard skill",
        "Bundled whiteboard guidance; Ciaobot renders diagrams as HTML artifacts.",
        "skills",
    ),
    _skill(
        "design",
        "/design skill",
        "Design guidance for UI work; hide it if you never design interfaces here.",
        "skills",
        default_trimmed=False,
    ),
    _skill(
        "verify",
        "/verify skill",
        "Verification workflow; hide it if you never verify changes here.",
        "skills",
        default_trimmed=False,
    ),
    _skill(
        "debug",
        "/debug skill",
        "Debugging workflow; hide it if you never debug here.",
        "skills",
        default_trimmed=False,
    ),
    _skill(
        "code-review",
        "/code-review skill",
        "Code review workflow; hide it if you never review code here.",
        "skills",
        default_trimmed=False,
    ),
    _skill(
        "simplify",
        "/simplify skill",
        "Cleanup and simplification workflow; hide it if you never refactor here.",
        "skills",
        default_trimmed=False,
    ),
    _skill(
        "batch",
        "/batch skill",
        "Applies one change across many files; hide it if you never bulk-edit here.",
        "skills",
        default_trimmed=False,
    ),
    _skill(
        "claude-api",
        "/claude-api skill",
        "Anthropic API and SDK reference; its trigger fires on any mention of Claude. Show it if you build on the Claude API here.",
        "skills",
    ),
    _skill(
        "plugin-authoring",
        "/plugin-authoring skill",
        "Claude Code mod and plugin authoring guide; Ciaobot chats do not change Claude's interface. Show it if you write plugins here.",
        "skills",
    ),
    _setting(
        "disableArtifact",
        "Artifacts",
        "Claude Artifacts; Ciaobot renders HTML artifacts in its own panel.",
        "features",
        default_trimmed=True,
        covers=("Artifact", "ArtifactCheck", "ArtifactComments", "ArtifactData"),
    ),
    _setting(
        "disableWorkflows",
        "Workflows",
        "Multi-agent workflows plus the deep-research and workflow-authoring skills.",
        "features",
        default_trimmed=False,
        covers=("Workflow", "deep-research", "workflow-authoring"),
    ),
    _setting(
        "claude_ai_connectors",
        "claude.ai connectors",
        "Your Claude account's connectors (Slack, Jira, …); hide them to keep those remote tools out of this workspace's Claude chats.",
        "Connectors",
        default_trimmed=False,
        covers=(),
    ),
)

# Stored workspaces used to carry this as its own field. The trim key above
# replaced it. Only the load conversion below still names the old field.
CONNECTORS_TRIM_KEY = "setting:claude_ai_connectors"

_BY_KEY: dict[str, TrimOption] = {option.key: option for option in TRIM_OPTIONS}

# CLI `disable*` settings reviewed for #3530 (CLI 2.1.332) and deliberately left unset, so
# the CLI default (feature on) applies. None has a user benefit that justifies a Settings toggle:
#   disableAgentView                 terminal agent-list view; never shows in a headless chat.
#   disableAutoBackground            Ciaobot relies on background shells for builds and tests.
#   disableAutoMode                  Ciaobot's permission modes include the CLI's auto mode.
#   disableDirectMcpSkills           would hide skills that MCP servers publish; users want them.
#   disableRemoteControl             remote-control pairing is a terminal feature, absent headless.
#   disableSkillShellExecution       would break bundled and user skills that run inline commands.
#   disableMobileSimulatorTools      adds no tool to the 2.1.332 init payload; nothing to save.
#   disableConnectorSignInInApp      claude.ai connector sign-in is a CLI UI flow; no headless effect.
# `McpTaskCheck` (new in 2.1.332, polls MCP async tasks) is kept: it only matters with MCP.

# Built-in CLI tools Ciaobot keeps and does not offer as toggles. The first group
# is core file, shell and agent tools the PWA relies on; AskUserQuestion renders
# as a PWA question card, and TaskStop ends background work.
KEPT_CLAUDE_TOOLS: frozenset[str] = frozenset(
    {
        "Task",
        "Agent",
        "Bash",
        "Read",
        "Write",
        "Edit",
        "MultiEdit",
        "Glob",
        "Grep",
        "LS",
        "TodoWrite",
        "WebFetch",
        "WebSearch",
        "Skill",
        "ToolSearch",
        "TaskStop",
        "TaskOutput",
        "SendMessage",
        "ListAgents",
        "AskUserQuestion",
        "BashOutput",
        "KillShell",
        "SlashCommand",
    }
)


def option(key: str) -> TrimOption:
    """The catalog entry for ``key``; KeyError if unknown."""
    return _BY_KEY[key]


def coerce_claude_trim(raw: object) -> dict[str, bool]:
    """Strictly validate a ``claude_trim`` object and return it sparse, in catalog order.

    Entries equal to the catalog default are dropped. Raises ValueError on a bad
    shape, an unknown key, a non-bool value.
    """
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("claude_trim must be an object of option key -> true/false")
    picked: dict[str, bool] = {}
    for key, value in raw.items():
        if key in RETIRED_KEYS:
            continue
        entry = _BY_KEY.get(key)
        if entry is None:
            raise ValueError(f"unknown claude_trim option: {key}")
        if not isinstance(value, bool):
            raise ValueError(f"claude_trim {key} must be true or false")
        if value != entry.default_trimmed:
            picked[entry.key] = value
    return {o.key: picked[o.key] for o in TRIM_OPTIONS if o.key in picked}


def load_claude_trim(raw: object) -> dict[str, bool]:
    """Leniently read a stored ``claude_trim`` map: invalid entries are skipped, never raises."""
    if not isinstance(raw, dict):
        return {}
    valid: dict[str, bool] = {}
    for key, value in raw.items():
        try:
            valid.update(coerce_claude_trim({key: value}))
        except ValueError:
            continue
    return {o.key: valid[o.key] for o in TRIM_OPTIONS if o.key in valid}


def absorb_legacy_claude_ai_connectors(
    stored: Mapping[str, Any], trim: Mapping[str, bool]
) -> dict[str, bool]:
    """Read a retired ``claude_ai_connectors: false`` as the connectors trim, once.

    A workspace file (or an archive entry) that still has boolean false, and
    whose trim map does not already name the connectors option, is trimmed
    (connectors off). True, a missing field, and any other value add nothing.
    The caller does not write the old field back, so the next save drops it.
    """
    out = dict(trim)
    raw_trim = stored.get("claude_trim")
    if isinstance(raw_trim, dict) and CONNECTORS_TRIM_KEY in raw_trim:
        return out
    if stored.get("claude_ai_connectors") is False:
        out[CONNECTORS_TRIM_KEY] = True
        return {o.key: out[o.key] for o in TRIM_OPTIONS if o.key in out}
    return out


def effective_trim(overrides: Mapping[str, bool]) -> dict[str, bool]:
    """Every catalog key mapped to trimmed or not."""
    return {o.key: overrides.get(o.key, o.default_trimmed) for o in TRIM_OPTIONS}


def trim_tool_denies(overrides: Mapping[str, bool]) -> list[str]:
    """Denied tool names: always-denied tools and skills first, then the trimmed catalog in order.

    Tools are named as-is, bundled skills as ``Skill(<name>)``. The always-denied
    names ignore ``overrides``.
    """
    effective = effective_trim(overrides)
    denies: list[str] = [*ALWAYS_DENIED_TOOLS, *(f"Skill({name})" for name in ALWAYS_DENIED_SKILLS)]
    for o in TRIM_OPTIONS:
        if not effective[o.key]:
            continue
        if o.kind == "tool":
            denies.append(o.name)
        elif o.kind == "skill":
            denies.append(f"Skill({o.name})")
    return denies


def claude_settings_layer(overrides: Mapping[str, bool]) -> dict[str, Any]:
    """The inline CLI settings layer: ``skillOverrides`` plus ``disable*`` keys set to True.

    The always-denied skills are hidden whatever ``overrides`` says. Untrimmed
    settings are omitted rather than written as False. The connectors option is
    not a CLI settings key: a trimmed one sets
    ``ENABLE_CLAUDEAI_MCP_SERVERS=false`` on the spawned process instead.
    """
    effective = effective_trim(overrides)
    layer: dict[str, Any] = {"skillOverrides": {name: "off" for name in ALWAYS_DENIED_SKILLS}}
    for o in TRIM_OPTIONS:
        if not effective[o.key]:
            continue
        if o.kind == "skill":
            layer["skillOverrides"][o.name] = "off"
        elif o.kind == "setting" and o.key != CONNECTORS_TRIM_KEY:
            layer[o.name] = True
    return layer


def catalog_payload() -> list[dict[str, Any]]:
    """The catalog as JSON-ready dicts, in catalog order, for the Settings trim card."""
    return [
        {
            "key": o.key,
            "kind": o.kind,
            "name": o.name,
            "label": o.label,
            "reason": o.reason,
            "group": o.group,
            "default_trimmed": o.default_trimmed,
        }
        for o in TRIM_OPTIONS
    ]
