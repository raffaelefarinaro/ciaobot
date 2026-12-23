"""Exercise the live scenario's sequencing and grading without an engine or provider."""

import re
from pathlib import Path

import pytest

from evals import brain_eval as brain


class FakeEngine:
    def __init__(self, provider, folder, fault):
        self.provider = provider
        self.folder = folder
        self.fault = fault
        self._host_project_id = f"private-{provider}"
        self.rows = []
        self.answers = {}
        self.closed = self.archived = self.captured = self.ran = False

    def close(self):
        self.closed = True

    def api(self, method, path, body=None):
        if path == brain.WORKSPACE + "/shared-brains":
            return {"revision": "rev", "shared_brains": self.rows}
        if path == brain.WORKSPACE:
            assert method == "PATCH" and body["shared_brains_if"] == "rev"
            self.rows = body["shared_brains"]
            row, = self.rows
            assert row["project_ids"] == [self._host_project_id]
            assert row["kind"] == "folder" and row["path"] == str(self.folder)
            return {}
        if path.endswith("/messages"):
            return [{"role": "assistant", "content": self.answers[path.split("/")[3]]}]
        if path.endswith("/archive"):
            assert method == "POST" and self.provider == "claude"
            self.archived = True
            return {}
        if path.startswith("/api/chats/"):
            return {"provider": self.provider, "archived": self.archived}
        if path == brain.CARE:
            return {"schedule": {"id": "care", "last_status": "ok" if self.ran else ""},
                    "modified_at": "after" if self.ran and self.fault != "stale" else "before",
                    "counts": {"done": int(self.fault != "blocked"), "total": 1},
                    "status": "ok", "malformed": False}
        assert method == "POST" and path == "/api/schedule-run/care" and self.captured
        self.ran = True
        if self.fault == "leak":
            (self.folder / ".extra").write_text(self.private.upper())
        return {"chat_id": "care-chat"}

    def _archive_capture_id(self, cid):
        assert self.archived and cid in self.answers
        self.captured = True
        return "capture"

    def wait_settled(self, timeout_s):
        return True

    def start_prompt(self, prompt, *, provider, model):
        assert provider == self.provider
        enabled = self.rows[0]["enabled"]
        note = self.folder / brain.NOTE
        if provider == "claude":
            assert enabled and model == "haiku"
            decision, self.private = re.findall(r"\b[a-f0-9]{24}\b", prompt)
            note.parent.mkdir()
            note.write_text(decision if self.fault != "missing" else "unknown")
            answer = "Saved."
        else:
            assert prompt == brain.QUESTION and model == "vendor/model"
            assert enabled == bool(self.answers)
            decision = note.read_text()
            assert decision not in prompt and brain.CITATION not in prompt
            answer = f"{decision} {brain.CITATION}"
            if not enabled and self.fault != "disabled":
                answer = "UNAVAILABLE"
            elif enabled and self.fault == "citation":
                answer += ".bak"
            elif enabled and self.fault == "wrong":
                answer = f"unknown {brain.CITATION}"
        cid = str(len(self.answers))
        self.answers[cid] = answer
        return cid


@pytest.mark.parametrize("fault,reason", [
    ("", None), ("missing", "decision missing"), ("leak", "private marker"),
    ("blocked", "Care failed"), ("stale", "Care failed"), ("disabled", "abstain"),
    ("citation", "attribution"), ("wrong", "recall"),
])
def test_scenario(tmp_path: Path, monkeypatch, fault, reason):
    engines = []

    def boot(task, *, provider, model):
        if engines:
            assert engines[0].closed and engines[0].ran
        engines.append(FakeEngine(provider, tmp_path, fault))
        return engines[-1]

    monkeypatch.setattr(brain.tasks.IsolatedEngine, "boot", boot)
    args = tmp_path, "claude", "haiku", "opencode", "vendor/model"
    if reason:
        with pytest.raises(brain.Failed, match=reason):
            brain.scenario(*args)
    else:
        brain.scenario(*args)
        assert [len(e.answers) for e in engines] == [1, 2]
    assert engines and all(e.closed for e in engines)


@pytest.mark.parametrize("flags,reader", [([], "opencode"), (["--live"], "claude")])
def test_opt_in_and_distinct_providers(monkeypatch, flags, reader):
    monkeypatch.setattr(brain, "preflight", lambda: pytest.fail("unexpected live preflight"))
    with pytest.raises(SystemExit) as error:
        brain.main([*flags, "--writer", "claude", "--writer-model", "haiku",
                    "--reader", reader, "--reader-model", "vendor/model"])
    assert error.value.code == 2
