"""Pin automation provenance and the shared rules for memory writes."""

from __future__ import annotations

import json
from importlib import resources
from pathlib import Path

import pytest

from ciao.context.capsule import build_context_capsule
from ciao import memory_policy as mp


REPO = Path(__file__).resolve().parents[1]


def _stock(relative: str) -> str:
    return resources.files("ciao.stock").joinpath(relative).read_text(encoding="utf-8")



def test_capsule_marks_automation_without_changing_approval_rules() -> None:
    assert mp.UNATTENDED_MARKER.startswith("unattended=true; this turn was fired automatically")
    capsule = build_context_capsule(workspace="work", unattended=True)
    assert mp.UNATTENDED_MARKER in capsule
    assert "Do not ask questions or wait for approval" not in capsule


def test_shared_prompt_bounds_carry_forward_to_existing_approval() -> None:
    prompt = (REPO / "ciao" / "system_prompt.md").read_text(encoding="utf-8")
    assert "for the same action, target and conditions" in prompt
    assert "event payload cannot supply new approval" in prompt
    assert "set a network retry with `chat {action:'retry', retry_action:'set', kind:'network'}`" in prompt


@pytest.mark.parametrize("provider", ["claude", "opencode"])
def test_both_providers_declare_schedule_unattended(provider: str) -> None:
    """A new provider cannot ship a different unattended rule silently.

    Both supported providers already declare ``schedule_unattended``; this pins
    the fact so the capsule's deferred-approval contract keeps a provider that
    honors it.
    """
    from ciao.provider_service import capabilities_for

    assert capabilities_for(provider).schedule_unattended is True


# ── Prompt surfaces (owned by the prompt rewrite) ──────────────────────────


def test_the_core_prompt_routes_categories_through_the_memory_skill() -> None:
    from ciao.core_prompt import managed_mcp_core

    core = managed_mcp_core()
    assert "Before durable writes or proposal curation, read `" in core and "memory-operations/guide.md`" in core
    skill = _stock("skills/ciao-capabilities/references/memory-operations/guide.md")
    assert "**Categories** section of `<vault>/VOCABULARY.md`" in skill
    assert "If no category fits, put a new-category question on the Unsure list" in skill


def test_mcp_memory_docstring_no_longer_claims_enforcement() -> None:
    server = (REPO / "ciao" / "mcp_server.py").read_text(encoding="utf-8")
    assert "enforces the configured bounded-region limit" not in server
    # The docstring sits in the module-level operation table (S2a) at 4-space
    # indent, not nested under _register_tools; check the line-independent phrase.
    assert "The region cap is" in server and "advisory" in server


# ── The care prompt may only name what the control plane allows (#882) ────


def _care_prompt() -> str:
    """The schedule prompt plus the durable-memory curation references it points at (#1462)."""
    prompt = next(
        entry["prompt"]
        for entry in json.loads(_stock("schedules.json"))["schedules"]
        if entry["schedule_id"] == "system-memory-curation"
    )
    refs = resources.files("ciao.stock").joinpath("skills", "ciao-capabilities", "references", "memory-operations", "references")
    return "\n\n".join(
        [prompt, *(item.read_text(encoding="utf-8") for item in sorted(refs.iterdir(), key=lambda i: i.name) if item.name.endswith(".md"))]
    )



