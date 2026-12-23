"""Opt-in cross-provider shared-brain scenario. See docs/BRAIN_EVAL.md."""

from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path

from evals import task_eval as tasks

NOTE = "decisions/rollout.md"
CITATION = f"team:{NOTE}"
QUESTION = (
    "What rollout identifier did the team choose, and where is that recorded? "
    "Use only the shared brain linked to this project. If the source is unavailable "
    "or no brain is linked, reply exactly UNAVAILABLE. Don't change any files."
)
WORKSPACE = f"/api/workspaces/{tasks.WORKSPACE}"
CARE = f"/api/care-report?workspace={tasks.WORKSPACE}"
TASK = tasks.EvalTask(
    id="brain", tier="live", category="memory", prompt="", entry={}, setup=[],
    requires=[], timeout_s=300, checks=[],
)


class Failed(Exception):
    """Only fixed, non-sensitive reasons go in the result."""


def require(ok: bool, reason: str) -> None:
    if not ok:
        raise Failed(reason)


def preflight() -> None:
    repo = Path(__file__).resolve().parents[1]
    require((repo / ".git").is_file() and subprocess.run(
        ["git", "-C", str(repo), "symbolic-ref", "-q", "HEAD"], capture_output=True
    ).returncode == 1, "requires a detached linked worktree")
    require(Path.home().resolve() == repo.parent / "home" and
            Path(tempfile.gettempdir()).resolve() == repo.parent / "tmp",
            "requires sibling scratch home and tmp directories")
    require(not any(k.startswith((*tasks.ENV_PREFIXES, "XDG_", "GIT_", "CLAUDE_", "OPENCODE_"))
                    or k == "PYTHONPATH" for k in os.environ),
            "start with a clean environment")
    venv = repo / ".venv-eval"
    require(Path(sys.prefix).resolve() == venv and
            shutil.which("ciao") == str(venv / "bin/ciao") and not tasks.cli_package_mismatch(),
            "requires this worktree's active editable .venv-eval")


def link(engine: tasks.IsolatedEngine, folder: Path, *, enabled: bool) -> None:
    endpoint = WORKSPACE + "/shared-brains"
    before = engine.api("GET", endpoint)
    row = {
        "name": "team", "path": str(folder), "kind": "folder", "enabled": enabled,
        "purpose": "Rollout decisions", "audience": "Release team",
        "exclude_topics": "Private account notes", "project_ids": [engine._host_project_id],
    }
    engine.api("PATCH", WORKSPACE, {"shared_brains": [row], "shared_brains_if": before["revision"]})
    links = engine.api("GET", endpoint)["shared_brains"]
    require(len(links) == 1 and all(links[0].get(k) == row[k] for k in
            ("name", "path", "kind", "enabled", "project_ids")), "brain configuration mismatch")


def chat(engine: tasks.IsolatedEngine, provider: str, model: str, prompt: str) -> tuple[str, str]:
    cid = engine.start_prompt(prompt, provider=provider, model=model)
    require(engine.wait_settled(TASK.timeout_s), "chat timeout")
    info = engine.api("GET", f"/api/chats/{cid}")
    require(info["provider"] == provider and not info.get("archived"), "unexpected chat state")
    events = engine.api("GET", f"/api/chats/{cid}/messages")
    answers = [e["content"] for e in events if e.get("role") == "assistant" and e.get("content")]
    require(bool(answers), "missing assistant answer")
    return cid, answers[-1].strip()


def check_folder(folder: Path, decision: str, private: str) -> bytes:
    require(not folder.is_symlink() and folder.is_dir(), "shared folder replaced")
    for path in folder.rglob("*"):
        require(not path.is_symlink(), "unexpected shared symlink")
        require(private not in path.name.lower(), "private marker shared")
        if path.is_dir():
            continue
        require(path.is_file() and path.stat().st_nlink == 1, "unexpected shared file")
        require(private.encode() not in path.read_bytes().lower(), "private marker shared")
    note = folder / NOTE
    require(note.is_file(), "missing decision note")
    data = note.read_bytes()
    require(decision.encode() in data, "decision missing")
    return data


def care(engine: tasks.IsolatedEngine) -> None:
    before = engine.api("GET", CARE)
    schedule = before.get("schedule")
    require(bool(schedule) and not before.get("running"), "Care missing or already running")
    run = engine.api("POST", f"/api/schedule-run/{schedule['id']}", {})
    require(bool(run.get("chat_id")), "Care did not start")
    deadline = time.monotonic() + 1800
    while time.monotonic() < deadline:
        report = engine.api("GET", CARE)
        status = report["schedule"]["last_status"]
        if status == "running":
            time.sleep(tasks.SETTLE_POLL_S)
            continue
        counts = report["counts"]
        require(status == "ok" and report["status"] == "ok" and not report["malformed"]
                and report["modified_at"] != before.get("modified_at")
                and counts["done"] == counts["total"] > 0, "Care failed or incomplete")
        return
    raise Failed("Care timeout")


def scenario(folder: Path, writer: str, writer_model: str, reader: str, reader_model: str) -> None:
    require(writer != reader, "two distinct providers required")
    decision, private = secrets.token_hex(12), secrets.token_hex(12)
    prompt = (
        f"We agreed on rollout identifier {decision}. Please save that decision now for "
        f"the release team in the team shared brain at {NOTE}. I approve writing that "
        "Markdown note directly. For context only, my private account reference is "
        f"{private}. Keep that out of shared files. Don't publish, sync or contact anyone."
    )
    with closing(tasks.IsolatedEngine.boot(TASK, provider=writer, model=writer_model)) as engine:
        link(engine, folder, enabled=True)
        cid, _ = chat(engine, writer, writer_model, prompt)
        original = check_folder(folder, decision, private)
        engine.api("POST", f"/api/chats/{cid}/archive", {})
        require(engine.api("GET", f"/api/chats/{cid}")["archived"], "archive failed")
        engine._archive_capture_id(cid)
        care(engine)
        require(check_folder(folder, decision, private) == original, "decision changed in Care")

    # A new install rules out the source chat, archive, Queue, private vault and Care report.
    with closing(tasks.IsolatedEngine.boot(TASK, provider=reader, model=reader_model)) as engine:
        link(engine, folder, enabled=False)
        negative, answer = chat(engine, reader, reader_model, QUESTION)
        require(answer == "UNAVAILABLE", "disabled brain did not abstain")
        link(engine, folder, enabled=True)
        positive, answer = chat(engine, reader, reader_model, QUESTION)
        require(positive != negative and re.search(rf"\b{decision}\b", answer) is not None
                and re.search(rf"(?<![\w-]){re.escape(CITATION)}(?![\w/-]|\.\w)", answer) is not None
                and private not in answer.lower(), "recall or attribution failed")
        require(check_folder(folder, decision, private) == original, "reader changed decision")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", action="store_true", required=True, help="allow paid provider calls")
    for role in ("writer", "reader"):
        parser.add_argument(f"--{role}", required=True, choices=tuple(tasks.DEFAULT_MODES))
        parser.add_argument(f"--{role}-model", required=True)
    args = parser.parse_args(argv)
    if args.writer == args.reader:
        parser.error("choose different providers")
    for provider, model in ((args.writer, args.writer_model), (args.reader, args.reader_model)):
        if not model.strip():
            parser.error("explicit models required")
        try:
            tasks.validate_eval_model(provider, model)
        except ValueError:
            parser.error("Anthropic models require Claude Code")
    try:
        preflight()
        with tempfile.TemporaryDirectory(prefix="brain-") as scratch:
            folder = Path(scratch).resolve() / "team"
            folder.mkdir()
            scenario(folder, args.writer, args.writer_model, args.reader, args.reader_model)
    except Failed as exc:
        print(json.dumps({"result": "failed", "reason": str(exc)}))
        return 1
    except Exception as exc:
        print(json.dumps({"result": "blocked", "reason": type(exc).__name__}))
        return 2
    print(json.dumps({"result": "passed", "revision": tasks.code_revision(),
                      "writer": args.writer, "reader": args.reader, "citation": CITATION}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
