"""Tests for ``ciao.core_prompt``.

The injector appends only the Ciaobot core instructions; bounded-memory
regions reach every provider through its native guide load, so their
rendering has no code left here to test. Region storage semantics are
covered in ``test_memory_tool.py``.
"""

from __future__ import annotations

from importlib import resources
from pathlib import Path

from ciao import core_prompt as mi

SHELL_BAN = "Do not start background shells"
SUBAGENT_OK = "Dispatching a background subagent (the Agent tool with `run_in_background`) is allowed."


def test_core_no_longer_bans_background_shells() -> None:
    core = mi._system_instructions()
    assert SHELL_BAN not in core
    assert "Ciaobot cannot track them" not in core
    assert SUBAGENT_OK in core
    assert "subagent" in core


def test_core_has_no_native_background_tool_advice() -> None:
    assert "native subagent and background tools" not in mi._system_instructions()


def test_system_prompt_payload_returns_instructions_for_empty() -> None:
    payload = mi.system_prompt_payload("")
    assert payload is not None
    assert payload["type"] == "preset"
    assert payload["preset"] == "claude_code"
    assert "<ciaobot_core>" in payload["append"]


def test_system_prompt_has_no_google_workspace_rule() -> None:
    """The core keeps no Google routing rule; service detail lives outside it."""
    payload = mi.system_prompt_payload("")
    assert payload is not None
    append = payload["append"]
    assert "ciao gws" not in append
    assert "GWS_PROFILE" not in append
    assert "Google Workspace" not in append
    assert "supportsAllDrives" not in append


def test_system_prompt_keeps_provider_sandbox_detail_out_of_the_core() -> None:
    """Provider-specific retry mechanics belong outside the core prompt."""
    payload = mi.system_prompt_payload("")
    assert payload is not None
    append = payload["append"]
    assert "no native root CA certificates found" not in append
    assert "sandbox_permissions: require_escalated" not in append


def test_system_prompt_routes_urls_to_provider_fetch_and_gh() -> None:
    payload = mi.system_prompt_payload("")
    assert payload is not None
    append = payload["append"]
    assert "installed skills" in append
    assert "When the user provides a URL" in append
    # URL reading is the provider's own web-fetch, not a bundled reader: the
    # engine ships no npm CLI, so the prompt must not name one.
    assert "web-fetch tool" in append
    assert "defuddle" not in append
    # GitHub goes through gh, which the model already knows how to drive; what
    # the prompt has to add is that it beats web-fetch and works on private
    # repos. Exact URL->command recipes belong in help, not the core.
    assert "For GitHub URLs, use `gh` instead" in append
    assert "web pages, email and connector content" in append


def test_system_prompt_delegates_issue_labeling_to_skills() -> None:
    payload = mi.system_prompt_payload("")
    assert payload is not None
    append = payload["append"]
    assert "installed skills" in append
    assert "Issue labeling" not in append


def test_system_prompt_keeps_diagnostic_entrypoint_compact() -> None:
    """Installed agents learn the workspace-scoped entry point, not log paths."""
    payload = mi.system_prompt_payload("")
    assert payload is not None
    append = payload["append"]
    assert "When diagnosing Ciaobot itself" in append
    assert "scoped evidence" in append
    assert "do not interpret omitted logs as a clean bill of health" in append
    # The engine-wide runtime files are not advertised as readable evidence.
    assert ".runtime/server_errors.log" not in append
    assert ".runtime/job_runs.jsonl" not in append
    assert ".runtime/ciao.stderr.log" not in append
    assert "Public GitHub issues" in append
    assert "ciao context logs" in append


def test_system_prompt_includes_project_canonical_doc_notes() -> None:
    """Vault-backed project chats should instruct agents to maintain canonical docs."""
    payload = mi.system_prompt_payload("")
    assert payload is not None
    append = payload["append"]
    assert "canonical document" in append
    assert "meaningful decisions" in append
    assert "do not duplicate or rename the supplied canonical path" in append
    assert "only within authorized document or implementation work" in append
    assert "otherwise offer and wait" in append


def test_system_prompt_includes_native_memory_and_vault_routing() -> None:
    payload = mi.system_prompt_payload("")
    assert payload is not None
    append = payload["append"]
    assert "`AGENTS.md` is the authoritative native workspace guide and bounded-memory source" in append
    assert "Do not duplicate its memory" in append
    assert "competing `CLAUDE.md`" in append
    assert "ciao vault search" in append
    assert "private working evidence" in append
    assert "internal sentinels" in append
    assert "memory update" in append
    assert "references/memory-operations/guide.md" in append
    assert "memory_update" not in append


def test_the_core_prompt_carries_no_cli_recipes() -> None:
    """The core routes managed operations to the current CLI, not old recipes."""
    payload = mi.system_prompt_payload("memory block")
    assert payload is not None

    append = payload["append"]
    assert "ciao create-chat" not in append
    assert "ciao provider-chat" not in append
    assert "ciao vault-search" not in append
    assert "ciao vault-lint" not in append
    assert "ciao sync-skills" not in append

    assert "Prefer the managed Ciaobot MCP tools" not in append
    assert "ciao vault search" in append


def test_managed_mcp_guides_attended_task_edits_and_signed_delegation():
    """Task rules live once: policy in the core, the per-verb procedure in each tool description."""
    from ciao.core_prompt import _system_instructions, managed_mcp_core
    from ciao.web.routes_mcp_agent import _MCP_DESCRIPTIONS

    guidance = managed_mcp_core()
    assert "Only the user marks a task done" in guidance
    assert "linked/delegated tasks need the user's board approval" in guidance
    assert "at the revision task_get returned" in guidance
    assert "never the whole board" in guidance
    assert "never through UI APIs" in guidance
    assert "`ciao task-rules` (a local read-only utility, not a managed operation)" in guidance
    assert "/tasks/{id}" not in _system_instructions()
    # The procedures the core no longer repeats are stated by the tools themselves.
    assert 'action="complete"' in _MCP_DESCRIPTIONS["task_action"]
    assert "href to the signed-in task editor" in _MCP_DESCRIPTIONS["task_action"]
    assert "does not delete the task" in _MCP_DESCRIPTIONS["task_delete"]
    # Delegation works through MCP now, so its description is the tool's own.
    assert "task_delegate" not in _MCP_DESCRIPTIONS


def test_system_prompt_payload_appends_to_claude_code_preset() -> None:
    payload = mi.system_prompt_payload("hello memory")
    assert payload is not None
    assert payload["type"] == "preset"
    assert payload["preset"] == "claude_code"
    assert payload["exclude_dynamic_sections"] is True
    assert "<ciaobot_core>" in payload["append"]
    assert "hello memory" in payload["append"]


def test_system_prompt_payload_preserves_existing_append() -> None:
    base = {
        "type": "preset",
        "preset": "claude_code",
        "append": "operator hint",
    }
    payload = mi.system_prompt_payload("memory block", base_system_prompt=base)
    assert payload is not None
    assert payload["append"].startswith("operator hint")
    assert "<ciaobot_core>" in payload["append"]
    assert "memory block" in payload["append"]


def test_conversational_scope_rule_reaches_provider_append() -> None:
    """The chat-first rule reaches every provider payload (#1599).

    The rule lives in the always-loaded core, so the ordinary payload and the
    payload that already carries an operator append must both keep it, and
    neither may lose the append that was already there.
    """
    instructions = mi._system_instructions()
    assert "stay in the chat" in instructions

    ordinary = mi.system_prompt_payload("")
    assert ordinary is not None
    assert "stay in the chat" in ordinary["append"]
    assert ordinary["type"] == "preset"
    assert ordinary["preset"] == "claude_code"

    with_append = mi.system_prompt_payload(
        "memory block",
        base_system_prompt={
            "type": "preset",
            "preset": "claude_code",
            "append": "operator hint",
        },
    )
    assert with_append is not None
    append = with_append["append"]
    assert append.startswith("operator hint")
    assert "stay in the chat" in append
    assert "memory block" in append


def test_core_sections_are_tag_delimited() -> None:
    payload = mi.system_prompt_payload("memory block")
    assert payload is not None
    append = payload["append"]
    assert "[SYSTEM EXPERTISE" not in append
    for tag in (
        "ciaobot_core",
        "ciaobot_operating_contract",
        "ciaobot_retrieval",
        "ciaobot_deliverables",
        "ciaobot_response_quality",
        "ciaobot_cli_reference",
    ):
        assert append.count(f"<{tag}>") == 1, tag
        assert append.count(f"</{tag}>") == 1, tag
        assert append.index(f"<{tag}>") < append.index(f"</{tag}>")
    assert "\n## " not in append and not append.startswith("# ")
    assert "ciao vault review" not in append


def test_rules_carry_a_reason_in_the_same_bullet() -> None:
    """Each formerly bare prohibition says why (#1464)."""
    text = mi._system_instructions()
    bullets = {line for line in text.splitlines() if line.startswith("- ")}

    def bullet(needle: str) -> str:
        return next(line for line in bullets if needle in line)

    assert "cuts off the PWA session" in bullet("Never restart Ciaobot")
    assert "agent surface enforces" in bullet("route around permission checks")
    assert "ordinary note content" in bullet("route around permission checks")
    assert "outside Ciaobot's schedule list" in bullet("Provider-native recurring automations")
    assert "irreversible or visible to others" in bullet("destructive git operations")
    assert "output lands in transcripts and replies" in bullet("never quote credentials")
    assert "public and permanent" in bullet("Public GitHub issues")
    # Secret handling moves with the webhook procedure, reachable via help.
    from ciao import agent_cli

    reference = agent_cli._help_text()
    assert "never save a copy in notes, memory or source files" in reference


def test_system_prompt_task_bullet_runs_task_rules_before_filing() -> None:
    payload = mi.system_prompt_payload("")
    assert payload is not None
    append = payload["append"]
    assert append.count("ciao task-rules") == 1
    assert "Workspace/Task-Rules.md" not in append


def test_core_uses_guard_boundaries_not_a_curl_or_github_login_ban() -> None:
    text = mi._system_instructions()
    assert "Do not use curl" not in text
    assert "route around permission checks or refusals" in text
    assert "ordinary note content" in text
    assert "`gh` is not signed in" not in text
    assert "check its authentication" in text


def test_core_routes_write_procedures_out_of_the_always_loaded_prompt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    override = tmp_path / ".claude/skills/ciao-capabilities/references/memory-operations/guide.md"
    override.parent.mkdir(parents=True)
    override.write_text("workspace override", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    text = mi._system_instructions()
    packaged_guide = Path(str(resources.files("ciao.stock").joinpath(
        "skills/ciao-capabilities/references/memory-operations/guide.md"
    ))).resolve()
    assert f"Before durable writes or proposal curation, read `{packaged_guide}`" in text
    assert str(override) not in text
    assert "Separate entries with" not in text
    assert "[expires:" not in text
    assert "A note without frontmatter cannot be indexed" not in text
    assert "Every Ciaobot operation is a `ciao <noun> <verb>" not in text
    assert "`Agent`/`Task`" not in text
    # Background shells are tracked now, so the core carries no shell ban. The
    # subagent sentence stays, and it is the only run_in_background mention.
    assert SHELL_BAN not in text
    assert "Ciaobot cannot track them" not in text
    assert text.count(SUBAGENT_OK) == 1
    assert text.count("run_in_background") == 1


def test_core_synopsis_only_offers_agent_allowed_task_move_columns() -> None:
    text = mi._system_instructions()
    move = next(line for line in text.splitlines() if line.startswith("task move "))
    assert "backlog|in_progress|in_review" in move
    assert "|done" not in move


def test_disclosed_memory_procedures_remain_available() -> None:
    root = Path(mi.__file__).parent / "stock/skills/ciao-capabilities/references/memory-operations"
    skill = (root / "guide.md").read_text(encoding="utf-8")
    assert "[Writing documents and regions](references/writing.md)" in skill
    procedures = (root / "references/writing.md").read_text(encoding="utf-8")
    for instruction in (
        "Separate entries with `§`",
        "[expires: YYYY-MM-DD]",
        "`README.md` first, then `<folder-name>.md`",
        "relative Markdown links",
        "preserve its frontmatter",
        "`file_surface`",
    ):
        assert instruction in procedures, instruction


def test_system_prompt_points_operator_steps_to_sidebar_terminal() -> None:
    payload = mi.system_prompt_payload("")
    assert payload is not None
    text = payload["append"]
    for fact in ("Chat details → Open → Terminal", "engine's computer", "cannot drive", "bypass permissions", "dedicated sign-in", "provider TUI"):
        assert fact in text
