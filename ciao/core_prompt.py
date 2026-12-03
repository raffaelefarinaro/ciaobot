"""Render the Ciaobot core. ACP providers receive it inside the engine's context capsule, at the head of the first prompt of each session."""

from __future__ import annotations

import functools
import logging
from importlib import resources
from pathlib import Path

from ciao.tool_path import engine_path_export

logger = logging.getLogger(__name__)

_SYSTEM_PROMPT_PATH = Path(__file__).resolve().parent / "system_prompt.md"
_MEMORY_GUIDE_PARTS = ("skills", "ciao-capabilities", "references", "memory-operations", "guide.md")
MEMORY_GUIDE_PATH_TOKEN = "{{DURABLE_MEMORY_GUIDE_PATH}}"
MEMORY_PROCEDURES_PATH_TOKEN = "{{DURABLE_MEMORY_PROCEDURES_PATH}}"
#: Expands to ``tool_path.engine_path_export()``, the shell line that puts the
#: running engine's ``ciao`` first on PATH (a stale install can sit earlier).
ENGINE_PATH_TOKEN = "{{ENGINE_PATH}}"


def durable_memory_guide_path() -> Path:
    """Return the installed engine copy, independent of workspace skill overrides."""
    return Path(str(resources.files("ciao.stock").joinpath(*_MEMORY_GUIDE_PARTS))).resolve()


def resolve_prompt_asset_paths(text: str) -> str:
    """Expand packaged asset tokens in prompts before they reach an agent."""
    guide = durable_memory_guide_path()
    return (
        text.replace(MEMORY_GUIDE_PATH_TOKEN, str(guide))
        .replace(MEMORY_PROCEDURES_PATH_TOKEN, str(guide.parent))
        .replace(ENGINE_PATH_TOKEN, engine_path_export())
    )


@functools.lru_cache(maxsize=2)
def _system_instructions() -> str:
    """Load the Ciaobot system-instructions markdown.

    The text lives in ``system_prompt.md`` next to this module so a human can
    read and edit it as plain markdown instead of a Python string literal.
    There is a single prompt for every agent surface: the tool guidance names
    ``ciao`` commands, never MCP tools. Any read error logs and returns ``""``
    so a missing or malformed file never kills a chat.
    """
    try:
        return resolve_prompt_asset_paths(_SYSTEM_PROMPT_PATH.read_text(encoding="utf-8")).strip()
    except Exception:  # noqa: BLE001
        logger.exception("core_prompt: failed to load %s", _SYSTEM_PROMPT_PATH)
        return ""


def unified_core() -> str:
    """The Ciaobot core for every provider: the capsule's ``core`` for ACP, unchanged."""
    return _system_instructions()


def _replace_prompt_lines(text: str, replacements: dict[str, str]) -> str:
    lines = text.splitlines(keepends=True)
    for prefix, replacement in replacements.items():
        matches = [i for i, line in enumerate(lines) if line.startswith(prefix)]
        if len(matches) != 1:
            raise ValueError(f"Missing or ambiguous prompt boundary: {prefix}")
        index = matches[0]
        lines[index] = replacement + ("\n" if lines[index].endswith("\n") else "")
    return "".join(lines)


def managed_mcp_core() -> str:
    """Render the managed-chat core using the scoped MCP surface."""
    replacements = {
        "- Use `ciao` for managed Ciaobot operations:": "- Use the discoverable ciaobot MCP tools for managed Ciaobot operations. They enforce workspace scope, plan mode and unattended checks. Never route around permission checks or refusals through UI APIs or state-file edits. Authorized edits to ordinary note content and workspace files still use native file tools; follow the installed `ciao-capabilities` reference for memory and vault writes.",
        "- For recall, run `ciao vault search": "- For recall, search the vault with the discoverable ciaobot MCP tools, then read the best-matching note: snippets can hide later corrections or conditions. Read other matches when identity or conflicting evidence remains unresolved. For weak or empty lexical results, try two or three reformulations using names, synonyms or distinctive nouns. If evidence is still missing, abstain rather than invent an answer.",
        "- Create vault notes through `ciao note create`": "- Create vault notes with the discoverable ciaobot MCP tools; preserve frontmatter on edits and re-stamp only after re-checking against sources.",
        "- Run `ciao file surface": "- Surface substantial or iterative deliverables with the discoverable ciaobot MCP tools; writing a file alone does not open its preview.",
        "- Use `ciao schedule`": "- For a new project routine, use `schedule_draft`, omit unknown fields and share the returned href in chat for the person to review and create in the signed-in browser. To edit, run, pause, resume or delete an existing schedule, use `schedules_list` to find it and share its returned href in chat; the person performs the action in the signed-in browser. Do not mutate schedules directly. To check something every N minutes until a time, or for N runs, inside this chat, use the chat loop tools: they wake this same chat and end on their own. Provider-native recurring automations (CronCreate, ScheduleWakeup, /loop) are outside Ciaobot's schedule list and approvals, so the user cannot manage them there; never use them.",
        "- After MCP, plugin or skill changes": "- After MCP, plugin or skill changes, or when redeployed tools are missing, use the discoverable chat reload tool. Native provider TUI terminal slash commands are not available here.",
        "- When diagnosing Ciaobot itself": "- When diagnosing Ciaobot itself, use scoped evidence if available; omitted logs are not a clean bill of health. Public GitHub issues need approval: they are public and permanent.",
    }
    core = _replace_prompt_lines(_system_instructions(), replacements)
    start = core.index("<ciaobot_cli_reference>")
    end = core.index("</ciaobot_cli_reference>", start) + len("</ciaobot_cli_reference>")
    guidance = (
        "<ciaobot_managed_tools>\n"
        "- Discover the attached ciaobot MCP tools and use their definitions for operations and arguments. "
        "If an operation is unavailable, report the blocker; do not fall back to the agent CLI.\n"
        "- Tasks are the user's board, not an agent todo tool. Only complete a task when the user says it is done; "
        "linked/delegated tasks need the user's board approval. Report delegated outcomes, not completion. "
        "Before filing, run `ciao task-rules` (a local read-only utility, not a managed operation); "
        "its output is hints, not orders.\n"
        "- For an explicit request to edit an existing task, identify it with scoped task_list and task_get, "
        "then call task_update at the revision you read. To complete an ordinary task the person said is done, "
        "use task_action with `complete` and the person's reason. For an explicit deletion request, "
        "use task_delete to prepare a review link; the person must confirm it in Ciaobot. For delegation "
        "or approving linked work, share the task_get `href` to the signed-in task editor (`/tasks/{id}`). "
        "The person can choose the provider and model there. Do not perform those actions through UI APIs.\n"
        "- In a person-typed attended turn, use `memory_queue_question_ask` for a memory clarification the person "
        "can answer later. Share the returned `href` as a link to the signed-in Queue. Use "
        "`memory_queue_question_get` by ID in a later person-typed turn when asked about the answer. "
        "An answer does not authorize a durable memory write or start another turn.\n"
        "</ciaobot_managed_tools>"
    )
    return core[:start] + guidance + core[end:]


def managed_mcp_care_prompt(text: str) -> str:
    """Route the packaged Care orchestrator through scoped MCP."""
    text = _replace_prompt_lines(text, {
        "Run once:": (
            "Managed MCP Care: check for attached ciaobot MCP tools `note_related`, `vault_search` and "
            "`memory_update` by discovery only; call `memory_status` now and keep its successful result for the "
            "regions due check. Do not probe writes. If any tool is unavailable or the read fails, reply with "
            "one line, \"Care cannot run: <MCP blocker>\", and do nothing else. Do not try the agent CLI.\n\n"
            "For local utilities only, run once: `{{ENGINE_PATH}}; command -v ciao; "
            'chk(){ ciao "$@" --help >/dev/null 2>&1 || echo "missing: $*"; }; '
            'has(){ f=$1; shift; ciao "$@" --help 2>/dev/null | grep -q -- $f || echo "missing: $f"; }; '
            "chk memory-audit; chk os-audit; chk vault-index; chk decisions-digest; chk decision-rules-write; "
            "chk proposal-check; chk unsure-check; has --with-vault memory-audit; has --write vault-index; has --json decisions-digest`. "
            'On any `missing:` line, reply with one line, "Care cannot run: ciao at <printed path or none> '
            'lacks <items>; update Ciaobot", and do nothing else.'
        ),
        "- regions:": "- regions: the preflight `memory_status` result shows a region with `pct` 85 or more.",
        "Every step is a judgement step.": (
            "Every step is a judgement step. Run each due step yourself, one at a time, in this parent turn. "
            "Do not launch a subagent or background work. Use absolute paths to read <S>/step-preamble.md "
            "and the due step file, then follow both using their Managed MCP Care instructions. "
            "For local shell utilities, use `{{ENGINE_PATH}}` as your `ciao_path` line."
        ),
        "If you have no subagent tool,": (
            "Collect `done:` evidence or a `blocked:` reason inline without sending a separate reply. "
            "Write `inline` in the evidence."
        ),
    })
    return (
        text.replace("via `ciao memory update`", "via the ciaobot MCP tool `memory_update`")
        .replace("the step file's `Verify:` command", "the step file's `Verify:` check")
        .replace("A subagent reply that is not `done:` or `blocked:` is a block. ", "")
        .replace("Re-dispatch a blocked step once", "Retry a blocked step inline once")
    )


def system_prompt_payload(
    memory_block: str,
    *,
    base_system_prompt: dict | None = None,
) -> dict | None:
    """Build a ``SystemPromptPreset`` dict that appends Ciaobot instructions and ``memory_block``.

    The returned preset appends to Claude Code's default system prompt via the SDK's
    ``SystemPromptPreset`` ``append`` field. ``exclude_dynamic_sections`` moves
    per-session cwd / git / OS / auto-memory paths into the first user message so
    the static preset + append stay cacheable across sessions (Claude SDK ≥0.1.58).
    """
    existing_append = ""
    if isinstance(base_system_prompt, dict):
        existing_append = str(base_system_prompt.get("append") or "")

    parts = []
    if existing_append:
        parts.append(existing_append)
    parts.append(_system_instructions())
    if memory_block:
        parts.append(memory_block.strip())

    combined = "\n\n".join(parts).strip()
    return {
        "type": "preset",
        "preset": "claude_code",
        "append": combined,
        "exclude_dynamic_sections": True,
    }
