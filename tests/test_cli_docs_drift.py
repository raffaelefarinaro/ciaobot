"""The `ciao` commands the Workspace care run is told to use must exist (#1471).

`ciao/cli.py` (the operator utilities) is the truth. The packaged care
orchestrator reaches Ciaobot state through managed MCP tools and runs only
operator utilities in its shell, so the commands its preflight checks, and the
`ciao …` commands the prompt and its active step files name, are compared to
the operator parser.
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

import pytest

from ciao import cli as operator_cli
from ciao.core_prompt import managed_mcp_care_prompt

ROOT = Path(__file__).resolve().parents[1]
CARE_ROOT = ROOT / "ciao/stock/skills/ciao-capabilities/references/memory-operations"
_RETIRED = "Retired. Do not run this procedure."

Leaf = tuple[str, ...]
#: leaf -> (flags, required flags)
Surface = dict[Leaf, tuple[frozenset[str], frozenset[str]]]


def _walk(parser: argparse.ArgumentParser, prefix: Leaf = ()) -> Surface:
    groups = [
        action.choices
        for action in parser._actions
        if isinstance(getattr(action, "choices", None), dict) and action.dest != "help"
    ]
    if not groups:
        flags = {o for a in parser._actions for o in a.option_strings if o.startswith("--") and o != "--help"}
        required = {
            o for a in parser._actions if a.required and a.option_strings
            for o in a.option_strings if o.startswith("--")
        }
        return {prefix: (frozenset(flags), frozenset(required))}
    found: Surface = {}
    for choices in groups:
        for name, sub in choices.items():
            found.update(_walk(sub, (*prefix, name)))
    return found


def operator_surface() -> Surface:
    # Only top-level commands are documented as verbs; keep one-word leaves.
    return {leaf: v for leaf, v in _walk(operator_cli.build_parser()).items() if len(leaf) == 1}


def _care_prompt() -> str:
    """The care orchestrator as a managed chat runs it."""
    schedules = json.loads((ROOT / "ciao/stock/schedules.json").read_text(encoding="utf-8"))
    prompt = next(e["prompt"] for e in schedules["schedules"] if e["schedule_id"] == "system-memory-curation")
    return managed_mcp_care_prompt(prompt)


def _active_steps() -> list[str]:
    steps = [p.read_text(encoding="utf-8") for p in sorted((CARE_ROOT / "references").glob("*.md"))]
    return [s for s in steps if _RETIRED not in s]


def test_the_care_prompt_and_its_references_name_only_real_files_and_commands() -> None:
    """Every `references/…` file and `ciao …` command the unattended care run is told to use exists."""
    every_step = [p.read_text(encoding="utf-8") for p in sorted((CARE_ROOT / "references").glob("*.md"))]
    leaves = set(operator_surface())
    problems: list[str] = []
    for text in [_care_prompt(), *every_step]:
        for path in re.findall(r"`(references/[a-z0-9-]+\.md)`", text):
            if not (CARE_ROOT / path).is_file():
                problems.append(f"missing file {path}")
    for text in [_care_prompt(), *_active_steps()]:
        for first, second in re.findall(r"`ciao ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?", text):
            if (first,) in leaves:
                continue
            problems.append(f"unknown command ciao {first} {second}".strip())
    assert not problems, sorted(set(problems))


_BARE_PROCEDURE = re.compile(
    r"`((?:curation-[a-z0-9-]+|drain-legacy-queues|unsure-and-proposals|writing)\.md)`"
)


def test_the_care_run_names_only_procedure_files_that_ship() -> None:
    """The orchestrator and the guide name step files by bare name; each must exist."""
    texts = [_care_prompt(), (CARE_ROOT / "guide.md").read_text(encoding="utf-8")]
    texts += [p.read_text(encoding="utf-8") for p in sorted((CARE_ROOT / "references").glob("*.md"))]
    missing = {n for text in texts for n in _BARE_PROCEDURE.findall(text) if not (CARE_ROOT / "references" / n).is_file()}
    assert not missing, sorted(missing)


def _preflight_snippet() -> str:
    match = re.search(r"run once: `(.+?)`\. On any `missing:` line", _care_prompt(), re.S)
    assert match, "the preflight snippet changed shape"
    return match.group(1)


def test_care_preflight_checks_every_command_the_care_run_uses() -> None:
    """The preflight lists real subcommands and key flags and covers every command a step names."""
    snippet = _preflight_snippet()
    listed = [tuple(item.split()) for item in re.findall(r"chk ([a-z -]+?);", snippet)]
    leaves = set(operator_surface())
    assert listed and set(listed) <= leaves, sorted(set(listed) - leaves)
    assert snippet.startswith("{{ENGINE_PATH}}; command -v ciao; ")
    assert 'chk(){ ciao "$@" --help' in snippet and 'has(){ f=$1; shift; ciao "$@" --help' in snippet
    assert 'grep -q -- $f || echo "missing: $f"' in snippet
    for flag, command in (
        ("--with-vault", "memory-audit"), ("--write", "vault-index"), ("--json", "decisions-digest"),
    ):
        assert f"has {flag} {command}" in snippet, flag
    text = "\n".join([_care_prompt(), *(s for s in _active_steps() if s.startswith("# Step "))])
    named = {(first,) for first, _second in re.findall(r"`ciao ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?", text)}
    # learnings-cleanup is only reported to the person, never run by a step.
    unchecked = named - set(listed) - {("learnings-cleanup",)}
    assert not unchecked, sorted(unchecked)


@pytest.mark.parametrize("shell", ["bash", "zsh"])
def test_care_preflight_runs_the_same_in_bash_and_zsh(shell: str, tmp_path: Path) -> None:
    """zsh does not word-split a variable, so a `for c in "a b"; do ciao $c` loop reports every command missing there.

    The shell's own PATH leads with a stale `ciao` that has none of the commands, as
    the owner's rc files did: the snippet's leading export must check the engine's.
    """
    import shutil
    import subprocess

    from ciao.os_support.tool_path import shell_path_export

    exe = shutil.which(shell)
    if exe is None:
        pytest.skip(f"{shell} is not installed")
    stale = tmp_path / "stale"
    stale.mkdir()
    (stale / "ciao").write_text("#!/bin/sh\nexit 2\n", encoding="utf-8")
    (stale / "ciao").chmod(0o755)
    engine = tmp_path / "engine bin"
    engine.mkdir()
    fake = engine / "ciao"
    fake.write_text(
        '#!/bin/sh\n'
        'if [ "$1" = "unsure-check" ] && [ -n "$CIAO_FAKE_MISSING" ]; then exit 2; fi\n'
        'echo "usage: ciao $* --with-vault --write --json --completed-since"\n',
        encoding="utf-8",
    )
    fake.chmod(0o755)
    snippet = _preflight_snippet().replace("{{ENGINE_PATH}}", shell_path_export(str(engine), windows=False))
    env = {"PATH": f"{stale}:/usr/bin:/bin"}
    ok = subprocess.run([exe, "-c", snippet], env=env, capture_output=True, text=True, check=False)
    # Only the path it checked: the engine's, not the stale one first on the inherited PATH.
    assert ok.stdout == f"{fake}\n" and ok.returncode == 0, (shell, ok.stdout, ok.stderr)
    broken = subprocess.run(
        [exe, "-c", snippet], env={**env, "CIAO_FAKE_MISSING": "1"}, capture_output=True, text=True, check=False
    )
    assert broken.stdout.splitlines() == [str(fake), "missing: unsure-check"], (shell, broken.stdout)
