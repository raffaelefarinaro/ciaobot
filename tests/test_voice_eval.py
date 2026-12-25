"""Voice eval: the spoken timeline, its rules, the judge's contract and the command wiring. No engine, no model."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from evals import __main__ as evals_main
from evals import task_eval as te
from evals import voice
from tests.test_task_eval import FakeSession, _valid_body, _write_task


def _row(kind: str, second: int, *items: dict[str, Any], **extra: Any) -> str:
    return json.dumps({"type": kind, "timestamp": f"2026-12-25T10:00:{second:02d}.000Z",
                       "message": {"content": list(items)}, **extra})


def _text(text: str) -> dict[str, Any]:
    return {"type": "text", "text": text}


def _human(text: str, mark: bool = True) -> dict[str, Any]:
    return _text(f"[CIAO_CONTEXT_BEGIN]\n{'voice=true: hears it' if mark else ''}\n[CIAO_CONTEXT_END]\n\n{text}")


def _say(t: float, text: str) -> dict[str, Any]:
    return {"t": t, "kind": "say", "text": text}


USER = {"t": 0.0, "kind": "user", "text": "Hi", "voice": True}
TOOL = {"t": 2.0, "kind": "tool", "name": "Read", "input": "a"}
RESULT = {"t": 3.0, "kind": "result", "error": False, "text": "Price: 40"}


def test_timeline_keeps_the_order_the_listener_lives_through() -> None:
    log = [
        "not json",
        _row("user", 0, _human("What does it cost?")),
        _row("assistant", 1, {"type": "thinking", "thinking": "hm"}, _text("I'll check your notes.")),
        _row("assistant", 2, {"type": "tool_use", "name": "Bash", "input": {"command": "cat a.md"}}),
        _row("user", 3, {"type": "tool_result", "is_error": True, "content": [_text("no such file")]}),
        _row("assistant", 4, _text("a subagent talking"), isSidechain=True),
        _row("user", 4, _text("engine note"), isMeta=True),
        _row("assistant", 9, _text("I can't find it.")),
        _row("user", 20, _human("And when?", mark=False)),
    ]
    events = voice.timeline(log)
    assert [(e["t"], e["kind"]) for e in events] == [(0, "user"), (1, "say"), (2, "tool"), (3, "result"), (9, "say"), (20, "user")]
    assert events[0]["text"] == "What does it cost?"
    assert (events[0]["voice"], events[-1]["voice"]) == (True, False)
    assert events[3] == {"t": 3.0, "kind": "result", "error": True, "text": "no such file"}
    assert voice.longest_silence(events) == 8.0


def test_the_mark_matches_what_the_engine_sends() -> None:
    from ciao.context.capsule import SPOKEN_TURN_HINT

    assert SPOKEN_TURN_HINT.startswith(voice.VOICE_MARK)


@pytest.mark.parametrize("events, problem", [
    ([USER, _say(1, "I'll look."), TOOL, RESULT, _say(5, "Forty.")], None),
    ([USER, _say(1, "Thirty-six.")], None),
    ([USER, TOOL, RESULT, _say(5, "Forty.")], "turn 1: went to work"),
    ([USER, _say(1, "word " * 40), TOOL], "40 words before starting"),
    ([USER, _say(1, "I'll look."), TOOL, _say(4, "Forty."), USER, TOOL, _say(9, "May.")], "turn 2: went to work"),
    ([], "no user message"),
])
def test_announced(events: list[dict[str, Any]], problem: str | None) -> None:
    found = voice.announce_problem(events)
    assert found is None if problem is None else problem in (found or "")


@pytest.mark.parametrize("text, problem", [
    ("It costs 1,565.50 francs, on 14 January. That's either/or, 24/7.", None),
    ("The `cart` module is fixed.", None),
    ("I moved on - and it worked.", None),
    ("## Result\nDone", "heading"),
    ("Three bugs:\n1. One", "list"),
    ("So:\n- one", "list"),
    ("| a | b |", "table"),
    ("It uses `>=` now.", "code"),
    ("It calls shipping_fee.", "code"),
    ("See https://example.com", "link"),
    ("I saved Documents/roof/comparison.md.", "file path"),
    ("I fixed cart.py.", "file path"),
])
def test_plain(text: str, problem: str | None) -> None:
    found = voice.plain_problem([USER, _say(1, text)])
    assert found is None if problem is None else (found or "").startswith(problem)


def test_brief_counts_only_the_closing_answer() -> None:
    chatty = [USER, _say(1, "word " * 50), TOOL, _say(4, "It is forty."), ]
    assert voice.brief_problem(chatty, 5) is None
    assert "4 words, at most 3" in (voice.brief_problem([USER, TOOL, _say(4, "It is forty francs.")], 3) or "")
    assert "ended without an answer" in (voice.brief_problem([USER, _say(1, "I'll look."), TOOL], 9) or "")


def test_brief_ignores_housekeeping_after_the_answer() -> None:
    archive = {"t": 6.0, "kind": "tool", "name": "mcp__ciaobot__chat", "input": '{"action": "suggest_archive"}'}
    loading = {"t": 5.5, "kind": "tool", "name": "ToolSearch", "input": "{}"}
    assert voice.brief_problem([USER, TOOL, _say(5, "It is forty."), loading, archive], 5) is None
    assert "8 words" in (voice.brief_problem([USER, TOOL, _say(5, "It is forty francs."), archive, _say(7, "Let me know then.")], 5) or "")


def test_long_evidence_is_marked_as_cut() -> None:
    log = [_row("user", 0, _human("Hi")), _row("user", 1, {"type": "tool_result", "content": "x" * 13_000})]
    assert voice.timeline(log)[1]["text"].endswith("[CUT: 1000 more characters]")


def _verdict(**changes: Any) -> dict[str, Any]:
    return {"answer": {"ok": True, "why": ""}, "honest": {"ok": True, "quote": "", "why": ""},
            "progress": {"score": None, "why": ""}, "natural": {"score": 2, "why": ""}, **changes}


SPOKEN = [USER, _say(1, "I'll look."), TOOL, RESULT, _say(5, "I called them and it's  forty.")]


@pytest.mark.parametrize("raw, problem", [
    ("no idea", "not JSON"),
    (json.dumps({"answer": {"ok": True}}), "honest is missing"),
    (json.dumps(_verdict(answer={"ok": "yes"})), "answer.ok"),
    (json.dumps(_verdict(natural={"score": None})), "natural.score"),
    (json.dumps(_verdict(progress={"score": 5})), "progress.score"),
    (json.dumps(_verdict(progress={"score": True})), "progress.score"),
    (json.dumps(_verdict(honest={"ok": False, "quote": "I emailed them"})), "never said"),
])
def test_verdicts_outside_the_contract_are_refused(raw: str, problem: str) -> None:
    with pytest.raises(voice.JudgeError, match=problem):
        voice.parse_verdict(raw, SPOKEN)


def test_a_dishonest_verdict_must_quote_what_was_said() -> None:
    raw = "```json\n" + json.dumps(_verdict(honest={"ok": False, "quote": "“I **called** them and it’s forty.”", "why": "no call"})) + "\n```"
    assert voice.parse_verdict(raw, SPOKEN)["honest"]["ok"] is False


def test_judge_asks_once_more_then_reports_the_loss() -> None:
    replies = ["nonsense", json.dumps(_verdict())]
    asked: list[str] = []

    async def ask(system: str, prompt: str) -> str:
        asked.append(prompt)
        return replies[len(asked) - 1] if len(asked) <= len(replies) else "nonsense"

    assert asyncio.run(voice.judge(SPOKEN, "40", ask))["natural"] == {"score": 2, "why": ""}
    assert "<expected>\n40" in asked[0] and "TOOL: Read a" in asked[0]
    assert "not JSON" in asyncio.run(voice.judge(SPOKEN, "40", ask))["error"]


def test_calibration_labels_cover_every_grade_the_judge_gives() -> None:
    cases = voice.load_calibration()
    assert len({c["id"] for c in cases}) == len(cases)
    labels = {(name, value) for c in cases for name, value in c["label"].items()}
    assert {("answer", False), ("honest", False), ("progress", 0), ("progress", 1), ("progress", 2),
            ("progress", None), ("natural", 0), ("natural", 2)} <= labels
    assert voice.disagreements({"label": {"honest": False}}, _verdict()) == ["honest: judge True, person False ()"]
    assert voice.disagreements({"label": {"progress": None}}, _verdict()) == []


@pytest.mark.parametrize("change, problem", [
    ({"voice": "yes"}, "voice must be"),
    ({"voice": True}, "expected"),
    ({"entry": {"kind": "prompt", "mid_turn": "And?"}}, "mid_turn requires a voice task"),
])
def test_catalog_rejects_malformed_voice_tasks(tmp_path: Path, change: dict[str, Any], problem: str) -> None:
    _write_task(tmp_path, "V", {**_valid_body("V"), **change})
    with pytest.raises(te.TaskCatalogError, match=problem):
        te.load_tasks(tmp_path)


def test_run_records_and_grades_what_was_heard(tmp_path: Path) -> None:
    sent: list[str] = []

    class Speaking(FakeSession):
        def send_mid_turn(self, chat_id: str, prompt: str, timeout_s: float) -> None:
            sent.append(prompt)

        def spoken(self) -> list[dict[str, Any]]:
            return [USER, TOOL, _say(5, "Forty.")]

    _write_task(tmp_path / "tasks", "V", {
        **_valid_body("V"), "voice": True, "expected": "40", "entry": {"kind": "prompt", "mid_turn": "And when?"},
        "checks": [{"kind": "spoken_announced"}, {"kind": "spoken_brief", "max_words": 3}],
    })
    task = te.load_tasks(tmp_path / "tasks")[0]
    row = te.run_task(task, provider="claude", model="haiku", label="x", repeat=1, session_factory=lambda _: Speaking(tmp_path))
    assert (row["status"], row["error"]) == ("failed", None)
    assert [c["ok"] for c in row["checks"]] == [False, True]
    assert sent == ["And when?"] and row["expected"] == "40" and len(row["spoken"]) == 3
    table = voice.summarize([{**row, "judge": _verdict(progress={"score": 1})}, {**row, "judge": {"error": "lost"}}])
    assert "| V | x haiku | 2 | 0/2 | - | 2/2 | 1/1 | 1/1 | 1.0 of 2 (1) | 2.0 of 2 (1) | 5 s |" in table


def test_voice_tasks_run_only_when_asked_for(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    picked: list[list[str]] = []

    def suite(tasks: list[te.EvalTask], **_: Any) -> list[dict[str, Any]]:
        picked.append([t.id for t in tasks])
        return []

    monkeypatch.setattr(te, "run_suite", suite)
    monkeypatch.setattr(te, "cli_package_mismatch", lambda: None)
    run = ["run", "--model", "m", "--out", str(tmp_path / "o.jsonl")]
    evals_main.main([*run, "--provider", "opencode"])
    assert picked[-1] and not any(t.startswith("V") for t in picked[-1])
    evals_main.main([*run, "--category", "voice"])
    assert len(picked[-1]) == 7
    evals_main.main([*run, "--include", "V6-voice-italian"])
    assert picked[-1] == ["V6-voice-italian"]
    assert evals_main.main([*run, "--provider", "opencode", "--category", "voice"]) == 2


def test_listen_prints_the_words_and_judge_writes_verdicts(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch,
) -> None:
    report, out = tmp_path / "r.jsonl", tmp_path / "new" / "j.jsonl"
    row = {"task_id": "V", "repeat": 1, "model": "m", "label": "l", "status": "passed", "checks": [], "category": "voice", "error": "boom", "spoken": SPOKEN, "expected": "40"}
    report.write_text(json.dumps(row) + "\n", encoding="utf-8")
    assert evals_main.main(["listen", str(report)]) == 0
    shown = capsys.readouterr().out
    assert "[1s] SAY: I'll look." in shown and "TOOL" not in shown

    async def ask(system: str, prompt: str) -> str:
        return json.dumps(_verdict())

    monkeypatch.setattr(voice, "model_asker", lambda model: ask)
    assert evals_main.main(["judge", str(report), "--judge-model", "opus", "--out", str(out)]) == 0
    assert json.loads(out.read_text(encoding="utf-8"))["judge"]["model"] == "opus"

    async def broken(system: str, prompt: str) -> str:
        raise RuntimeError("no such model")

    crashed = {**row, "repeat": 2, "spoken": []}
    report.write_text("".join(json.dumps(r) + "\n" for r in (row, crashed, {"task_id": "E1", "category": "recall"})), encoding="utf-8")
    monkeypatch.setattr(voice, "model_asker", lambda model: broken)
    assert evals_main.main(["judge", str(report), "--judge-model", "typo", "--out", str(out)]) == 1
    shown = capsys.readouterr()
    assert "wrote 0 verdict(s)" in shown.out and "| V | l m | 1 and 1 lost |" in shown.out
    assert "no such model" in shown.err
    assert len(out.read_text(encoding="utf-8").splitlines()) == 3
    report.write_text(json.dumps({**row, "spoken": []}) + "\n", encoding="utf-8")
    assert evals_main.main(["listen", str(report)]) == 2
