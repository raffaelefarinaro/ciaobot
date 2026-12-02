"""A deterministic stand-in for the model that runs a curated memory pass.

Used by tests/test_longmemeval_harness.py as `--extract-cmd`. It does what the
pass prompt asks with fixed rules instead of judgement: it reads the archived
transcript, uses the local memory utility to edit the throwaway guide, and writes
vault notes as files. It does not exercise the managed MCP transport. No network,
no model.

Rules, by the user's own words in each turn:
- "my cat" / "my dog": a `ciao:profile` entry;
- "I live in" / "I moved": a `memory` region entry;
- "I work": a note under `<workspace vault>/people/`;
- anything else: dropped, which is the point of curation.
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path

from ciao.memory_tool import update_region
from ciao.workspace_guide import guide_path

USER_BLOCK = re.compile(r"### User\s*\n+```text\n(.*?)\n```", re.DOTALL)


def main() -> int:
    prompt = Path(sys.argv[1]).read_text(encoding="utf-8")
    match = re.search(r"archived transcript is at (\S+?)\. ", prompt)
    if match is None:
        print("no archive in the prompt", file=sys.stderr)
        return 2
    archive = Path(match.group(1))
    if not archive.is_absolute():
        archive = Path(os.environ["CIAO_WORKSPACE"]) / archive
    scratch = Path(sys.argv[1]).parent / "scratch"
    scratch.mkdir(parents=True, exist_ok=True)
    vault = Path(os.environ["CIAO_VAULT_ROOT"]) / os.environ["CIAO_ACTIVE_WORKSPACE"]
    changed = []
    for number, text in enumerate(USER_BLOCK.findall(archive.read_text(encoding="utf-8"))):
        lowered = text.lower()
        if "my cat" in lowered or "my dog" in lowered:
            update_region(guide_path(Path.cwd()), "profile", action="add", entry=text)
            changed.append("profile entry")
        elif "i live in" in lowered or "i moved" in lowered:
            update_region(guide_path(Path.cwd()), "memory", action="add", entry=text)
            changed.append("memory entry")
        elif "i work" in lowered:
            note = vault / "people" / "me.md"
            note.parent.mkdir(parents=True, exist_ok=True)
            note.write_text(
                f"---\ntype: person\ntitle: Me\n---\n# Me\n\n- {text}\n", encoding="utf-8"
            )
            changed.append("people note")
    print("Changed: " + (", ".join(changed) or "nothing"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
