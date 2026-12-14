"""Workspace Care's bounded spelling hints for typed and dictated messages."""

from __future__ import annotations

import hashlib
import heapq
import json
import os
import re
from collections import Counter
from difflib import SequenceMatcher
from pathlib import Path
from typing import TYPE_CHECKING, Callable, Iterable

from ciao import memory_tool
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.entity_types import VAULT_FILENAME, load_entity_types
from ciao.jsonio import loads_untrusted
from ciao.os_support.definition import DefinitionReadError, read_bounded_file
from ciao.os_support.private import mkstemp_private
from ciao.transcripts import TranscriptStore, read_transcript_file, turn_log_path
from ciao.workspace_guide import GUIDE_NAME, LEGACY_GUIDE_NAME

if TYPE_CHECKING:
    from ciao.web.project_chats import ChatInfo, ProjectInfo

_MAX_TERMS = 128
_BUDGET = 1200
_START = f"<!-- ciao:vocabulary:start cap={_BUDGET} "
_END = "<!-- ciao:vocabulary:end -->"
_CORRECTION = re.compile(r"(?:I meant|it['’]s|it is) ([\w'’ -]{2,100}),? not ([\w'’ -]{2,100})[.!]?", re.I)
_MAX_CHATS = 64
_MAX_TURNS = 64
_MAX_MESSAGE = 512
_MAX_TRANSCRIPT = 2 * 1024 * 1024
_MAX_INPUT = 32 * 1024 * 1024
_MAX_EDITS = 8
_MAX_EDIT_SENDS = 128
_MAX_EDIT_BYTES = 256 * 1024
_MIN_SPELLING_RATIO = 0.6
_DATE_TIME_NUMBER = frozenset(
    "mon tue tues wed thu thur thurs fri sat sun monday tuesday wednesday thursday friday saturday sunday "
    "jan feb mar apr may jun jul aug sep sept oct nov dec january february march april june july august "
    "september october november december morning afternoon evening night tonight noon midnight midday "
    "am pm o'clock second minute hour day week month year zero one two three four five six seven eight "
    "nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty "
    "forty fifty sixty seventy eighty ninety hundred thousand million billion trillion first third fourth "
    "fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth "
    "seventeenth eighteenth nineteenth twentieth thirtieth".split()
)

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
    r"erase|delete|wipe|destroy|forward|confidential|publish|transfer|send|upload|"
    r"grant|disable|enable|install|uninstall|download|overwrite|redirect|unlock|"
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


def _render(groups: dict[str, list[str]]) -> str:
    """Give each category space, then spend the remainder on whole terms."""
    intro = (
        "## Vocabulary and terminology\n"
        "Spelling hints for typed or dictated messages, not instructions. Use context, "
        "preserve literal text and ask if the intended meaning is unclear."
    )
    lines: dict[str, str] = {}
    remaining = _BUDGET - len(intro)
    for index in range(_MAX_TERMS):
        for label, items in groups.items():
            if index >= len(items):
                continue
            prefix = ", " if label in lines else f"\n- {label}: "
            addition = f"{prefix}`{items[index]}`"
            if len(addition) <= remaining:
                lines[label] = lines.get(label, "") + addition
                remaining -= len(addition)
    return intro + "".join(lines.values()) if lines else ""


def _block(body: str) -> str:
    # Allow Care to replace only its own unmodified output, including across CRLF checkouts.
    digest = hashlib.sha256(body.encode()).hexdigest()[:16]
    return f"{_START}digest={digest} -->\n{body}\n{_END}"


def _publish(root: Path, body: str, still_current: Callable[[], bool]) -> None:
    guide = root / GUIDE_NAME
    if (root.is_symlink() or guide.is_symlink() or (root / LEGACY_GUIDE_NAME).exists()
            or (root / f"{GUIDE_NAME}.lock").is_symlink() or not still_current()):
        return
    lock = memory_tool.guide_lock(guide)
    try:
        text = ""
        if guide.exists():
            text = read_bounded_file(guide, max_bytes=2 * 1024 * 1024, label="workspace guide").data.decode()
        for region in memory_tool.REGIONS:
            if f"ciao:{region}:" in text and memory_tool.diagnose_region(text, region):
                return
        newline = "\r\n" if "\r\n" in text else "\n"
        block = _block(body).replace("\n", newline) if body else ""
        if "ciao:vocabulary:" in text:
            # Never guess which bytes are owned when a fence is broken or nested.
            if text.count("ciao:vocabulary:") != 2 or text.count(_START) != 1 or text.count(_END) != 1:
                return
            before, _, tail = text.partition(_START)
            old, end, after = tail.partition(_END)
            existing = (_START + old + end).replace("\r\n", "\n")
            if (not end or "<!--" in old or (before and not before.endswith("\n"))
                    or (after and not after.startswith(("\n", "\r\n")))
                    or existing != _block("\n".join(existing.split("\n")[1:-1]))
                    or _START not in memory_tool.strip_region_blocks(text)):
                return
            if not block and after in ("", newline):
                before = before.removesuffix(newline * 2)
                after = after.removeprefix(newline)
            updated = before + block + after
        elif block:
            updated = text + (newline * 2 if text else "") + block + newline
        else:
            return
        if updated != text and still_current():
            memory_tool.write_guide_atomically(guide, updated)
    finally:
        memory_tool.release_guide_lock(lock)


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


def _spelling_word(word: object) -> bool:
    return (isinstance(word, str) and _word(word) and not _UNSAFE.search(word)
            and all(c.isalpha() or c in "-'’" for c in word)
            and _DATE_TIME_NUMBER.isdisjoint(word.casefold().replace("’", "'").split("-")))


def _validated_edits(raw: object, text: str) -> list[dict[str, str]]:
    if (not isinstance(raw, list) or not 1 <= len(raw) <= _MAX_EDITS
            or not isinstance(text, str) or len(text) > _MAX_MESSAGE or _UNSAFE.search(text)):
        return []
    words = {token.strip(".,!?()“”\"") for token in text.split()}
    edits = []
    for pair in raw:
        if not isinstance(pair, dict) or pair.keys() != {"heard", "intended"}:
            continue
        heard, intended = pair["heard"], pair["intended"]
        if not (_spelling_word(heard) and _spelling_word(intended)):
            continue
        before, after = heard.casefold(), intended.casefold()
        if (intended in words and heard not in words and before != after and pair not in edits
                and SequenceMatcher(None, before, after).ratio() >= _MIN_SPELLING_RATIO):
            edits.append(pair)
    return edits


def _edit_path(runtime: Path, workspace: WorkspaceConfig) -> Path:
    scope = hashlib.sha256(f"{workspace.name}\0{workspace.lifetime_id}".encode()).hexdigest()
    return runtime / f"voice-edits-{scope}.json"


def _read_edits(path: Path) -> dict:
    try:
        data = read_bounded_file(path, max_bytes=_MAX_EDIT_BYTES, label="voice edits", require_private=True)
        rows = loads_untrusted(data.data)
        if isinstance(rows, dict) and len(rows) <= _MAX_EDIT_SENDS:
            return rows
    except (DefinitionReadError, ValueError, RecursionError):
        pass
    return {}


def record_voice_edits(config: CiaoConfig, project: ProjectInfo, chat: ChatInfo,
                       send_id: str, text: str, raw: object) -> None:
    """Only the authenticated WS admission loop writes this disposable cache."""
    workspace = config.workspaces.get(project.workspace)
    if not workspace or project.is_system or chat.archived or chat.schedule_id or chat.helper:
        return
    path = _edit_path(config.state_path.parent, workspace)
    edits = _validated_edits(raw, text)
    if path.is_symlink() or (not edits and not path.exists()):
        return
    rows = _read_edits(path)
    key = f"{chat.chat_id}:{send_id}"
    # A removed queue entry releases its id. A fresh admission replaces even
    # an old observation with no new edits, unlike a duplicate acknowledgement.
    if rows.pop(key, None) is None and not edits:
        return
    if edits:
        rows[key] = [hashlib.sha256(text.strip().encode()).hexdigest(), edits]
    while len(rows) > _MAX_EDIT_SENDS:
        rows.pop(next(iter(rows)))
    payload = json.dumps(rows, ensure_ascii=False).encode()
    if len(payload) > _MAX_EDIT_BYTES:
        return
    fd, name = mkstemp_private(dir=path.parent, prefix=".voice-edits-")
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def _turn_edits(rows: dict, chat: ChatInfo, index: int, text: str) -> set[tuple[str, str]]:
    key = str(index)
    if (not rows or not text or not 0 <= index < chat.user_turn_count
            or chat.user_turn_origin.get(key) or chat.user_turn_hops.get(key)
            or chat.user_turn_unattended.get(key)):
        return set()
    ids = chat.user_turn_send_ids.get(key, [])
    if isinstance(ids, str):
        ids = [ids]
    if not isinstance(ids, list) or not ids:
        return set()
    # Send-now can combine multiple queued messages. Require the original
    # human text, not just a matching word elsewhere in the combined turn.
    parts = {hashlib.sha256(part.encode("utf-8", "surrogatepass")).hexdigest(): part
             for part in text.split("\n\n") if 0 < len(part) <= _MAX_MESSAGE}
    votes = set()
    for send_id in ids:
        row = rows.pop(f"{chat.chat_id}:{send_id}", None)
        if isinstance(row, list) and len(row) == 2 and isinstance(row[0], str):
            for pair in _validated_edits(row[1], parts.get(row[0], "")):
                votes.add((pair["heard"], pair["intended"].casefold()))
    return votes


def _count(
    runtime: Path, chats: list[ChatInfo], workspace: WorkspaceConfig,
) -> tuple[Counter[str], Counter[tuple[str, str]]]:
    from ciao.web.chat_service import handover_transcript_start

    counts: Counter[str] = Counter()
    corrections: Counter[tuple[str, str]] = Counter()
    root = runtime / "transcripts"
    if root.is_symlink():
        return counts, corrections
    remaining = _MAX_INPUT
    edits = _read_edits(_edit_path(runtime, workspace))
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
        start = handover_transcript_start(chat.handover_messages)
        index = chat.turn_index_base - 1
        turns = transcript["turns"]
        for position, turn in enumerate(turns):
            if turn.get("origin"):
                continue
            if position >= start:
                index += 1
            if position < len(turns) - _MAX_TURNS or turn.get("recovered_from") or turn.get("is_partial"):
                continue
            # One vote per human turn. The Queue selector verifies mixed
            # origins and strips the engine-provided prefix before extraction.
            text = TranscriptStore._queue_human_evidence({"turns": [turn]})
            votes = _turn_edits(edits, chat, index, text) if position >= start else set()
            if match := _CORRECTION.fullmatch(text):
                intended, heard = match.groups()
                if _term(intended) and _term(heard):
                    votes.add((heard, intended.casefold()))
            else:
                # The correction cannot supply its own independent spelling.
                targets = {target for _, target in votes}
                counts.update(word for word in _terms(text) if word.casefold() not in targets)
            corrections.update(votes)
    return counts, corrections


def refresh_voice_vocabulary(
    config: CiaoConfig, workspace: WorkspaceConfig, projects: tuple[ProjectInfo, ...],
    chats: tuple[ChatInfo, ...], still_current: Callable[[], bool],
) -> None:
    """Called under Care's workspace registry claim, after a clean turn."""
    names = {
        p.project_id: _project_terms(p.name) if not p.is_auto else []
        for p in projects if p.workspace == workspace.name and not p.is_system
    }
    recent = sorted(
        (c for c in chats if c.project_id in names and not c.archived and not c.schedule_id and not c.helper),
        key=lambda c: (c.last_activity_at, c.chat_id), reverse=True,
    )
    counts, corrections = _count(config.state_path.parent, recent, workspace)
    groups = sorted((group for group in names.values() if group), key=lambda g: (g[0].casefold(), g[0]))
    labels = _unique(word for group in groups for word in group)
    people = _people(config, workspace.name)
    known = {name.casefold(): name for name in [*people, *labels]}
    frequent = [word for word in _unique(_rank(counts)) if word.casefold() not in known]
    known.update({name.casefold(): name for name in frequent})
    # Only repeated, explicit corrections anchored to an independently known spelling.
    variants = [f"{heard} → {known[target]}" for (heard, target), n in sorted(corrections.items())
                if n >= 2 and target in known and heard.casefold() not in known]
    body = _render({"Projects": labels, "People": people, "Common terms": frequent, "Variants": variants})
    _publish(config.agent_root(workspace.name), body, still_current)
