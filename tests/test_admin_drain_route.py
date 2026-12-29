from __future__ import annotations

from pathlib import Path

from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from ciao.config import CiaoConfig
from ciao.sessions import StateStore
from ciao.transcripts import TranscriptStore
from ciao.web import auth
from ciao.web.project_chats import ProjectChatManager
from ciao.web.routes_api import admin_drain, admin_drain_cancel


class _Manager:
    """The chat manager, with the one flag the drain routes read."""

    def __init__(self) -> None:
        self.calls: list[str] = []
        self._restart_draining = False
        self.owner = ""

    def active_chat_ids(self) -> list[str]:
        return ["c-1", "c-2"]

    def restart_blockers(self) -> list:
        return []

    @property
    def restart_draining(self) -> bool:
        return self._restart_draining

    @property
    def drain_owner(self) -> str:
        return self.owner

    def begin_restart_drain(self, owner: str = "") -> None:
        self.calls.append("begin")
        self._restart_draining = True
        self.owner = owner

    def cancel_restart_drain(self, owner: str | None = None) -> bool:
        self.calls.append("cancel")
        if owner is not None and owner != self.owner:
            return False
        self._restart_draining = False
        self.owner = ""
        return True


def _manager() -> _Manager:
    return _Manager()


def _restarting() -> _Manager:
    """A manager a Settings restart has already put into a drain."""
    pcm = _Manager()
    pcm.calls.append("restart-begin")
    pcm._restart_draining = True
    return pcm


class _Schedules:
    """The schedule manager, with the one count the drain route reads."""

    def __init__(self, count: int = 0) -> None:
        self.count = count

    def work_count(self) -> int:
        return self.count


def _client(pcm: object, schedules: object | None = None) -> TestClient:
    app = Starlette(
        routes=[
            Route("/api/admin/drain", admin_drain, methods=["POST"]),
            Route("/api/admin/drain/cancel", admin_drain_cancel, methods=["POST"]),
        ]
    )
    app.state.project_chat_manager = pcm
    if schedules is not None:
        app.state.schedule_manager = schedules
    # The real caller addresses the engine as `localhost`; the routes refuse
    # any other Host, and TestClient's own default is `testserver`.
    return TestClient(app, base_url="http://localhost")


def test_drain_waits_for_portable_recovery() -> None:
    pcm = _manager()
    client = _client(pcm)
    client.app.state.server_recovery_busy = True
    assert client.post("/api/admin/drain", json={"owner": "op-1"}).status_code == 409
    assert not pcm.calls
    client.app.state.server_recovery_busy = False
    assert client.post("/api/admin/drain", json={"owner": "op-1"}).status_code == 200


def test_drain_closes_admission_and_reports_active_chats() -> None:
    pcm = _manager()
    client = _client(pcm)

    resp = client.post("/api/admin/drain", json={"owner": "op-1"})

    assert resp.status_code == 200
    assert resp.json() == {
        "draining": True, "active_chat_ids": ["c-1", "c-2"],
    }
    # The caller polls by asking again rather than reading a separate chat list,
    # so the drain has to have actually happened rather than merely be
    # acknowledged — and asking again must stay idempotent.
    again = client.post("/api/admin/drain", json={"owner": "op-1"})
    assert again.status_code == 200
    assert again.json() == {
        "draining": True, "active_chat_ids": ["c-1", "c-2"],
    }
    assert pcm.calls == ["begin", "begin"]
    assert pcm.restart_draining is True


def test_supervisor_may_only_confirm_an_existing_owned_idle_drain(monkeypatch) -> None:
    pcm = _manager()
    client = _client(pcm, _Schedules())
    data = {"owner": "op", "require_existing": True}
    assert client.post("/api/admin/drain", json=data).status_code == 409
    assert not pcm.restart_draining
    client.post("/api/admin/drain", json={"owner": "op"})
    assert client.post("/api/admin/drain", json={**data, "owner": "other"}).status_code == 409
    assert client.post("/api/admin/drain", json=data).status_code == 200
    monkeypatch.setattr(pcm, "restart_blockers", lambda: [{"reasons": ["background_work"]}])
    assert client.post("/api/admin/drain", json=data).status_code == 409
    pcm.begin_restart_drain()
    assert client.post("/api/admin/drain", json=data).status_code == 409


def test_drain_cancel_reopens_admission() -> None:
    pcm = _manager()
    client = _client(pcm)
    client.post("/api/admin/drain", json={"owner": "op-1"})

    resp = client.post("/api/admin/drain/cancel", json={"owner": "op-1"})

    assert resp.status_code == 200
    assert resp.json() == {"draining": False}
    assert pcm.calls == ["begin", "cancel"]
    assert pcm.restart_draining is False


def test_drain_without_manager_is_a_clear_failure() -> None:
    resp = _client(pcm=None).post("/api/admin/drain", json={"owner": "op-1"})

    # 503 rather than a silent success: the updater's foreground half must not
    # think admission is closed when there is no chat manager to close it on.
    assert resp.status_code == 503


# The updater drains from its own process, before any PWA session
# exists, and it has to be refused from anywhere but this machine. Both facts
# live in `_LOOPBACK_ONLY_API`: in that set, a request is let through only when
# the peer is loopback, and the session check below is never reached.
def test_drain_routes_are_loopback_only_and_session_free() -> None:
    for path in ("/api/admin/drain", "/api/admin/drain/cancel"):
        assert path in auth._LOOPBACK_ONLY_API
        # Public would mean "from anywhere, no session" — the opposite promise.
        assert path not in auth._PUBLIC_API


# A loopback peer whose Host is a name it does not serve is a rebound page: the
# name is the one part of the request the attacker controls, and these routes
# need no session, so without this a page that rebinds DNS to 127.0.0.1 can
# close admission on the operator's engine indefinitely.
def test_drain_routes_refuse_a_foreign_host() -> None:
    pcm = _manager()
    client = _client(pcm)

    for path in ("/api/admin/drain", "/api/admin/drain/cancel"):
        resp = client.post(path, headers={"Host": "evil.example"}, json={"owner": "op-1"})
        assert resp.status_code == 403, path
        assert resp.json() == {"error": "forbidden host"}

    # Nothing was changed on the way through.
    assert pcm.calls == []
    assert pcm.restart_draining is False


def test_drain_refuses_while_a_settings_restart_is_draining() -> None:
    pcm = _restarting()
    client = _client(pcm)

    resp = client.post("/api/admin/drain", json={"owner": "op-1"})

    # 409: taking the shared flag over would let the update's cancel reopen
    # admission under a restart that is still waiting for its chats.
    assert resp.status_code == 409
    assert resp.json() == {"error": "a restart is already draining"}
    # The restart's own drain is untouched.
    assert pcm.calls == ["restart-begin"]
    assert pcm.restart_draining is True


def test_drain_accepts_sparkle_owner_and_cancel_reopens() -> None:
    # The Mac client's update gate names its drain `sparkle-<version>` and
    # cancels with that same owner. Pin that contract here, so the app and the
    # engine cannot drift apart on the owner shape or the cancel.
    pcm = _manager()
    client = _client(pcm)

    drained = client.post("/api/admin/drain", json={"owner": "sparkle-1.10.0"})
    assert drained.status_code == 200
    assert drained.json() == {"draining": True, "active_chat_ids": ["c-1", "c-2"]}
    assert pcm.restart_draining is True
    assert pcm.owner == "sparkle-1.10.0"

    cancelled = client.post("/api/admin/drain/cancel", json={"owner": "sparkle-1.10.0"})
    assert cancelled.status_code == 200
    assert cancelled.json() == {"draining": False}
    assert pcm.restart_draining is False


def test_drain_cancel_leaves_a_settings_restart_alone() -> None:
    pcm = _restarting()
    client = _client(pcm)

    resp = client.post("/api/admin/drain/cancel", json={"owner": "op-1"})

    # Not the update's drain to cancel: reported as still draining, and left
    # that way.
    assert resp.status_code == 200
    assert resp.json() == {"draining": True}
    assert pcm.calls == ["restart-begin"]
    assert pcm.restart_draining is True


# ── Owned drains ────────────────────────────────────────────────────────
#
# An update's drain names the operation that owns it. These tests run the real
# manager, because the ownership rules and the refusals the route answers with
# are the behaviour under test.


def _real_manager(tmp_path: Path) -> ProjectChatManager:
    runtime = tmp_path / ".runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    config = CiaoConfig(
        pwa_auth_token="test-token",
        workspace_root=tmp_path,
        state_path=runtime / "state.json",
        media_root=runtime / "media",
    )
    return ProjectChatManager(
        config,
        state_store=StateStore(config.state_path, tmp_path, config.media_root),
        transcript_store=TranscriptStore(runtime, tmp_path / "transcripts"),
        path=runtime / "web_projects.json",
    )


def test_owned_drain_refuses_a_manual_drain(tmp_path: Path) -> None:
    pcm = _real_manager(tmp_path)
    client = _client(pcm)

    pcm.begin_restart_drain("auto-1")
    assert pcm.restart_draining is True

    # A manual drain cannot take the owned drain. It gets the same 409 a Settings
    # restart gets, and admission stays exactly as the owner left it.
    resp = client.post("/api/admin/drain", json={"owner": "manual-1"})
    assert resp.status_code == 409
    assert resp.json() == {"error": "a restart is already draining"}
    assert pcm.restart_draining is True

    # Released by its owner, admission reopens and a drain succeeds: the owned
    # drain never leaked past the operation that made it.
    assert pcm.cancel_restart_drain("auto-1") is True
    assert pcm.restart_draining is False
    resp = client.post("/api/admin/drain", json={"owner": "manual-1"})
    assert resp.status_code == 200
    assert resp.json() == {"draining": True, "active_chat_ids": []}
    # A body that is not JSON names no owner, and no owner is refused.
    assert client.post("/api/admin/drain", content=b"{oops").status_code == 400


def test_owned_drain_owner_cannot_be_stolen_or_cancelled(tmp_path: Path) -> None:
    pcm = _real_manager(tmp_path)
    client = _client(pcm)

    # The update's own drain names the operation that owns it.
    resp = client.post("/api/admin/drain", json={"owner": "auto-7"})
    assert resp.status_code == 200
    assert pcm.restart_draining is True
    assert pcm._drain_owner == "auto-7"

    # Another caller's cancel is refused and changes nothing: reopening here
    # would drop a drain newer work is waiting on.
    resp = client.post("/api/admin/drain/cancel", json={"owner": "someone-else"})
    assert resp.status_code == 409
    assert resp.json() == {"error": "drain owned by another operation"}
    assert pcm.restart_draining is True
    assert pcm._drain_owner == "auto-7"

    # The owner reopens it.
    resp = client.post("/api/admin/drain/cancel", json={"owner": "auto-7"})
    assert resp.status_code == 200
    assert resp.json() == {"draining": False}
    assert pcm.restart_draining is False
    assert pcm._drain_owner == ""


def test_ownerless_cancel_cannot_reopen_an_owned_claim(tmp_path: Path) -> None:
    """A cancel naming no owner is refused outright, and cannot steal a drain."""
    pcm = _real_manager(tmp_path)
    client = _client(pcm)

    resp = client.post("/api/admin/drain", json={"owner": "auto-9"})
    assert resp.status_code == 200
    assert pcm.restart_draining is True
    assert pcm.drain_owner == "auto-9"

    resp = client.post("/api/admin/drain/cancel")
    assert resp.status_code == 400
    assert resp.json() == {"error": "drain owner required"}
    assert client.post("/api/admin/drain/cancel", content=b"{oops").status_code == 400
    assert pcm.restart_draining is True
    assert pcm.drain_owner == "auto-9"

    resp = client.post("/api/admin/drain/cancel", json={"owner": "auto-9"})
    assert resp.status_code == 200
    assert resp.json() == {"draining": False}
    assert pcm.restart_draining is False


def test_ownerless_drain_is_refused_and_changes_nothing() -> None:
    pcm = _manager()
    client = _client(pcm)

    for kwargs in ({}, {"json": {}}, {"json": {"owner": ""}}, {"json": {"owner": 7}}, {"json": []}):
        resp = client.post("/api/admin/drain", **kwargs)
        assert resp.status_code == 400, kwargs
        assert resp.json() == {"error": "drain owner required"}
    assert pcm.calls == []
    assert pcm.restart_draining is False


def test_a_second_owner_cannot_poll_or_take_a_held_drain() -> None:
    pcm = _manager()
    client = _client(pcm)
    assert client.post("/api/admin/drain", json={"owner": "move-1"}).status_code == 200

    resp = client.post("/api/admin/drain", json={"owner": "update-2"})

    assert resp.status_code == 409
    assert resp.json() == {"error": "drain owned by another operation"}
    assert pcm.owner == "move-1"
    assert pcm.calls == ["begin"]


def test_drain_reports_the_scheduled_work_still_running() -> None:
    pcm = _manager()
    schedules = _Schedules(count=2)
    client = _client(pcm, schedules)

    busy = client.post("/api/admin/drain", json={"owner": "op-1"}).json()
    schedules.count = 0
    idle = client.post("/api/admin/drain", json={"owner": "op-1"}).json()

    assert busy["schedule_work_count"] == 2
    assert idle["schedule_work_count"] == 0


def test_drain_omits_the_count_without_a_schedule_manager() -> None:
    body = _client(_manager()).post("/api/admin/drain", json={"owner": "op-1"}).json()
    assert "schedule_work_count" not in body


def test_settings_restart_takes_the_claim_from_a_held_update_drain(tmp_path: Path) -> None:
    pcm = _real_manager(tmp_path)
    client = _client(pcm)
    assert client.post("/api/admin/drain", json={"owner": "sparkle-1.10.0"}).status_code == 200

    # A Settings restart asks for a drain while the update's is held. It joins
    # the held drain and takes the claim, so the update can no longer reopen
    # admission under the pending restart.
    pcm.begin_restart_drain()
    assert pcm.restart_draining is True
    assert pcm.drain_owner == ""

    resp = client.post("/api/admin/drain/cancel", json={"owner": "sparkle-1.10.0"})
    assert resp.status_code == 409
    assert resp.json() == {"error": "drain owned by another operation"}
    assert pcm.restart_draining is True
    assert pcm.drain_owner == ""


def test_an_owned_drain_is_not_taken_over_by_a_named_owner(tmp_path: Path) -> None:
    pcm = _real_manager(tmp_path)
    pcm.begin_restart_drain("sparkle-1.10.0")

    # Only an ownerless caller takes the claim; a named one leaves it alone.
    pcm.begin_restart_drain("sparkle-1.11.0")
    assert pcm.drain_owner == "sparkle-1.10.0"
