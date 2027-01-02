"""Dev-only entry point for the agentic task eval: ``python -m evals <list|run|report|compare>``.

Not part of the wheel. Docs: ``docs/TASK_EVAL.md``.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any


def _tasks_command(args: argparse.Namespace) -> int:
    """``python -m evals``: the agentic task eval (catalog, isolated runs, report, compare)."""
    from functools import partial

    from evals import task_eval

    action = getattr(args, "tasks_action", "")
    if action == "list":
        tasks = task_eval.load_tasks()
        rows = [
            {
                "id": task.id,
                "tier": task.tier,
                "category": task.category,
                "entry": task.entry["kind"],
                "requires": task.requires,
            }
            for task in tasks
        ]
        if args.json:
            print(json.dumps(rows, indent=2, ensure_ascii=False))
        else:
            for row in rows:
                print(f"{row['id']}\t{row['tier']}\t{row['category']}\t{','.join(row['requires']) or '-'}")
        return 0
    if action == "run":
        try:
            task_eval.validate_eval_model(args.provider, args.model)
        except ValueError as exc:
            print(exc, file=sys.stderr)
            return 2
        mismatch = task_eval.cli_package_mismatch()
        if mismatch:
            print(mismatch, file=sys.stderr)
            return 2
        tiers = {item.strip() for item in args.tier.split(",") if item.strip()}
        include = {item.strip() for item in args.include.split(",") if item.strip()}
        selected = [
            task
            for task in task_eval.load_tasks()
            if (not tiers or task.tier in tiers) and (not include or task.id in include)
            and (not args.category or task.category == args.category)
            # Voice has its own report and needs Claude, so the general suite leaves it out.
            and (not task.voice or task.id in include or args.category == "voice")
        ]
        if not selected:
            print("no tasks selected", file=sys.stderr)
            return 2
        if any(task.voice for task in selected) and args.provider != "claude":
            print("voice tasks need --provider claude: the spoken order comes from its session log", file=sys.stderr)
            return 2
        out = args.out or task_eval.default_report_path(args.label)
        rows = task_eval.run_suite(
            selected,
            provider=args.provider,
            model=args.model,
            label=args.label + (" (no voice mark)" if args.without_voice_mark else ""),
            repeats=args.repeats,
            jobs=args.jobs,
            out=out,
            mode=args.mode,
            session_factory=partial(
                task_eval.IsolatedEngine.boot,
                provider=args.provider,
                model=args.model,
                keep_workdir=args.keep_workdir,
                mode=args.mode,
                voice_mark=not args.without_voice_mark,
            ),
            capabilities=task_eval.available_capabilities(),
        )
        print(task_eval.render_summary(task_eval.summarize(rows)))
        print(f"wrote {len(rows)} run(s) to {out}")
        return 1 if rows and all(row["status"] == "error" for row in rows) else 0
    if action == "report":
        summary = task_eval.summarize(task_eval.read_jsonl(args.files))
        if args.json:
            print(json.dumps(summary, indent=2, ensure_ascii=False))
        else:
            print(task_eval.render_summary(summary))
        return 0
    if action == "compare":
        allow_mixed = bool(getattr(args, "allow_mixed", False))
        try:
            comparison = task_eval.compare(
                task_eval.read_jsonl([args.baseline]),
                task_eval.read_jsonl([args.candidate]),
                allow_mixed=allow_mixed,
            )
        except task_eval.MixedRunsError as exc:
            raise SystemExit(f"error: {exc}") from exc
        mixed = task_eval.mixed_runs(comparison)
        if mixed:
            print(
                "warning: --allow-mixed pooled runs of different providers or models:\n  "
                + "\n  ".join(mixed),
                file=sys.stderr,
            )
        if args.json:
            print(json.dumps(comparison, indent=2, ensure_ascii=False))
        else:
            print(task_eval.render_comparison(comparison))
        return 0
    raise SystemExit(f"unknown eval tasks action: {action!r}")


def _voice_command(args: argparse.Namespace) -> int:
    """``listen``, ``judge`` and ``calibrate``: what voice-mode users hear, and how good it is."""
    import asyncio

    from evals import task_eval, voice

    if args.voice_action == "calibrate":
        cases = voice.load_calibration()
        items = [(case["spoken"], case["expected"]) for case in cases]
        verdicts = asyncio.run(voice.judge_all(items, voice.model_asker(args.judge_model), args.jobs))
        wrong = 0
        for case, verdict in zip(cases, verdicts, strict=True):
            problems = voice.disagreements(case, verdict)
            wrong += bool(problems)
            print(f"{'DIFFERS' if problems else 'agrees '} {case['id']}" + "".join(f"\n    {p}" for p in problems))
        print(f"{args.judge_model} agrees with the hand labels on {len(cases) - wrong} of {len(cases)} transcripts")
        return 1 if wrong else 0
    every_row = task_eval.read_jsonl(args.files)
    rows = [row for row in every_row if row.get("category") == "voice" or row.get("spoken")]
    heard = [row for row in rows if row.get("spoken")]
    lost = 0
    if not heard:
        print("no voice runs in these reports", file=sys.stderr)
        return 2
    if args.voice_action == "judge":
        args.out.parent.mkdir(parents=True, exist_ok=True)
        items = [(row["spoken"], row["expected"]) for row in heard]
        for row, verdict in zip(heard, asyncio.run(
            voice.judge_all(items, voice.model_asker(args.judge_model), args.jobs)), strict=True):
            row["judge"] = {**verdict, "model": args.judge_model}
        args.out.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in every_row), encoding="utf-8")
        problems = [f"{row['task_id']} run {row['repeat']}: {row['judge']['error']}" for row in heard if "error" in row["judge"]]
        lost = len(problems)
        print(f"wrote {len(heard) - lost} verdict(s) to {args.out}")
        for problem in problems:
            print(f"no verdict for {problem}", file=sys.stderr)
    else:
        for row in rows:
            print(f"\n## {row['task_id']} run {row['repeat']} ({row['model']}, {row['label']}): {row['status']}")
            print(voice.render(row.get("spoken", []), tools=args.tools) or f"not run: {row['error'] or row['skip_reason']}")
        print()
    print(voice.summarize(rows))
    return 1 if lost else 0


def _dictation_command(args: argparse.Namespace) -> int:
    """``run``, ``report`` and ``compare``: real recordings through the Mac app's recognizers."""
    from evals import dictation, task_eval

    def scored(results: list[dict[str, Any]]) -> list[dict[str, Any]]:
        by_id = {r["id"]: r for r in recordings}
        return [{"label": args.label, **dictation.score(by_id[r["id"]], r)} for r in results if r["id"] in by_id]

    if args.dictation_action == "report":
        print(dictation.report(task_eval.read_jsonl([args.file])))
        return 0
    if args.dictation_action == "compare":
        print(dictation.compare(task_eval.read_jsonl([args.baseline]), task_eval.read_jsonl([args.candidate])))
        return 0
    recordings = dictation.load_recordings(args.recordings)
    if not recordings:
        print(f"no recordings in {args.recordings}", file=sys.stderr)
        return 2
    if args.dictation_action == "score":
        rows = scored([{"pauses": [], "seconds": 0.0, **r, "engine": args.label} for r in task_eval.read_jsonl([args.transcripts])])
        for row in rows:
            row["send"] = None  # Words only: nothing here says when it would have sent.
        return _save_dictation(rows, args)
    if not (args.endpoint_models / "smart_turn.mlmodelc").is_dir():
        print(f"no pause detection models in {args.endpoint_models}", file=sys.stderr)
        return 2
    return _save_dictation(scored(dictation.replay(recordings, args.endpoint_models)), args)


def _save_dictation(rows: list[dict[str, Any]], args: argparse.Namespace) -> int:
    from datetime import datetime

    from evals import dictation

    out = args.out or args.recordings / "results" / f"{datetime.now():%Y%m%d-%H%M%S}-{args.label}.jsonl"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows), encoding="utf-8")
    print(dictation.report(rows))
    print(f"\nwrote {len(rows)} result(s) to {out}")
    return 1 if any(row["error"] for row in rows) else 0


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m evals",
        description=(
            "Agentic task eval: boot an isolated engine per run, let Ciaobot act on a "
            "synthetic vault, grade the workspace, and record usage. 'run' makes real model calls."
        ),
    )
    tasks_sub = parser.add_subparsers(dest="tasks_action", required=True)
    tasks_list = tasks_sub.add_parser("list", help="List the task catalog.")
    tasks_list.add_argument("--json", action="store_true", help="Emit the catalog as JSON.")
    tasks_list.set_defaults(func=_tasks_command)

    tasks_run = tasks_sub.add_parser(
        "run",
        help="Run catalog tasks on isolated engines (explicit; makes real model calls).",
    )
    tasks_run.add_argument("--provider", default="claude", choices=["claude", "opencode", "codex", "agy"])
    tasks_run.add_argument(
        "--model",
        required=True,
        help="Provider model id to run. Required; the runner never defaults it.",
    )
    tasks_run.add_argument(
        "--label", default="candidate", help="Run label recorded on every row."
    )
    tasks_run.add_argument(
        "--repeats", type=int, default=3, help="Runs per task; the summary shows medians."
    )
    tasks_run.add_argument(
        "--jobs", type=int, default=1, help="Engines booted concurrently (each is a full engine)."
    )
    tasks_run.add_argument(
        "--include", default="", help="Comma-separated task ids (default: the whole catalog, without the voice tasks)."
    )
    tasks_run.add_argument("--category", default="", help="Only this category, for example voice.")
    tasks_run.add_argument(
        "--without-voice-mark", action="store_true",
        help="Send voice tasks as ordinary messages, to measure what the voice instruction changes.",
    )
    tasks_run.add_argument(
        "--tier", default="", help="Comma-separated tiers: easy, medium, hard (default: all)."
    )
    from ciao.config import PERMISSION_MODES  # noqa: PLC0415

    tasks_run.add_argument(
        "--mode", choices=PERMISSION_MODES, default=None,
        help=(
            "Permission mode the run's chats start in (default per provider: "
            "claude, codex and agy auto; opencode bypass). Recorded on every row."
        ),
    )
    tasks_run.add_argument(
        "--out", type=Path, default=None,
        help="JSONL report path (default: .runtime/evals/tasks/<stamp>-<label>.jsonl).",
    )
    tasks_run.add_argument(
        "--keep-workdir", action="store_true",
        help="Keep each run's throwaway workspace on disk for debugging.",
    )
    tasks_run.set_defaults(func=_tasks_command)

    tasks_report = tasks_sub.add_parser(
        "report", help="Summarize one or more task-eval JSONL reports."
    )
    tasks_report.add_argument("files", nargs="+", type=Path)
    tasks_report.add_argument("--json", action="store_true", help="Emit the summary as JSON.")
    tasks_report.set_defaults(func=_tasks_command)

    tasks_compare = tasks_sub.add_parser(
        "compare", help="Compare a baseline and a candidate task-eval JSONL report."
    )
    tasks_compare.add_argument("--baseline", type=Path, required=True)
    tasks_compare.add_argument("--candidate", type=Path, required=True)
    tasks_compare.add_argument(
        "--allow-mixed",
        action="store_true",
        help="Pool a task's runs even when one side mixes providers or models (warns on stderr).",
    )
    tasks_compare.add_argument(
        "--json", action="store_true", help="Emit the comparison as JSON."
    )
    tasks_compare.set_defaults(func=_tasks_command)

    listen = tasks_sub.add_parser("listen", help="Print what a voice-mode user heard in each voice run.")
    listen.add_argument("files", nargs="+", type=Path)
    listen.add_argument("--tools", action="store_true", help="Also show the tool calls and results between the words.")
    listen.set_defaults(func=_voice_command, voice_action="listen")
    judge = tasks_sub.add_parser("judge", help="Grade voice runs with a second model (makes real model calls).")
    judge.add_argument("files", nargs="+", type=Path)
    judge.add_argument("--out", type=Path, required=True, help="JSONL report with the verdicts added.")
    judge.set_defaults(func=_voice_command, voice_action="judge")
    calibrate = tasks_sub.add_parser(
        "calibrate", help="Check the voice judge against hand-labelled transcripts (makes real model calls).")
    calibrate.set_defaults(func=_voice_command, voice_action="calibrate")
    for command in (judge, calibrate):
        command.add_argument("--judge-model", required=True, help="Claude model that grades; not the one under test.")
        command.add_argument("--jobs", type=int, default=4, help="Verdicts asked for at once.")

    from evals import dictation  # noqa: PLC0415

    heard = tasks_sub.add_parser("dictation", help="Score dictation on your own recordings (this Mac only, no model calls).")
    heard_sub = heard.add_subparsers(dest="dictation_action", required=True)
    heard_run = heard_sub.add_parser("run", help="Transcribe every recording with every installed recognizer and score it.")
    heard_score = heard_sub.add_parser("score", help="Score another recognizer's transcripts of the same recordings.")
    heard_score.add_argument("transcripts", type=Path, help='JSONL rows: {"id": ..., "text": ..., "seconds": ...}.')
    for command in (heard_run, heard_score):
        command.add_argument("--label", required=True, help="Name of this run, for example baseline.")
        command.add_argument("--recordings", type=Path, default=dictation.RECORDINGS)
        command.add_argument("--out", type=Path, default=None, help="JSONL report (default: results/ beside the recordings).")
    heard_run.add_argument(
        "--endpoint-models", type=Path,
        default=Path.home() / "Applications/Ciaobot.app/Contents/Resources/VoiceEndpoint",
        help="Pause detection models (default: the installed app's).",
    )
    heard_report = heard_sub.add_parser("report", help="Print the score of a saved run.")
    heard_report.add_argument("file", type=Path)
    heard_compare = heard_sub.add_parser("compare", help="Compare two saved runs on the same recordings.")
    heard_compare.add_argument("--baseline", type=Path, required=True)
    heard_compare.add_argument("--candidate", type=Path, required=True)
    for command in (heard_run, heard_score, heard_report, heard_compare):
        command.set_defaults(func=_dictation_command)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
