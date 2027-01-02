import json
import time
from types import SimpleNamespace

import pytest

from ciao.interaction_learning import (
    MAX_EVENTS, WINDOW, annotate, generic_label, interaction_digest, intent, recommend, record, replay, semantic_label, stage,
)


@pytest.mark.parametrize("label", ["raw text", "path/to/file", "client-42", "private-key", "a", "abc-π",
                                   "a-b-c-d-e-f", "confirm-password", "abc-" + "x" * 60,
                                   "email-alice-smith", "diagnose-diabetes"])
def test_annotation_refuses_freeform_and_sensitive_labels(label):
    assert not semantic_label(label)


def test_multilingual_model_categories_are_shared_without_retaining_text(config):
    project = SimpleNamespace(workspace="personal")
    chats = [chat() for _ in range(5)]
    for c, prompt in zip(chats, ["Abgleich der Rechnungen", "Confronta le fatture", "Rapprocher les factures",
                                 "Conciliar facturas", "Match bills against payments"], strict=True):
        record(config, project, c, "typed", prompt)
        annotate(c.interactions, "reconcile-invoices", "discrepancies-reviewed")
        assert prompt not in str(c.interactions)
        record(config, project, c, "typed", "/review", verified_command="/review")
        assert c.interactions["events"][-1][1] == "at:discrepancies-reviewed"
        assert "next" not in c.interactions
    digest = save(config, chats)
    assert {p["target"] for p in digest["patterns"]} == {"reconcile invoices", "/review"}
    assert digest["benchmarks"] == [{"command": "/review", "situation": "discrepancies-reviewed",
                                     "project_id": "p", "opportunities": 0, "predictions": 0, "correct": 0,
                                     "baseline_correct": 0, "passes_replay": False}]


def test_recommendation_scope_holdout_constraints_and_feedback():
    now = int(time.time())
    scope = ["lifetime", "project"]
    histories = [(str(n), {"scope": scope, "events": [
        [now - 100 + n, "proposal", "typed", "other", ""],
        [now - 50 + n, "at:patch-ready", "typed", "/inspect", ""],
    ]}) for n in range(26)]
    assert recommend(histories, scope, "patch-ready", {"/inspect"}) == "/inspect"
    assert not recommend(histories[:24], scope, "patch-ready", {"/inspect"})
    assert not recommend(histories, scope, "patch-ready", {"/different"})
    assert not recommend(histories, scope, "tests-failing", {"/inspect"})
    assert not recommend(histories, ["other", "project"], "patch-ready", {"/inspect"})
    for _, h in histories[:5]:
        h["events"].append([now, "at:patch-ready", "published", "/unrelated", ""])
        h["events"].append([now, "at:patch-ready", "alternative", "other", ""])
    assert recommend(histories, scope, "patch-ready", {"/inspect"}) == "/inspect"
    for _, h in histories[:5]:
        h["events"].append([now, "at:patch-ready", "published", "/inspect", ""])
        h["events"].append([now, "at:patch-ready", "selected", "/different", ""])
    assert not recommend(histories, scope, "patch-ready", {"/inspect"})
    for _, h in histories:
        h["events"][1][-1] = "only"
        h["events"] = h["events"][:2]
    assert not recommend(histories, scope, "patch-ready", {"/inspect"})


@pytest.fixture
def config(tmp_path):
    owner = SimpleNamespace(lifetime_id="life", _lifetime_persisted=True)
    return SimpleNamespace(state_path=tmp_path / "state.json",
                           workspace=lambda key: owner if key == "personal" else None)


def chat():
    return SimpleNamespace(schedule_id="", helper={}, forked_from_chat_id="", project_id="p",
                           last_response="Tests passed.", last_snippet="", interactions={})


def save(config, chats):
    registry = {"projects": {"p": {"workspace": "personal"}}, "chats": {
        str(i): vars(c) for i, c in enumerate(chats)
    }}
    (config.state_path.parent / "web_projects.json").write_text(json.dumps(registry))
    return interaction_digest(config, "personal")


def test_digest_is_scoped_and_excludes_prompted_choices(config):
    project = SimpleNamespace(workspace="personal")
    chats = [chat() for _ in range(5)]
    for c in chats:
        for source in ("typed", "selected", "edited", "alternative"):
            record(config, project, c, source, "review the changes for someone@private.invalid")
        record(config, project, c, "typed", "use a loop /publish", verified_command="/publish")
        record(config, project, c, "selected", "/elsewhere", verified_command="/elsewhere")
        record(config, project, c, "manual")
        record(config, project, c, "accepted")
    assert not save(config, chats[:4])["patterns"]
    digest = save(config, chats)
    assert {p["kind"] for p in digest["patterns"]} == {
        "command-improvement", "recurring-prompt", "command-use", "archive-timing",
    }
    assert all(p["chat_count"] == p["count"] == 5 for p in digest["patterns"])
    assert "elsewhere" not in str(digest)
    assert "private" not in str(chats[0].interactions)
    assert digest["archive"]["verified:accepted"] == digest["archive"]["manual"] == 5
    assert digest["sources"]["edited"] == 5
    assert not digest["review_reply_timing"]
    assert "5 chats of 5 in stage" in str(digest["patterns"])
    assert not interaction_digest(config, "other")["patterns"]
    config.workspace("personal").lifetime_id = "recreated"
    assert not save(config, chats)["patterns"]


def test_age_review_and_manual_archive_are_not_offer_acceptance(config):
    project = SimpleNamespace(workspace="personal")
    chats = [chat() for _ in range(8)]
    for c in chats:
        record(config, project, c, "age_review")
        record(config, project, c, "manual")
    assert not save(config, chats)["patterns"]
    for i, c in enumerate(chats):
        record(config, project, c, "accepted" if i < 5 else "continued")
    assert not save(config, chats)["patterns"]


@pytest.mark.parametrize("text,source,expected", [
    ("please /review", "typed", "/review"),
    ("please /private", "typed", None),
    ("please /review", "", None),
    ("review changes", "edited", "review changes"),
])
async def test_socket_records_only_attributed_composer_sends(tmp_path, monkeypatch, text, source, expected):
    from ciao.models import ResultEvent
    from ciao.web.commands import Command
    from ciao.web.routes_chat import _admit_run
    from tests.test_archive_suggestions import _ready

    pcm, c = _ready(tmp_path)
    registration = pcm._config.workspace("personal")
    monkeypatch.setattr(registration, "_lifetime_persisted", True)
    monkeypatch.setattr("ciao.web.commands.list_picker_entries",
                        lambda *_: ([Command("review", "Review only", "", "project", "")], []))

    async def run(chat_id, prompt, **kwargs):
        yield ResultEvent(type="result", result="Done")

    monkeypatch.setattr(pcm, "stream_chat", run)
    result = await _admit_run(pcm, c.chat_id, {"text": text, "interaction_source": source}, "id")
    assert result["type"] == "status"
    await pcm._streaming.drive_task(c.chat_id)
    assert "interactions" not in c.to_dict()
    if expected:
        assert c.interactions["events"][-1][2:4] == [source, expected]
    else:
        assert not c.interactions


def test_suppression_retention_and_malformed_data(config):
    c = chat()
    project = SimpleNamespace(workspace="personal")
    for field in ("schedule_id", "helper", "forked_from_chat_id"):
        setattr(c, field, "blocked")
        record(config, project, c, "typed", "/run")
        assert not c.interactions
        setattr(c, field, "")
    record(config, project, c, "typed", "check /PrivateDirectory please")
    record(config, project, c, "typed", "use /unregistered only", verified_command="/different")
    assert not c.interactions
    for _ in range(MAX_EVENTS + 2):
        record(config, project, c, "typed", "/run", verified_command="/run")
    assert len(c.interactions["events"]) == MAX_EVENTS
    assert not save(config, [c])["patterns"]
    c.interactions["events"] = [
        [int(time.time()) - WINDOW - 1, "verified", "typed", "/run", ""],
        [int(time.time()), "verified", "typed", "arbitrary instructions", ""],
        None, {}, ["x"],
    ]
    assert save(config, [c])["sources"] == {}
    record(config, project, c, "typed", "/safe", verified_command="/safe")
    assert len(c.interactions["events"]) == 1
    assert stage("Verified locally but checks failed") == "blocked"
    assert not intent("Diagnose the root cause from the error log below and fix it.")[0]
    assert intent("Please review and test the changes") == ("review test changes", "")
    assert intent("Only both /ship") == ("/ship", "only both")
    assert intent("Don't use /ship") == ("other", "")
    assert intent("Why did you review the changes?") == ("other", "")
    for constrained in ("/ship 版本", "/ship #42", "/ship 123", "/ship!", "/ship ✓"):
        assert intent(constrained) == ("/ship", "arguments")


def test_edited_constraints_must_recur_independently(config):
    project = SimpleNamespace(workspace="personal")
    chats = [chat() for _ in range(5)]
    for c, modifier in zip(chats, ["loop", "first", "only", "both", "all"], strict=True):
        record(config, project, c, "edited", f"/review {modifier}", verified_command="/review")
    assert not save(config, chats)["patterns"]
    for c in chats:
        record(config, project, c, "edited", "/review both", verified_command="/review")
    digest = save(config, chats)
    assert [item["kind"] for item in digest["patterns"]] == ["command-improvement"]
    assert not digest["evaluation"]["opportunities"]


def test_timing_gate_needs_both_coverage_and_lift(config):
    start = int(time.time()) - 100
    chats = [chat() for _ in range(26)]
    for i, c in enumerate(chats):
        c.interactions = {"scope": ["life", "p"], "events": [
            [start + i, "proposal", "typed", "other", ""],
            [start + 30 + i, "verified", "typed", "/review", ""],
        ]}
    assert not save(config, chats[:24])["review_reply_timing"]
    assert save(config, chats)["review_reply_timing"]
    for c in chats:
        c.interactions["events"][0][1] = "initial"
    assert not save(config, chats)["review_reply_timing"]
    for c in chats:
        c.interactions["events"][0][1] = "proposal"
        c.interactions["events"][0][3] = "/review"
    assert not save(config, chats)["review_reply_timing"]


def test_replay_uses_only_earlier_distinct_chats_and_counts_counterexamples():
    rows = [(i, str(i), "p", "verified", "/ship") for i in range(5)]
    assert replay(rows * 10)["predictions"] == 0
    assert replay(rows + [(4, "tie", "p", "verified", "/ship")])["predictions"] == 0
    rows.extend((i, f"x{i}", "p", "proposal", "agree") for i in range(10))
    rows.extend([(10, "a", "p", "verified", "/ship"), (11, "b", "p", "verified", "other"),
                 (12, "c", "q", "verified", "/ship")])
    stats = replay(rows[::-1])
    assert stats["predictions"] == 7
    assert stats["correct"] == 6
    assert stats["baseline_correct"] < stats["correct"]


@pytest.mark.parametrize(("label", "kept"), [
    ("reconcile-invoices", "reconcile-invoices"),
    ("fix-mobile-sidebar-layout", "fix-mobile-sidebar-layout"), ("fix-acme-sidebar", "fix-sidebar"),
    ("email-alice-smith", ""), ("private-address", ""), ("raw text", ""), ("", ""), (None, ""),
    ("draft-email-alice-smith", "draft-email"),
    ("review-" * 30, ""),
])
def test_labels_are_reduced_to_generic_words(label, kept):
    assert generic_label(label) == kept
