"""Local interaction categories and walk-forward evaluation. Never run a reply."""
from __future__ import annotations

import json
import re
import time
from collections import Counter, defaultdict
from contextvars import ContextVar
from itertools import groupby
from typing import Any

from ciao.config import CiaoConfig

WINDOW = 30 * 86400
MAX_EVENTS = 48
MIN_CHATS = 5
MAX_PATTERNS = 12
MIN_PREDICTIONS = 20
# Only the signed-in browser route can attribute a manual archive. Never infer
# it from the final archived flag (commands and jobs can archive too).
archive_request: ContextVar[tuple[str, str] | None] = ContextVar("archive_request", default=None)
_COMMAND = re.compile(r"(?<!\S)/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?=\s|[.,!?]?$)")
_ACTIONS = {
    "review": "review inspect audit",
    "diagnose": "diagnose debug investigate troubleshoot",
    "fix": "fix repair resolve",
    "implement": "implement build create",
    "test": "verify test tests retest",
    "compare": "compare comparison",
    "summarize": "summarize summarise summary",
    "translate": "translate translation",
    "draft": "draft write rewrite",
    "check": "check validate",
    "update": "update revise",
    "preview": "preview prototype screenshot",
    "merge": "merge",
    "archive": "archive",
}
_VERBS = {word: verb for verb, words in _ACTIONS.items() for word in words.split()}
_OBJECTS = set("issue report changes branch pr code email notes files story data logs plan release".split())
_SOURCES = {"typed", "selected", "edited", "alternative", "published"}
_ARCHIVE = {"deferred", "dismissed", "accepted", "manual", "continued", "resumed", "age_review",
            "offered"}
_STAGES = ("initial", "blocked", "integrated", "proposal", "verified", "progress", "other")
_LABEL = re.compile(r"[a-z]{2,16}(?:-[a-z]{2,16}){1,4}")
# Model classification is multilingual; persisted words are a finite taxonomy.
# Don't rely on a model or a deny list to detect names in a generated label.
CATEGORIES = frozenset("""
analyze approve arrange assess audit automate benchmark book build calculate categorize change check choose
clean classify compare compile compose consolidate convert correct create debug decide deduplicate design
develop diagnose document draft edit evaluate explain export extract file filter find format generate group
identify implement import improve inspect integrate investigate list localize make match measure merge migrate
monitor organize parse plan prepare prioritize publish rank reconcile record refactor refine release remove
repair report reproduce research resolve review revise rewrite run schedule search select send share sort
summarize sync test track translate triage update validate verify visualize write
agreement alternatives analysis animation application appointment article assets automation backlog booking
budget calendar chart checklist checks code command commands comment comments comparison configuration
content copy costs dashboard data database decision dependencies deployment details discrepancies document
documents email errors events examples expenses feedback file files findings fix fixes forecast form guide
handoff ideas image images implementation input interface integration inventory invoices issue issues
itinerary language lesson list logs meeting messages metrics model notes options output page patch payments
performance plan post presentation preview pricing proposal prototype pull quality question records release
replies repository request requirements results routine scope settings skill skills slides sources spreadsheet
status stories story summary table task tasks template tests text timeline transcript translation travel
validation video website workflow workspace
accepted agreed analyzed approved available blocked built checked chosen complete completed confirmed
created decided delivered designed drafted done evaluated failed finished fixed generated identified integrated
merged needed open pending planned prepared presented proposed ready requested resolved reviewed selected
sent tested updated validated verified waiting written
android app apps artifact behavior browser bug bugs button chat chats component conflict conflicts
delivery desktop error feature features folder frontend layout menu navigation notification notifications
playback queue recommendation reporting routines schedule schedules screen screens search sidebar source
speech trigger voice widget widgets
add adjust enable disable move open pin refresh rename render replace restore simplify unify upgrade
automatic passed pinned queued refreshed revised updated
daily weekly monthly recurring new existing final first next local external mobile desktop team short long
before after with and from to for in on by into
""".split()) | frozenset(_ACTIONS) | frozenset(_OBJECTS)


def semantic_label(value: str) -> bool:
    """Only a small, generic action/object or decision category, never a sentence."""
    return bool(isinstance(value, str) and len(value) <= 56 and _LABEL.fullmatch(value)
                and set(value.split("-")) <= CATEGORIES)


def generic_label(value: str) -> str:
    """``value`` reduced to its taxonomy words, or ``""`` when too few remain.

    Models label with natural words ("fix-mobile-sidebar"). Dropping the unknown
    ones keeps the label generic and private without costing a second call.
    """
    if not isinstance(value, str) or len(value) > 120:
        return ""
    label = "-".join([word for word in value.split("-") if word in CATEGORIES][:5])
    return label if semantic_label(label) else ""


def _context(value: str) -> bool:
    return value in _STAGES or (value.startswith("at:") and semantic_label(value[3:]))


def annotate(history: dict[str, Any], workflow: str, situation: str) -> None:
    """Called on successful completion only, against the exact admitted observation."""
    event = history["events"][-1]
    if (semantic_label(workflow) and event[2] == "typed" and not event[3].startswith("/")
            and event[3] not in {"agree", "decline"}):
        event[3] = "intent:" + workflow
    if semantic_label(situation):
        history["next"] = "at:" + situation


def stage(text: str) -> str:
    """Features available *before* the observed response, never its eventual outcome."""
    if not text:
        return "initial"
    text = text[:4096].lower()
    for name, pattern in (
        ("blocked", r"\b(blocked|failed|failing|pending|waiting|unresolved)\b"),
        ("integrated", r"\b(merged|shipped|deployed)\b"),
        ("proposal", r"\b(i can|would you|should i|recommend|propose|shall i)\b"),
        ("verified", r"\b(passed|verified|green|tested)\b"),
        ("progress", r"\b(running|working|started|in progress)\b"),
    ):
        if re.search(pattern, text):
            return name
    return "other"


def intent(prompt: str) -> tuple[str, str]:
    """Collapse variable arguments; never save a prompt, quotation or argument."""
    text = prompt.strip()
    if (not text or len(text) > 1000 or text.startswith(("[", "<", ">", "```"))
            or "Diagnose the root cause from the error log below" in text):
        return "", ""
    commands = list(_COMMAND.finditer(text))
    if len(commands) > 1:
        return "", ""
    # Negation and metadiscussion can mention exactly the workflow to avoid.
    if re.search(r"\b(?:never|not|don['’]t|avoid|stop|instead|why|explain|cancel)\b", text, re.I):
        return "other", ""
    words = re.findall("[a-z]+", _COMMAND.sub("", text).lower())
    if commands:
        name = "/" + commands[0][1]
        if text == name:
            return name, ""
        modifiers = [w for w in words if w in {"both", "all", "only", "loop", "first", "except", "without"}]
        return name, " ".join(modifiers[:3]) or "arguments"
    if text.lower().rstrip(".,! ") in {"yes", "sure", "okay", "go", "go ahead", "ok", "do it"}:
        return "agree", ""
    if text.lower().rstrip(".,! ") in {"no", "nope", "leave it"}:
        return "decline", ""
    # Don't turn generic verbs like 'fix' into prospective commands.
    terms = list(dict.fromkeys(_VERBS.get(w, w) for w in words if w in _VERBS or w in _OBJECTS))
    if len(terms) >= 2 and any(t in _ACTIONS for t in terms):
        return " ".join(terms[:5]), ""
    return "other", ""


def record(config: CiaoConfig, project: Any, chat: Any, source: str, prompt: str = "",
           *, verified_command: str = "") -> None:
    """Stage in the owning chat transaction so rollback and deletion include evidence."""
    if (not project or getattr(project, "is_system", False) or chat.schedule_id or chat.helper or chat.forked_from_chat_id
            or getattr(chat, "unsure_discussion", False) or getattr(chat, "queue_care", False)
            or source not in _SOURCES | _ARCHIVE):
        return
    workspace = config.workspace(project.workspace)
    if not workspace or not workspace._lifetime_persisted:
        return
    action, modifier = intent(prompt) if source in _SOURCES else ("archive", "")
    if source == "published":
        action = verified_command or "other"
    if not action or (action.startswith("/") and action != verified_command):
        return
    now = int(time.time())
    context = stage(chat.last_response or chat.last_snippet)
    scope = [workspace.lifetime_id, chat.project_id]
    prior = chat.interactions
    events = prior.get("events", []) if prior.get("scope") == scope else []
    valid = [e for e in events if _valid(e, now)] if isinstance(events, list) else []
    decision = prior.get("next") if prior.get("scope") == scope else None
    if isinstance(decision, str) and _context(decision):
        context = decision
    chat.interactions = {"scope": scope, "events": [
        *valid[-(MAX_EVENTS - 1):], [now, context, source, action, modifier],
    ]}
    if context.startswith("at:") and (source in _ARCHIVE or source == "published"):
        chat.interactions["next"] = context


def _valid(e: Any, now: int) -> bool:
    if not (isinstance(e, list) and len(e) == 5 and type(e[0]) is int
            and now - WINDOW <= e[0] <= now and all(isinstance(s, str) for s in e[1:])):
        return False
    _, context, source, action, modifier = e
    return bool(_context(context) and source in _SOURCES | _ARCHIVE
                and (action in {"agree", "decline", "other", "archive"}
                     or _COMMAND.fullmatch(action)
                     or (action.startswith("intent:") and semantic_label(action[7:]))
                     or (1 < len(action.split()) <= 5
                         and all(w in _ACTIONS or w in _OBJECTS for w in action.split())))
                and len(modifier) <= 32
                and all(w in {"arguments", "both", "all", "only", "loop", "first", "except", "without"}
                        for w in modifier.split()))


def replay(rows: list[tuple[int, str, str, str, str]], *,
           evaluate: tuple[str, str] | None = None) -> dict[str, int]:
    """Walk forward, voting once per earlier independent chat. No feedback from clicks."""
    by_context: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    baseline: dict[str, Counter[str]] = defaultdict(Counter)
    own: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    seen: set[tuple[str, str, str]] = set()
    stats = dict(opportunities=0, predictions=0, correct=0, baseline_correct=0)
    for _, batch in groupby(sorted(rows, key=lambda r: r[0]), key=lambda r: r[0]):
        pending = []
        for _, chat, project, context, actual in batch:
            key = project, chat, context
            if context == "initial" or key in seen:
                continue
            seen.add(key)
            pending.append((chat, project, context, actual))
            prior = by_context[project, context]
            if evaluate and evaluate[0] != context:
                continue
            if prior.total() < MIN_CHATS:
                continue
            stats["opportunities"] += 1
            prediction, count = prior.most_common(1)[0]
            if (prediction == "other" or count < MIN_CHATS or count * 5 < prior.total() * 4
                    or (evaluate and prediction != evaluate[1])):
                continue
            stats["predictions"] += 1
            stats["correct"] += int(prediction == actual)
            common = baseline[project].copy()
            common.subtract(own[project, chat])
            stats["baseline_correct"] += int(common.most_common(1)[0][0] == actual)
        # No outcome can teach another observation from the same second.
        for chat, project, context, actual in pending:
            by_context[project, context][actual] += 1
            own[project, chat][actual] += 1
            baseline[project][actual] += 1
    return stats


def passes(metrics: dict[str, int]) -> bool:
    return (metrics["predictions"] >= MIN_PREDICTIONS
            and metrics["correct"] > metrics["baseline_correct"]
            and metrics["correct"] * 5 >= metrics["predictions"] * 4)


def recommend(histories: list[tuple[str, dict[str, Any]]], scope: list[str], situation: str,
              candidates: set[str]) -> str:
    """One scoped, currently appropriate command or abstain. Exclude prompted votes."""
    if not candidates or not semantic_label(situation):
        return ""
    now = int(time.time())
    context = "at:" + situation
    rows = []
    votes: dict[str, str] = {}
    feedback: dict[tuple[str, str], bool] = {}
    for cid, history in histories:
        if history.get("scope") != scope or not isinstance(history.get("events"), list):
            continue
        offered = ""
        for event in history["events"][-MAX_EVENTS:]:
            if not _valid(event, now):
                continue
            at, label, source, action, modifier = event
            if source == "published":
                offered = action if label == context and action.startswith("/") else ""
            elif source in _SOURCES:
                if offered and label == context and source in {"alternative", "edited", "selected"}:
                    feedback[cid, offered] = source == "selected" and action == offered
                offered = ""
            if source != "typed":
                continue
            # A constrained command cannot be replaced by its argument-free version.
            outcome = "other" if modifier else action
            rows.append((at, cid, scope[1], label, outcome))
            if label == context:
                votes.setdefault(cid, outcome)
    if len(votes) < MIN_CHATS + MIN_PREDICTIONS:
        return ""
    winner, count = Counter(votes.values()).most_common(1)[0]
    if winner not in candidates or count * 5 < len(votes) * 4:
        return ""
    responses = [accepted for (_, command), accepted in feedback.items() if command == winner]
    if len(responses) >= MIN_CHATS and sum(responses) * 2 <= len(responses):
        return ""
    return winner if passes(replay(rows, evaluate=(context, winner))) else ""


def interaction_digest(config: CiaoConfig, workspace: str) -> dict[str, Any]:
    """Read metadata only. A missing or malformed partition provides no instructions."""
    owner = config.workspace(workspace)
    empty: dict[str, Any] = {"patterns": [], "archive": {}, "evaluation": replay([])}
    if not owner or not owner._lifetime_persisted:
        return empty
    try:
        registry = json.loads((config.state_path.parent / "web_projects.json").read_bytes())
        projects, chats = registry["projects"], registry["chats"]
        if not isinstance(projects, dict) or not isinstance(chats, dict):
            return empty
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        return empty
    now = int(time.time())
    groups: dict[tuple[str, str, str], list[tuple[str, str]]] = defaultdict(list)
    opportunities: dict[tuple[str, str], set[str]] = defaultdict(set)
    timing: dict[tuple[str, str], dict[str, str]] = defaultdict(dict)
    archives: Counter[str] = Counter()
    sources: Counter[str] = Counter()
    rows = []
    for cid, chat in chats.items():
        if not isinstance(chat, dict) or chat.get("schedule_id") or chat.get("helper"):
            continue
        pid, history = chat.get("project_id"), chat.get("interactions")
        if not isinstance(pid, str) or not isinstance(history, dict):
            continue
        project = projects.get(pid)
        if (not isinstance(project, dict) or project.get("workspace") != workspace
                or history.get("scope") != [owner.lifetime_id, pid]
                or not isinstance(history.get("events"), list)):
            continue
        for event in history["events"][-MAX_EVENTS:]:
            if not _valid(event, now):
                continue
            at, context, source, action, modifier = event
            if source in _ARCHIVE:
                archives[source] += 1
                archives[f"{context}:{source}"] += 1
                if source in {"accepted", "continued", "dismissed", "deferred"}:
                    timing[pid, context].setdefault(cid, source)
                continue
            sources[source] += 1
            if (source in {"typed", "edited"} and action.startswith("/")
                    and modifier and modifier != "arguments"):
                # Learn about the added constraint only, never count an edited
                # suggestion as an independent vote to recommend that command.
                groups[pid, "command-improvement", action].append((cid, modifier))
            if source != "typed":
                continue
            opportunities[pid, context].add(cid)
            rows.append((at, cid, pid, context, "other" if modifier else action))
            if action == "other":
                continue
            if action.startswith("/"):
                kind = "command-use"
            elif action in {"agree", "decline"}:
                kind = "interaction-preference"
                action = f"{context}:{action}"
            else:
                kind = "recurring-prompt"
                action = action.removeprefix("intent:").replace("-", " ")
            groups[pid, kind, action].append((cid, context))
    for (pid, context), outcomes in timing.items():
        if context in {"other", "initial", "progress", "blocked"}:
            continue
        # Only explicit responses to comparable offers. Silence, manual archive,
        # command completion and age-based cleanup never count as acceptance.
        counts = Counter(outcomes.values())
        if max(counts.values()) >= MIN_CHATS and max(counts.values()) * 5 >= len(outcomes) * 4:
            groups[pid, "archive-timing", context] = list(outcomes.items())
    patterns: list[dict[str, Any]] = []
    for (pid, kind, target), examples in groups.items():
        distinct = len({cid for cid, _ in examples})
        if distinct < MIN_CHATS:
            continue
        counts = Counter(label for _, label in examples)
        if kind == "command-improvement" and not any(
            len({cid for cid, value in examples if value == label}) >= MIN_CHATS for label in counts
        ):
            continue
        labels = [
            f"{label}: {n} ({len({cid for cid, value in examples if value == label})} chats"
            + (f" of {len(opportunities[pid, label])} in stage" if _context(label) else "") + ")"
            for label, n in counts.most_common(4)
        ]
        patterns.append(dict(project_id=pid, kind=kind, target=target, count=len(examples),
                             chat_count=distinct, examples=labels))
    patterns.sort(key=lambda p: (-p["chat_count"], p["target"]))
    metrics = replay(rows)
    # A high-volume project must not qualify an unrelated situation elsewhere.
    # Include misses and abstentions so a perfect score on one example is visible.
    benchmarks = []
    for pattern in patterns[:MAX_PATTERNS]:
        if pattern["kind"] != "command-use":
            continue
        pid, command = pattern["project_id"], pattern["target"]
        project_rows = [row for row in rows if row[2] == pid]
        contexts = Counter(ctx for _, _, _, ctx, actual in project_rows if actual == command)
        for context, _ in contexts.most_common(3):
            if not context.startswith("at:"):
                continue
            scores = replay(project_rows, evaluate=(context, command))
            benchmarks.append({"project_id": pid, "situation": context[3:], "command": command,
                               **scores, "passes_replay": passes(scores)})
    return dict(patterns=patterns[:MAX_PATTERNS], archive=dict(archives), evaluation=metrics,
                sources=dict(sources), review_reply_timing=passes(metrics), benchmarks=benchmarks)
