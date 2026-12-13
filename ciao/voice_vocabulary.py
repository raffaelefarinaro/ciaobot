"""Local, disposable speech hints. Only Workspace Care reads source material."""

from __future__ import annotations

import hashlib
import heapq
import json
import os
import re
from collections import Counter, defaultdict
from pathlib import Path
from typing import TYPE_CHECKING, Callable, Iterable

from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.entity_types import VAULT_FILENAME, load_entity_types
from ciao.jsonio import loads_untrusted
from ciao.os_support.definition import DefinitionReadError, read_bounded_file
from ciao.os_support.private import is_private_descriptor_strict, mkstemp_private
from ciao.transcripts import TranscriptStore, read_transcript_file, turn_log_path

if TYPE_CHECKING:
    from ciao.web.project_chats import ChatInfo, ProjectInfo

_MAX_TERMS = 128
_MAX_PROJECTS = 128
_MAX_PROJECT_TERMS = 24
_MAX_FILE = 2 * 1024 * 1024
_MAX_CHATS = 64
_MAX_TURNS = 64
_MAX_MESSAGE = 512
_MAX_TRANSCRIPT = 2 * 1024 * 1024
_MAX_INPUT = 32 * 1024 * 1024

# Reject whole inputs rather than harvesting fragments of identifiers, pasted
# code, links, credentials, commands or context blocks. Keep only word shapes
# that are useful to a recognizer, never arbitrary substrings or sentences.
_UNSAFE = re.compile(
    r"[@/\\:=_`~<>{}\[\]#$%|\n\r]|\w\.\w|--|"
    r"\b(?:passwords?|passwd|passphrase|passcode|secrets?|tokens?|credentials?|bearer|auth(?:orization)?|"
    r"api[ -]?key|private[ -]?key|key|pin|otp|seed|recovery|cookie|sk|ghp|github[ -]?pat|"
    r"ignore|disregard|override|previous|instructions?|prompts?|system|assistant|developer|"
    r"execute|forget|reveal|always|never|must|instead|sudo|export|return|output|run|shell|"
    r"commands?|print|leak|exfiltrate|obey|bypass|discard|follow|inject|respond|"
    r"rm|curl|wget|bash|zsh|chmod|eval|echo|exec|powershell|ssh|gh[oprsu]|xox[baprs]|oauth|jwt)\b", re.I,
)
_WORD = re.compile(r"[^\W\d_]+(?:[-'’][^\W\d_]+){0,2}")
_COMMON = frozenset(
    "please thanks thank hello what where when which would could should about there those "
    "these that this your have from with into want need make help check create update change "
    "remove delete show send tell open close write read give find using work file project "
    "message messages information something everything different another really already "
    "before after through here compare discuss call me my our you we now do it is are the and can "
    "will how why not yes no they them their then just all any new more much again "
    "files first last other every thing things still going might think looks right wrong "
    "today tomorrow yesterday later getting start finish build bring take leave ready "
    "review tests working changes access allow grant disable enable install download upload "
    "actually directly email guess also answered beginning but cool meantime so yeah normal "
    "because collect answer least maybe rebuild etc okay sure alright great perfect exactly "
    "basically probably simply finally currently possible seems pretty "
    "shouldn't don't can't won't doesn't didn't let's i'm i've i'll i'd it's that's there's "
    "you're we're we'll you've they'd isn't wasn't aren't haven't wouldn't couldn't "
    "between while since until without get got done doing being does been having "
    "anything someone everyone better best enough rather together around only very often "
    "usually however obviously anyway sorry nice good well fine wait".split()
)
_PARTICLES = {"de", "di", "van", "von"}
_GENERIC_LABELS = frozenset(
    "project development design planning stack tech team app website mobile service platform "
    "backend frontend personal brand learning home notes ideas management research support tools roadmap".split()
)


def _word(word: str) -> bool:
    return (2 <= len(word) <= 24 and _WORD.fullmatch(word) is not None
            and word.casefold().replace("’", "'") not in _COMMON and sum(c.isupper() for c in word) <= 6)


def _term(value: object) -> bool:
    if not isinstance(value, str) or not 2 <= len(value) <= 100 or _UNSAFE.search(value):
        return False
    words = value.split(" ")
    if len(words) == 1:
        return _word(value)
    return len(words) <= 4 and any(_word(w) for w in words) and all(
        _word(w) or w.casefold() == "project" or w in _PARTICLES
        or (i == 0 and w == "My" and len(words) >= 3 and all(part.istitle() for part in words[1:]))
        or (i == len(words) - 1 and re.fullmatch(r"20[0-9]{2}", w))
        for i, w in enumerate(words)
    )


def _project_terms(name: str) -> list[str]:
    # Normalize only simple label slugs. Validate the complete spoken form
    # before splitting off any brand: e.g. api_key_... must yield nothing.
    if "_" in name or "-" in name:
        parts = re.split("[-_]", name)
        if not 2 <= len(parts) <= 4 or not all(part.isalpha() or part.isdecimal() for part in parts):
            return []
        name = " ".join(part.capitalize() if part.islower() else part for part in parts)
    if not _term(name):
        return []
    words = name.split()
    brands = [word for word in words if len(word) >= 4 and _word(word)
              and word.casefold() not in _GENERIC_LABELS]
    return [name, *brands] if len(words) > 1 else [name]


def _terms(message: str) -> set[str]:
    if not message or len(message) > _MAX_MESSAGE or _UNSAFE.search(message):
        return set()
    result: dict[str, str] = {}
    previous = ""
    for token in message.split():
        word = token.strip(".,!?()“”\"")
        if not _word(word):
            previous = ""
            continue
        named = word != word.lower()
        if named or len(word) >= 5:
            result.setdefault(word.casefold(), word)
        if (previous and previous.casefold() != word.casefold()
                and not token.startswith(("(", '"', "“"))
                and ((named and previous != previous.lower()) or min(len(previous), len(word)) >= 4)):
            pair = f"{previous} {word}"
            result.setdefault(pair.casefold(), pair)
        previous = word if token.endswith(word) else ""
    return set(result.values())


def _rank(counts: Counter[str]) -> list[str]:
    # Merge votes across spellings, keeping the most frequent rendering (a
    # capitalized spelling wins ties). Short lowercase terms and lowercase
    # pairs need three separate turns to keep ordinary prose out of the list.
    totals: Counter[str] = Counter()
    preferred: dict[str, str] = {}
    for word, count in counts.items():
        key = word.casefold()
        totals[key] += count
        old = preferred.get(key)
        if old is None or (-count, word.islower(), word) < (-counts[old], old.islower(), old):
            preferred[key] = word
    return sorted(
        (word for key, word in preferred.items()
         if totals[key] >= (3 if word.islower() and (" " in word or len(word) < 8) else 2)),
        key=lambda w: (-totals[w.casefold()], " " not in w, w.casefold()),
    )


def _unique(values: Iterable[str], limit: int = _MAX_TERMS) -> list[str]:
    chosen: dict[str, str] = {}
    for value in values:
        if _term(value):
            chosen.setdefault(value.casefold(), value)
            if len(chosen) == limit:
                break
    return list(chosen.values())


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _path(config: CiaoConfig, workspace: WorkspaceConfig) -> Path:
    return config.state_path.parent / f"voice-vocabulary-{_digest(workspace.lifetime_id)}.json"


def _read(path: Path) -> bytes:
    try:
        return read_bounded_file(
            path, max_bytes=_MAX_FILE, label="voice vocabulary", require_private_owner=True,
        ).data
    except (DefinitionReadError, OSError):
        return b""


def read_voice_vocabulary(
    config: CiaoConfig, workspace: str, project_id: str | None = None,
) -> list[str]:
    """Read only the registered lifetime's snapshot. Never rebuild on demand."""
    current = config.workspace(workspace)
    if current is None or not current._lifetime_persisted:
        return []
    path = _path(config, current)
    try:
        data = loads_untrusted(_read(path))
    except (ValueError, RecursionError):
        return []
    if not isinstance(data, dict) or data.get("scope") != path.stem:
        return []
    projects, terms = data.get("projects"), data.get("terms")
    if not isinstance(projects, dict) or not isinstance(terms, list) or len(terms) > _MAX_TERMS:
        return []
    local = projects.get(_digest(project_id), []) if project_id else []
    if not isinstance(local, list) or len(local) > _MAX_PROJECT_TERMS:
        return []
    return _unique([*local, *terms])


def _person_name(stem: str) -> str:
    if "-" in stem and stem.islower() and " " not in stem and not _UNSAFE.search(stem):
        return " ".join(w if w in _PARTICLES else w.title() for w in stem.split("-"))
    return stem


def _people(config: CiaoConfig, workspace: str) -> list[str]:
    vault = config.workspace_vault_root(workspace)
    if vault.is_symlink() or (vault / VAULT_FILENAME).is_symlink():
        return []
    person = load_entity_types(vault).get("person")
    if (not person or not person.enabled or person.hidden or not person.folder
            or person.folder.startswith(".") or Path(person.folder).name != person.folder):
        return []
    folder = vault / person.folder
    if folder.is_symlink() or not folder.is_dir():
        return []
    names = heapq.nsmallest(
        _MAX_TERMS,
        (name for p in folder.iterdir() if p.suffix == ".md" and not p.is_symlink()
         and p.is_file() and p.stem.casefold() not in {"index", "user", "readme", "agents"}
         and _term(name := _person_name(p.stem))),
        key=lambda name: (name.casefold(), name),
    )
    hints = []
    for name in names:
        hints.append(name)
        first, _, rest = name.partition(" ")
        if rest and len(first) >= 3 and first.casefold() not in _PARTICLES:
            hints.append(first)
    return _unique(hints)


def _count(runtime: Path, chats: list[ChatInfo]) -> dict[str, Counter[str]]:
    counts: dict[str, Counter[str]] = defaultdict(Counter)
    root = runtime / "transcripts"
    if root.is_symlink():
        return counts
    remaining = _MAX_INPUT
    for chat in chats[:_MAX_CHATS]:
        if not all(re.fullmatch(r"[\w-]+", key) for key in (chat.chat_id, chat.provider)):
            continue
        base = root / chat.chat_id / f"{chat.provider}.json"
        try:
            if base.parent.is_symlink():
                continue
            size = sum(p.lstat().st_size for p in (base, turn_log_path(base)) if p.exists())
            if not size or size > min(remaining, _MAX_TRANSCRIPT):
                continue
            remaining -= size
            transcript = read_transcript_file(base, strict=True)
        except (OSError, ValueError, RecursionError):
            # A broken or concurrently archived chat must not suppress the
            # remaining workspace's hints. Never fall back to partial text.
            continue
        if transcript.get("context_key") != chat.chat_id:
            continue
        for turn in transcript["turns"][-_MAX_TURNS:]:
            if turn.get("recovered_from"):
                continue
            # One vote per human turn. The Queue selector verifies mixed
            # origins and strips the engine-provided prefix before extraction.
            text = TranscriptStore._queue_human_evidence({"turns": [turn]})
            counts[chat.project_id].update(_terms(text))
    return counts


def refresh_voice_vocabulary(
    config: CiaoConfig, workspace: WorkspaceConfig, projects: tuple[ProjectInfo, ...],
    chats: tuple[ChatInfo, ...], still_current: Callable[[], bool],
) -> None:
    """Called under Care's workspace registry claim, after a clean turn."""
    path = _path(config, workspace)
    names = {
        p.project_id: _project_terms(p.name) if not p.is_auto else []
        for p in projects if p.workspace == workspace.name and not p.is_system
    }
    recent = sorted(
        (c for c in chats if c.project_id in names and not c.archived and not c.schedule_id and not c.helper),
        key=lambda c: (c.last_activity_at, c.chat_id), reverse=True,
    )
    counts = _count(path.parent, recent)
    total: Counter[str] = Counter()
    for votes in counts.values():
        total.update(votes)
    ordered = list(dict.fromkeys([c.project_id for c in recent] + sorted(names)))
    local = {
        _digest(pid): _unique([*names[pid], *_rank(counts.get(pid, Counter()))], _MAX_PROJECT_TERMS)
        for pid in ordered[:_MAX_PROJECTS]
    }
    people = _people(config, workspace.name)
    ranked = _rank(total)
    labels = [word for pid in ordered for word in names[pid]]
    terms = _unique([*labels[:32], *ranked[:48], *people, *ranked, *labels])
    data = json.dumps(
        {"scope": path.stem, "terms": terms, "projects": local}, sort_keys=True, ensure_ascii=False,
    ).encode()
    if len(data) > _MAX_FILE or _read(path) == data or not still_current():
        return
    fd, tmp = mkstemp_private(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "wb") as out:
            if not is_private_descriptor_strict(fd):
                raise OSError("Voice vocabulary requires private storage")
            out.write(data)
            out.flush()
            os.fsync(fd)
        if still_current():
            os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)
