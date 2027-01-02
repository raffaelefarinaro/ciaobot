"""Tests for ``ciao.core_prompt``.

The injector appends only the Ciaobot core instructions; bounded-memory
regions reach every provider through its native guide load, so their
rendering has no code left here to test. Region storage semantics are
covered in ``test_memory_tool.py``.
"""

from __future__ import annotations

import re
from importlib import resources
from pathlib import Path

from ciao import core_prompt as mi

SHELL_BAN = "Do not start background shells"
SUBAGENT_OK = "Dispatching a background subagent (the Agent tool with `run_in_background`) is allowed."


def test_core_no_longer_bans_background_shells() -> None:
    core = mi.managed_mcp_core()
    assert SHELL_BAN not in core
    assert "Ciaobot cannot track them" not in core
    assert SUBAGENT_OK in core
    assert "subagent" in core


def test_core_has_no_native_background_tool_advice() -> None:
    assert "native subagent and background tools" not in mi.managed_mcp_core()


def test_system_prompt_has_no_google_workspace_rule() -> None:
    """The core keeps no Google routing rule; service detail lives outside it."""
    append = mi.managed_mcp_core()
    assert "ciao gws" not in append
    assert "GWS_PROFILE" not in append
    assert "Google Workspace" not in append
    assert "supportsAllDrives" not in append


def test_system_prompt_keeps_provider_sandbox_detail_out_of_the_core() -> None:
    """Provider-specific retry mechanics belong outside the core prompt."""
    append = mi.managed_mcp_core()
    assert "no native root CA certificates found" not in append
    assert "sandbox_permissions: require_escalated" not in append


def test_system_prompt_routes_urls_to_provider_fetch_and_gh() -> None:
    append = mi.managed_mcp_core()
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
    append = mi.managed_mcp_core()
    assert "installed skills" in append
    assert "Issue labeling" not in append


def test_system_prompt_keeps_diagnostic_entrypoint_compact() -> None:
    """Installed agents learn the workspace-scoped entry point, not log paths."""
    append = mi.managed_mcp_core()
    assert "When diagnosing Ciaobot itself" in append
    assert "omitted logs are not a clean bill of health" in append
    # The engine-wide runtime files are not advertised as readable evidence.
    assert ".runtime/server_errors.log" not in append
    assert ".runtime/job_runs.jsonl" not in append
    assert ".runtime/ciao.stderr.log" not in append
    assert "Public GitHub issues" in append
    assert "start with `context {action:'logs'}`" in append


def test_system_prompt_includes_project_canonical_doc_notes() -> None:
    """Vault-backed project chats should instruct agents to maintain canonical docs."""
    append = mi.managed_mcp_core()
    assert "canonical document" in append
    assert "meaningful decisions" in append
    assert "do not duplicate or rename the supplied canonical path" in append
    assert "only within authorized document or implementation work" in append
    assert "otherwise offer and wait" in append


def test_system_prompt_includes_native_memory_and_vault_routing() -> None:
    append = mi.managed_mcp_core()
    assert "`AGENTS.md` is the authoritative native workspace guide and bounded-memory source" in append
    assert "Do not duplicate its memory" in append
    assert "competing `CLAUDE.md`" in append
    assert "call `vault {action:'search'}`" in append
    assert "private working evidence" in append
    assert "internal sentinels" in append
    assert "references/memory-operations/guide.md" in append


def test_the_core_prompt_carries_no_cli_recipes() -> None:
    """The core routes managed operations to MCP tools, never to a `ciao` command."""
    append = mi.managed_mcp_core()
    assert "ciao create-chat" not in append
    assert "ciao provider-chat" not in append
    assert "ciao vault-search" not in append
    assert "ciao vault-lint" not in append
    assert "ciao sync-skills" not in append

    assert "Prefer the managed Ciaobot MCP tools" not in append
    # `ciao task-rules` is the one local utility the core names.
    assert re.findall(r"`ciao ([a-z-]+)", append) == ["task-rules"]
    assert "agent CLI" not in append and "ciao help" not in append


def test_managed_mcp_guides_attended_task_edits_and_signed_delegation(tmp_path):
    """Task rules live once: policy in the core, the per-verb procedure in each tool description."""
    from ciao.core_prompt import managed_mcp_core
    from types import SimpleNamespace
    from ciao.mcp_domains import domain_tools
    from ciao.mcp_server import CiaoMcpService

    guidance = managed_mcp_core()
    assert "Only the user marks a task done" in guidance
    assert "never the whole board" in guidance
    assert "never through UI APIs" in guidance
    assert "`ciao task-rules` (a local read-only utility, not a managed operation)" in guidance
    assert "/tasks/{id}" not in managed_mcp_core()
    # The procedures the core no longer repeats are stated by the tools themselves.
    service = CiaoMcpService(SimpleNamespace(state_path=tmp_path / "state"))
    task = next(tool for tool in domain_tools(service) if tool.name == "task")
    assert {"complete", "delete", "delegate", "report"} <= set(task.input_schema["properties"]["action"]["enum"])
    assert "only when the user clearly said it is done" in task.description
    assert "the user approves those" in task.description
    assert "does not delete the task" in task.description
    assert "Delete task <id>" in task.description
    assert "permanent" in task.input_schema["properties"]
    assert "`task {action:'report'}`" in guidance


def test_conversational_scope_rule_is_in_the_core() -> None:
    """The chat-first rule lives in the always-loaded core (#1599)."""
    assert "stay in the chat" in mi.managed_mcp_core()


def test_attended_offers_stop_at_consent_and_review() -> None:
    core = mi.managed_mcp_core()
    offers = core.split("<ciaobot_offers>", 1)[1].split("</ciaobot_offers>", 1)[0]
    for rule in (
        "at most one unsolicited offer per chat", "scheduled, webhook, loop, Care, delegated and background",
        "concrete evidence", "duplicates", "decision feedback", "pending follow-up",
        "paused routines", "future time and zone", "required access", "stop condition",
        "leave activation to the person", "exact lesson and destination", "Only with explicit consent",
        "Permission to propose never authorizes applying",
    ):
        assert rule in offers
    assert offers.index("schedule {action:'list'}") < offers.index("After explicit consent") < offers.index("schedule {action:'draft'}")
    assert "action:'create'" not in offers


def test_capabilities_separate_activity_capture_proposal_and_application() -> None:
    root = resources.files("ciao.stock").joinpath("skills/ciao-capabilities/references")
    tasks = root.joinpath("tasks.md").read_text(encoding="utf-8")
    assert "Memory → Captured activity" in tasks
    assert "memory pass" not in tasks
    assert "creates no memory note or skill proposal" in tasks
    memory = root.joinpath("memory.md").read_text(encoding="utf-8")
    assert "/memory/activity" in memory and "/memory/queue" in memory
    assert "A correction alone authorizes no write" in memory
    assert "ciao proposal-check" in memory
    routines = root.joinpath("automations.md").read_text(encoding="utf-8")
    assert "ciao learning-digest" in memory and "ciao learning-digest" in routines
    assert "Wait for permission to draft" in routines
    assert "Only **Create**" in routines


def test_core_sections_are_tag_delimited() -> None:
    append = mi.managed_mcp_core()
    assert "[SYSTEM EXPERTISE" not in append
    for tag in (
        "ciaobot_core",
        "ciaobot_operating_contract",
        "ciaobot_retrieval",
        "ciaobot_offers",
        "ciaobot_deliverables",
        "ciaobot_response_quality",
        "ciaobot_managed_tools",
    ):
        assert append.count(f"<{tag}>") == 1, tag
        assert append.count(f"</{tag}>") == 1, tag
        assert append.index(f"<{tag}>") < append.index(f"</{tag}>")
    assert "\n## " not in append and not append.startswith("# ")
    assert "ciao vault review" not in append


def test_rules_carry_a_reason_in_the_same_bullet() -> None:
    """Each formerly bare prohibition says why (#1464)."""
    text = mi.managed_mcp_core()
    bullets = {line for line in text.splitlines() if line.startswith("- ")}

    def bullet(needle: str) -> str:
        return next(line for line in bullets if needle in line)

    assert "cuts off the PWA session" in bullet("Never restart Ciaobot")
    assert "they enforce workspace scope" in bullet("route around permission checks")
    assert "ordinary note content" in bullet("route around permission checks")
    # Claude's cron tools and the loop skill are denied outright (claude_trim.ALWAYS_DENIED_*),
    # so the core no longer warns against them.
    assert "provider-native recurring automations" not in text
    assert "irreversible or visible to others" in bullet("destructive git operations")
    assert "output lands in transcripts and replies" in bullet("never quote credentials")
    assert "public and permanent" in bullet("Public GitHub issues")


def test_system_prompt_task_bullet_runs_task_rules_before_filing() -> None:
    append = mi.managed_mcp_core()
    assert append.count("ciao task-rules") == 1
    assert "Workspace/Task-Rules.md" not in append


def test_core_uses_guard_boundaries_not_a_curl_or_github_login_ban() -> None:
    text = mi.managed_mcp_core()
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
    text = mi.managed_mcp_core()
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


def test_disclosed_memory_procedures_remain_available() -> None:
    root = Path(mi.__file__).parent / "stock/skills/ciao-capabilities/references/memory-operations"
    skill = (root / "guide.md").read_text(encoding="utf-8")
    assert "[Writing documents and regions](references/writing.md)" in skill
    procedures = (root / "references/writing.md").read_text(encoding="utf-8")
    for instruction in (
        "Separate entries with `§`",
        "[expires: YYYY-MM-DD]",
        "`<folder-name>.md` first, then `README.md`",
        "relative Markdown links",
        "preserve its frontmatter",
        "`file_surface`",
    ):
        assert instruction in procedures, instruction


def test_managed_mcp_is_not_a_user_configured_connector() -> None:
    text = mi.managed_mcp_core()
    assert "search for deferred `ciaobot` tools" in text
    assert "never ask the user to reconnect it" in text
    assert "external MCP server sign-in" in text


def test_system_prompt_raises_user_steps_as_needs_action_cards() -> None:
    text = mi.managed_mcp_core()
    assert "request_action {action:'command', params:{command:'…', note:'why'}}" in text
    assert "in the same turn" in text
    assert "only the access the task needs" in text
    for fact in ("`request_action`", "action:'provider_settings', destination:'cli_mcp'", "sudo", "cannot drive", "bypass permissions", "provider TUI"):
        assert fact in text


def test_core_says_chat_started_work_ends_with_the_session() -> None:
    """A chat's agent process takes its whole process tree down when it closes, so nohup and
    background subagents do not survive it; long jobs need a schedule or an OS service."""
    core = mi.managed_mcp_core()
    assert "ends when its agent session closes" in core
    assert "OS service (launchd, systemd)" in core


def test_core_waits_for_pull_requests_with_a_watching_loop() -> None:
    core = mi.managed_mcp_core()
    assert "with a background shell that polls or sleeps" in core
    assert "`loop {action:'start', watch:'<pull request URL>'}`" in core
