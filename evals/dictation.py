"""How well dictation hears real recordings, and whether voice mode would send at the right moment.

The recordings are private and live outside the repository: ``<folder>/<id>/<take>.wav``
with a ``.json`` beside it holding what was said and what should happen. ``replay``
runs the newest take of each through the Mac app's own recognizers and pause detector
(``DictationRecordingsTests.swift``); everything below it is scoring. No model calls.

Docs: ``docs/TASK_EVAL.md`` (Dictation).
"""

from __future__ import annotations

import array
import json
import math
import os
import re
import subprocess
import tempfile
import unicodedata
import wave
from collections.abc import Iterable, Mapping, Sequence
from pathlib import Path
from statistics import median
from typing import Any

REPO = Path(__file__).resolve().parents[1]
RECORDINGS = Path.home() / "Library/Application Support/Ciaobot Voice Eval"
ENGINES = {"apple": "Apple", "fluid": "Fluid Speech Pro", "nano": "Cohere Nano"}
LANGUAGES = {"en": "en-US", "it": "it-IT"}

# The page's own rule for a sentence that is not finished: `incomplete` in
# web/src/composables/useChatVoice.ts. A test compares the word lists.
UNFINISHED = ("and|or|but|because|if|so|then|to|the|a|uh|um|e|ed|o|ma|perché|perche|se|quindi|che|per|und|oder|aber|"
              "weil|wenn|dass|denn|ve|veya|ama|fakat|çünkü|eğer|yani|ki|ya|ancak")
# Recognizers choose freely between "six" and "6", or "first" and "1st".
_NUMBERS = {word: str(value) for names, values in (
    ("one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen "
     "eighteen nineteen twenty", range(1, 21)),
    ("first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth "
     "sixteenth seventeenth eighteenth nineteenth twentieth", range(1, 21)),
    ("uno due tre quattro cinque sei sette otto nove dieci undici dodici tredici quattordici quindici sedici diciassette "
     "diciotto diciannove venti", range(1, 21)),
    ("thirty forty fifty sixty seventy eighty ninety", range(30, 100, 10)),
    ("trenta quaranta cinquanta sessanta settanta ottanta novanta", range(30, 100, 10)),
) for word, value in zip(names.split(), values, strict=True)}
_SIGNS = {"en": {"€": "euros", "%": "percent", "+": "plus"}, "it": {"€": "euro", "%": "per cento", "+": "più"}}
_HESITATION = frozenset("uh uhh um umm uhm hmm mm mmm ehm eh ah mh".split())


# --- recordings -------------------------------------------------------------------


def load_recordings(folder: Path) -> list[dict[str, Any]]:
    """The newest take of every sentence, with ``wav`` and ``last_voice`` (seconds) added."""
    newest: dict[str, Path] = {}
    for path in sorted(folder.glob("*/*.json")):
        if path.parent.name != "discarded" and path.with_suffix(".wav").exists():
            newest[path.parent.name] = path
    rows = []
    for path in newest.values():
        row = json.loads(path.read_text(encoding="utf-8"))
        rows.append({**row, "wav": str(path.with_suffix(".wav")), "last_voice": last_voice(path.with_suffix(".wav"))})
    return rows


def last_voice(path: Path) -> float:
    """When the last sound of at least 60 ms ends: a send before this cut the speaker off.

    Shorter sounds are clicks, such as the tap that stops the recording.
    """
    with wave.open(str(path)) as file:
        rate, samples = file.getframerate(), array.array("h", file.readframes(file.getnframes()))
    size = rate // 50
    last = run = 0
    for start in range(0, len(samples) - size + 1, size):
        level = math.sqrt(sum(v * v for v in samples[start : start + size]) / size) / 32768
        run = run + 1 if level > 0.001 else 0  # The app's own threshold for audible, in FluidSpeech.prepare.
        if run >= 3:
            last = start + size
    return float(last / rate)


def replay(recordings: Sequence[Mapping[str, Any]], endpoint_models: Path) -> list[dict[str, Any]]:
    """Run the recordings through the Mac app's code. Builds the Mac tests first, which takes minutes once."""
    with tempfile.TemporaryDirectory(prefix="ciao-dictation-") as scratch:
        job, out = Path(scratch, "job.json"), Path(scratch, "out.jsonl")
        job.write_text(json.dumps({
            "clips": [{"id": r["id"], "wav": r["wav"], "language": LANGUAGES[r["lang"]]} for r in recordings],
            "endpointModels": str(endpoint_models), "out": str(out),
        }), encoding="utf-8")
        env = {"DEVELOPER_DIR": "/Applications/Xcode.app/Contents/Developer", **os.environ, "VOICE_EVAL_JOB": str(job)}
        done = subprocess.run(["swift", "test", "--filter", "DictationRecordingsTests"], cwd=REPO / "mac", env=env,
                              capture_output=True, text=True, check=False)
        if done.returncode or not out.exists():
            raise RuntimeError(f"the Mac replay failed:\n{(done.stdout + done.stderr)[-3000:]}")
        return [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()]


# --- scoring ----------------------------------------------------------------------


def words(text: str, lang: str) -> list[str]:
    """Spoken words only: no case, punctuation or hesitation, and one way to write each number."""
    text = unicodedata.normalize("NFC", text).casefold().replace("’", "'")
    text = re.sub(r"(?<=\d)[.,](?=\d{3}\b)", "", text)
    text = re.sub(r"€\s?(\d+)", r"\1 €", text)
    for sign, spoken in _SIGNS[lang].items():
        text = text.replace(sign, f" {spoken} ")
    text = re.sub(r"\b(\d+)(?:st|nd|rd|th|º|°)", r"\1", text)
    return [_NUMBERS.get(w, w) for w in re.findall(r"[^\W_]+", text) if w not in _HESITATION]


def _same(heard: list[str], must: Iterable[str], lang: str) -> list[str]:
    """Rewrite every accepted spelling ("a|b") to its first one, so 3:15 and "quarter past three" are not an error."""
    for entry in must:
        first, *others = [words(option, lang) for option in entry.split("|")]
        for other in sorted(others, key=len, reverse=True):
            at = 0
            while other and at + len(other) <= len(heard):
                if heard[at : at + len(other)] == other:
                    heard = heard[:at] + first + heard[at + len(other) :]
                    at += len(first)
                else:
                    at += 1
    return heard


def edits(said: Sequence[str], heard: Sequence[str]) -> int:
    """The fewest words to add, drop or change to turn one into the other."""
    row = list(range(len(heard) + 1))
    for i, want in enumerate(said, 1):
        previous, row[0] = row[0], i
        for j, got in enumerate(heard, 1):
            previous, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, previous + (want != got))
    return row[-1]


def _holds(heard: Sequence[str], phrase: Sequence[str]) -> bool:
    return any(list(heard[i : i + len(phrase)]) == list(phrase) for i in range(len(heard) - len(phrase) + 1))


def unfinished(text: str) -> bool:
    found = re.findall(r"[^\W_]+", unicodedata.normalize("NFC", text).lower())
    return not found or bool(re.search(r"(?:[,;:…–—-]|\.{2,})\s*$", text)) or found[-1] in UNFINISHED.split("|")


def sent_at(pauses: Iterable[Mapping[str, Any]]) -> float | None:
    """When voice mode would have sent: a pause that looked finished, confirmed by more quiet."""
    pending = False
    for pause in pauses:
        if pause["event"] == "endpoint":
            # The downloaded models have no words yet, so only Apple's can show an unfinished sentence.
            pending = pause.get("heard") is None or not unfinished(pause["heard"])
        elif pause["event"] == "continued":
            pending = False
        elif pause["event"] == "endpointConfirmed" and pending:
            return float(pause["t"])
    return None


def send_problem(recording: Mapping[str, Any], at: float | None) -> str | None:
    want = recording["send"]
    if want == "never" and at is not None:
        return "sent an unfinished message"
    if want == "end" and at is None:
        return "did not send"
    if want == "end" and at is not None and at < recording["last_voice"]:
        return "sent before the last word"
    return None


def score(recording: Mapping[str, Any], result: Mapping[str, Any]) -> dict[str, Any]:
    must, lang = recording["must"], recording["lang"]
    said, heard = (_same(words(text, lang), must, lang) for text in (recording["said"], result["text"]))
    at = sent_at(result["pauses"])
    return {
        "id": recording["id"], "take": recording["take"], "lang": lang, "group": recording["group"],
        "mic": recording["mic"], "engine": result["engine"], "said": recording["said"], "heard": result["text"],
        "error": result.get("error"), "seconds": round(float(result["seconds"]), 2),
        "words": len(said), "wrong": edits(said, heard),
        "must": len(must), "missed": [m.split("|")[0] for m in must if not _holds(heard, words(m.split("|")[0], lang))],
        "send": recording["send"], "sent_at": at, "last_voice": recording["last_voice"],
        "send_problem": send_problem(recording, at),
    }


# --- report -----------------------------------------------------------------------


def _name(engine: str) -> str:
    return ENGINES.get(engine, engine)


def _groups(rows: Iterable[Mapping[str, Any]]) -> dict[tuple[str, str], list[Mapping[str, Any]]]:
    out: dict[tuple[str, str], list[Mapping[str, Any]]] = {}
    for row in rows:
        out.setdefault((row["engine"], row["lang"]), []).append(row)
    return dict(sorted(out.items()))


def _totals(rows: Sequence[Mapping[str, Any]]) -> dict[str, tuple[int, int]]:
    """Counts out of totals. A recognizer that could not run is left out, never counted as misheard."""
    rows = [r for r in rows if not r["error"]]
    judged = [r for r in rows if r["send"] in ("end", "never")]
    return {
        "wrong": (sum(r["wrong"] for r in rows), sum(r["words"] for r in rows)),
        "perfect": (sum(r["wrong"] == 0 for r in rows), len(rows)),
        "key": (sum(r["must"] - len(r["missed"]) for r in rows), sum(r["must"] for r in rows)),
        "send": (sum(r["send_problem"] is None for r in judged), len(judged)),
    }


def _delay(rows: Iterable[Mapping[str, Any]]) -> str:
    waits = [r["sent_at"] - r["last_voice"] for r in rows if r["sent_at"] is not None and not r["send_problem"]]
    return f"{median(waits):.1f} s" if waits else "-"


def _share(pair: tuple[int, int]) -> str:
    return f"{pair[0]}/{pair[1]} ({100 * pair[0] / pair[1]:.0f}%)" if pair[1] else "-"


def report(rows: Sequence[Mapping[str, Any]]) -> str:
    lines = ["| Recognizer | Language | Wrong words | Perfect sentences | Key words right | Sent correctly | Wait before sending |",
             "|---|---|---|---|---|---|---|"]
    for (engine, lang), group in _groups(rows).items():
        lines.append(f"| {_name(engine)} | {lang} | " + " | ".join(_share(v) for v in _totals(group).values()) + f" | {_delay(group)} |")
    failed = [r for r in rows if r["error"]]
    for engine, lang in _groups(failed):
        group = _groups(failed)[engine, lang]
        lines.append(f"\n{_name(engine)} could not transcribe {len(group)} {lang} recording(s), left out above: {group[0]['error']}")
    for row in rows:
        if row["error"]:
            continue
        problems = [f"missed {', '.join(row['missed'])}"] if row["missed"] else []
        problems += [row["send_problem"]] if row["send_problem"] else []
        if row["wrong"] or problems:
            lines.append(f"\n{row['id']} ({_name(row['engine'])}): {row['wrong']} wrong of {row['words']}"
                         + "".join(f"; {p}" for p in problems) + f"\n  said:  {row['said']}\n  heard: {row['heard']}")
    return "\n".join(lines)


def compare(before: Sequence[Mapping[str, Any]], after: Sequence[Mapping[str, Any]]) -> str:
    """Only recordings scored in both, and every sentence that changed."""
    old = {(r["engine"], r["id"], r["take"]): r for r in before}
    pairs = [(old[key], r) for r in after if (key := (r["engine"], r["id"], r["take"])) in old
             and not r["error"] and not old[key]["error"]]
    lines = [f"{len(pairs)} results on the same recordings. Left out: {len(before) + len(after) - 2 * len(pairs)}.", "",
             "| Recognizer | Language | | Before | After |", "|---|---|---|---|---|"]
    names = {"wrong": "Wrong words", "perfect": "Perfect sentences", "key": "Key words right", "send": "Sent correctly"}
    for (engine, lang), group in _groups([b for _, b in pairs]).items():
        was, now = _totals([a for a, b in pairs if (b["engine"], b["lang"]) == (engine, lang)]), _totals(group)
        lines += [f"| {_name(engine)} | {lang} | {name} | {_share(was[part])} | {_share(now[part])} |"
                  for part, name in names.items()]
    for a, b in pairs:
        worse = (b["wrong"], len(b["missed"]), b["send_problem"] is not None)
        better = (a["wrong"], len(a["missed"]), a["send_problem"] is not None)
        if worse != better:
            label = "WORSE" if any(w > v for w, v in zip(worse, better, strict=True)) else "better"
            lines.append(f"\n{label} {b['id']} ({_name(b['engine'])}): {a['wrong']} to {b['wrong']} wrong words; "
                         f"send: {a['send_problem'] or 'fine'} to {b['send_problem'] or 'fine'}\n"
                         f"  said:   {b['said']}\n  before: {a['heard']}\n  after:  {b['heard']}")
    return "\n".join(lines)
