"""Dictation eval: take selection, scoring, the send rule and the reports. No Mac build, no audio model."""

from __future__ import annotations

import array
import json
import re
import wave
from pathlib import Path
from typing import Any

import pytest

from evals import __main__ as evals_main
from evals import dictation as d

REPO = Path(__file__).resolve().parents[1]


def _take(folder: Path, clip: str, take: str, *, loud: int = 50, quiet: int = 50, **extra: Any) -> dict[str, Any]:
    """A recording with ``loud`` then ``quiet`` frames of 20 ms."""
    row = {"id": clip, "take": take, "lang": "en", "group": "g", "mic": "m", "said": "Call Ada at four.",
           "must": ["Ada", "four|16:00"], "send": "end", **extra}
    (folder / clip).mkdir(parents=True, exist_ok=True)
    (folder / clip / f"{take}.json").write_text(json.dumps(row), encoding="utf-8")
    with wave.open(str(folder / clip / f"{take}.wav"), "wb") as file:
        file.setnchannels(1)
        file.setsampwidth(2)
        file.setframerate(16000)
        file.writeframes(array.array("h", [3000] * 320 * loud + [0] * 320 * quiet).tobytes())
    return row


def _result(text: str, *pauses: tuple[float, str, str | None], clip: str = "a", engine: str = "apple") -> dict[str, Any]:
    return {"id": clip, "engine": engine, "text": text, "seconds": 0.5,
            "pauses": [{"t": t, "event": e, "heard": h} for t, e, h in pauses]}


DONE = ((2.0, "endpoint", "Call Ada at four."), (3.3, "endpointConfirmed", None))


def test_newest_take_counts_and_discarded_ones_do_not(tmp_path: Path) -> None:
    _take(tmp_path, "a", "20270101-100000-000")
    _take(tmp_path, "a", "20270101-110000-000", loud=75)
    _take(tmp_path, "discarded", "20270101-120000-000")
    (tmp_path / "results").mkdir()
    (tmp_path / "results" / "x.jsonl").write_text("{}", encoding="utf-8")
    [row] = d.load_recordings(tmp_path)
    assert (row["take"], row["last_voice"]) == ("20270101-110000-000", 1.5)


def test_a_click_is_not_the_last_word(tmp_path: Path) -> None:
    _take(tmp_path, "a", "20270101-100000-000", loud=2)
    assert d.load_recordings(tmp_path)[0]["last_voice"] == 0


def test_words_ignore_what_cannot_be_heard() -> None:
    assert d.words("Um, it's 1,250 — OK?", "en") == ["it", "s", "1250", "ok"]
    assert d.words("Com’è, ehm: €1.250!", "it") == d.words("com'è 1.250 euro", "it")
    assert d.words("€40 +22%", "en") == ["40", "euros", "plus", "22", "percent"]
    assert d.words("The 1st of 3, at six", "en") == d.words("the first of three at 6", "en")
    assert d.words("Il quindici, alle otto", "it") == d.words("il 15 alle 8", "it")


def test_edits_count_dropped_added_and_changed_words() -> None:
    assert d.edits("a b c".split(), "a x c d".split()) == 2
    assert d.edits([], "made up".split()) == 2
    assert d.edits("a b".split(), []) == 2


@pytest.fixture
def recording(tmp_path: Path) -> dict[str, Any]:
    _take(tmp_path, "a", "20270101-100000-000", loud=90, quiet=100)
    return d.load_recordings(tmp_path)[0]


def test_accepted_spellings_are_not_errors_but_a_wrong_name_is(recording: dict[str, Any]) -> None:
    row = d.score(recording, _result("call ada at 16:00", *DONE))
    assert (row["wrong"], row["missed"], row["send_problem"]) == (0, [], None)
    row = d.score(recording, _result("Call Adam at 4.", *DONE))
    assert (row["wrong"], row["missed"]) == (1, ["Ada"])


@pytest.mark.parametrize(("send", "pauses", "problem"), [
    ("end", DONE, None),
    ("end", (), "did not send"),
    ("end", ((0.5, "endpoint", "Call Ada."), (1.7, "endpointConfirmed", None)), "sent before the last word"),
    ("end", ((0.5, "endpoint", "Call"), (1.0, "continued", None), *DONE), None),
    ("end", ((0.5, "endpoint", "Call"), (1.0, "continued", None), (1.2, "endpointConfirmed", None)), "did not send"),
    ("never", DONE, "sent an unfinished message"),
    ("never", ((2.0, "endpoint", "Milk, eggs and"), (3.3, "endpointConfirmed", None)), None),
    ("never", ((2.0, "endpoint", None), (3.3, "endpointConfirmed", None)), "sent an unfinished message"),
    ("any", (), None),
    (None, DONE, None),
])
def test_send_rule(recording: dict[str, Any], send: str | None, pauses: Any, problem: str | None) -> None:
    assert d.score({**recording, "send": send}, _result("", *pauses))["send_problem"] == problem


def test_unfinished_words_match_the_page() -> None:
    page = (REPO / "web/src/composables/useChatVoice.ts").read_text(encoding="utf-8")
    found = re.search(r"/\^\(([^)]+)\)\$/\.test\(words", page)
    assert found and found.group(1) == d.UNFINISHED
    assert d.unfinished("latte, uova e") and d.unfinished("wait,") and d.unfinished("")
    assert not d.unfinished("Call Ada.")


def test_reports_name_each_problem_and_compare_only_shared_takes(recording: dict[str, Any]) -> None:
    good, bad = d.score(recording, _result("Call Ada at four.", *DONE)), d.score(recording, _result("Call Adam at four."))
    text = d.report([bad])
    assert "| Apple | en | 1/4 (25%) | 0/1 (0%) | 1/2 (50%) | 0/1 (0%) | - |" in text
    assert "missed Ada; did not send" in text
    assert "WORSE a (Apple): 0 to 1 wrong words" in d.compare([good], [bad])
    assert "better a (Apple): 1 to 0 wrong words" in d.compare([bad], [good])
    assert "| 1.5 s |" in d.report([good])
    broken = {**bad, "error": "no model"}
    assert "| Apple | en | 0/4 (0%) | 1/1 (100%) |" in d.report([good, broken])
    assert "could not transcribe 1 en recording(s), left out above: no model" in d.report([good, broken])
    assert d.compare([good], [broken]).startswith("0 results")
    other = {**good, "take": "later"}
    assert d.compare([good], [other]).startswith("0 results on the same recordings. Left out: 2.")


def test_command_scores_a_replay_and_saves_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _take(tmp_path, "a", "20270101-100000-000")
    (tmp_path / "models/smart_turn.mlmodelc").mkdir(parents=True)
    monkeypatch.setattr(d, "replay", lambda recordings, models: [_result("Call Ada at four.", *DONE)])
    run = ["dictation", "run", "--label", "now", "--recordings", str(tmp_path), "--endpoint-models"]
    assert evals_main.main([*run, str(tmp_path / "models")]) == 0
    [saved] = (tmp_path / "results").glob("*-now.jsonl")
    assert json.loads(saved.read_text(encoding="utf-8"))["wrong"] == 0
    assert evals_main.main(["dictation", "report", str(saved)]) == 0
    assert evals_main.main(["dictation", "compare", "--baseline", str(saved), "--candidate", str(saved)]) == 0
    assert "1 results on the same recordings" in capsys.readouterr().out
    assert evals_main.main([*run, str(tmp_path / "none")]) == 2
    other = tmp_path / "other.jsonl"
    other.write_text('{"id": "a", "text": "Call Ada at four."}\n{"id": "gone", "text": "x"}\n', encoding="utf-8")
    assert evals_main.main(["dictation", "score", str(other), "--label", "Whisper", "--recordings", str(tmp_path)]) == 0
    assert "| Whisper | en | 0/4 (0%) | 1/1 (100%) | 2/2 (100%) | - | - |" in capsys.readouterr().out
