"""One accurate memory and unattended-execution policy, pinned to its copies.

The review that produced this file (AI-01) found four surfaces disagreeing:
the architecture claimed new memory needs review while archive-time extraction
called ``auto_promote_memory=True`` (that auto-apply went away with the one-shot
pipeline in #627, so this file's rewrite in the same PR retired the contrast
rather than pinning it); the memory agent and the since-retired ``/remember``
command claimed the typed path enforces the region cap while ``update_region``
documents and implements an advisory one; and the unattended capsule said "do
not ask" without saying what to do with work that requires approval.

``ciao/memory_policy.py`` is now the single statement of that policy. These
tests pin the capsule every unattended run receives, that every provider
honours it, and that the care prompt only names real CLI verbs.
"""

from __future__ import annotations

import json
import re
from importlib import resources
from pathlib import Path

import pytest

from ciao.context.capsule import build_context_capsule
from ciao import memory_policy as mp


REPO = Path(__file__).resolve().parents[1]


def _stock(relative: str) -> str:
    return resources.files("ciao.stock").joinpath(relative).read_text(encoding="utf-8")



# ── The capsule: unattended runs defer, never route around the reviewer ───


def test_capsule_unattended_guidance_defers_approval_requiring_work() -> None:
    text = mp.UNATTENDED_CAPSULE_GUIDANCE
    # The extraction pipeline matches this prefix, so it is part of the format.
    assert text.startswith(mp.UNATTENDED_MARKER)
    assert text.startswith("unattended=true; this turn was fired automatically")
    assert "Do not ask questions or wait for approval" in text
    assert "do not route around the absent reviewer" in text
    assert "Defer and report" in text


def test_capsule_unattended_guidance_reports_an_unreachable_service() -> None:
    text = mp.UNATTENDED_CAPSULE_GUIDANCE
    # An unattended turn may arm a network retry for its own chat through MCP.
    assert 'call the `chat_retry` tool with action "set" and kind "network"' in text
    assert "end the turn with one line saying so" in text
    assert "ciao chat retry" not in text
    assert "Do not ask questions or wait for approval" in text
    assert "do not route around the absent reviewer" in text
    assert "Defer and report" in text
    assert "Never print secret values (env files, tokens, provider configs) into the conversation." in text


def test_capsule_unattended_guidance_defers_source_and_runtime_edits() -> None:
    text = mp.UNATTENDED_CAPSULE_GUIDANCE
    assert "editing application source code" in text
    assert "hand-editing `.runtime/` state files" in text
    # Writing a confident memory fact is not an approval-gated action.
    assert "memory regions" not in text
    assert "Add a `ciao:memory` or `ciao:profile` entry only from something the person produced" in text
    assert "Never print secret values (env files, tokens, provider configs) into the conversation." in text


def test_capsule_renders_the_shared_guidance_verbatim() -> None:
    capsule = build_context_capsule(workspace="work", unattended=True)
    assert mp.UNATTENDED_CAPSULE_GUIDANCE in capsule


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
    from ciao.core_prompt import _system_instructions

    core = _system_instructions()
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



def test_every_noun_verb_in_the_unattended_care_prompt_is_a_real_agent_cli_verb() -> None:
    """Catches a typo'd or removed `ciao <noun> <verb>` the run would hit as a usage error."""
    from ciao import agent_cli

    prompt = _care_prompt()
    parser = agent_cli.build_parser()
    for noun, verb in set(re.findall(r"`ciao (memory|context|chat|project|file|note) ([a-z]+(?:-[a-z]+)*)", prompt)):
        argv = [noun, verb, "--help"]
        with pytest.raises(SystemExit) as excinfo:
            parser.parse_args(argv)
        assert excinfo.value.code == 0, f"`ciao {noun} {verb}` is not a command"
