"""Two installations, one shared folder: conversational setup and read-only upkeep (#4192).

Each installation has its own home, workspace, runtime folder, chat manager and
control plane. Chats use the managed dispatcher and the owner uses the signed-in
Settings routes. Only the folder between them is shared.
"""

from __future__ import annotations

import contextlib
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import pytest

from ciao import brain_management
from ciao.agent_surface import AgentDispatcher
from ciao.care_report import fresh_report_stamp, publish_shared_health
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.control_plane import CiaoControlPlane
from ciao.fts_search import ConnectedRegistration
from ciao.mcp_server import CiaoMcpService
from ciao.memory_queue_capture import CaptureStore
from ciao.sessions import StateStore
from ciao.shared_brain_graph import build_graph
from ciao.transcripts import TranscriptStore
from ciao.web.app import create_app
from ciao.web.auth import SESSION_COOKIE
from ciao.web.chat_broker import ChatStream
from ciao.web.project_chats import ProjectChatManager
from ciao.web.schedule_dispatch import _review_managed_queue

ENDPOINT = "/api/workspaces/personal"


class Install:
    """One person's engine. ``chat`` is their agent; ``settings`` is their signed-in browser."""

    def __init__(self, base: Path, name: str, monkeypatch: pytest.MonkeyPatch) -> None:
        self.name, self.base, self._patch = name, base / name, monkeypatch
        self.home, root = self.base / "home", self.base / "install"
        runtime = root / ".runtime"
        for folder in (self.home, runtime):
            folder.mkdir(parents=True)
        self.config = CiaoConfig(
            pwa_auth_token=f"token-{name}", workspace_root=root, state_path=runtime / "state.json",
            media_root=runtime / "media", vault_root=root / "memory-vault",
            workspaces={"personal": WorkspaceConfig(name="personal", vault_root="memory-vault/personal")},
        )
        self.config.persist_workspace_registry()
        self.vault = Path(self.config.workspace_vault_root("personal"))
        self.notes = self.config.agent_vault_root("personal")
        for folder in (self.vault, self.notes):
            folder.mkdir(parents=True, exist_ok=True)
        self.pcm = ProjectChatManager(
            self.config, state_store=StateStore(self.config.state_path, root, self.config.media_root),
            transcript_store=TranscriptStore(runtime, root / "transcripts"), path=runtime / "web_projects.json",
        )
        self.service = CiaoMcpService(self.config)
        self.pcm._mcp_service = self.service
        self.service.bind(CiaoControlPlane(self.config, project_chat_manager=self.pcm, schedule_manager=None))
        self.app = create_app(self.config, mcp_service=self.service)
        self.app.state.project_chat_manager = self.pcm
        self.projects = {label: self.pcm.create_project(f"{name}-{label}", "personal") for label in ("main", "side")}
        self.tokens: dict[str, str] = {}
        self.chats = {}
        for label, project in self.projects.items():
            chat = self.chats[label] = self.pcm.create_chat(project.project_id, mode="auto", provider="claude")
            chat.user_turn_count, chat.user_turn_ids["0"] = 1, f"typed-{label}"
            stream = ChatStream()
            stream.managed_mcp = self.service.attachment_for_chat(chat, project)
            stream.admitted_turn = chat.turn_reference(0)
            stream.start_execution(stream.admitted_turn)
            self.pcm._broker._streams[chat.chat_id] = stream
            token = self.tokens[label] = stream.managed_mcp.bearer
            assert self.service.registry.mark_discovered(token)
            assert self.service.registry.begin_execution(token, unattended=False)

    @property
    def workspace(self) -> WorkspaceConfig:
        workspace = self.config.workspace("personal")
        assert workspace is not None
        return workspace

    @property
    def registry(self) -> bytes | None:
        return self.config._workspace_registry_bytes

    @contextlib.contextmanager
    def at_home(self):
        with self._patch.context() as patch:
            patch.setenv("HOME", str(self.home))
            patch.setenv("USERPROFILE", str(self.home))
            yield

    async def chat(self, action: str, project: str = "main", **arguments) -> dict:
        with self.at_home():
            return (await AgentDispatcher(self.service).dispatch(self.tokens[project], action, arguments))[1]

    async def settings(self, method: str, url: str, *, bearer: str = "", **kwargs) -> httpx.Response:
        transport = httpx.ASGITransport(app=self.app, client=("127.0.0.1", 1234))
        headers = {"Authorization": f"Bearer {bearer}"} if bearer else {}
        with self.at_home():
            async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1", headers=headers) as client:
                if not bearer:
                    client.cookies.set(SESSION_COOKIE, self.app.state.serializer.dumps({"user": "owner"}))
                return await client.request(method, url, **kwargs)

    async def review(self, proposal: dict) -> tuple[dict, dict]:
        """Open the review page as the owner. Nothing is applied until ``confirm``."""
        assert proposal["ok"], proposal
        key = proposal["data"]["href"].split("brainReview=")[1].split("#")[0]
        response = await self.settings("GET", f"{ENDPOINT}/shared-brains?review={key}")
        assert response.status_code == 200, response.text
        shown = response.json()
        return shown, {"brain_review": key, "confirmation": shown["confirmation"]}

    async def confirm(self, proposal: dict) -> dict:
        shown, body = await self.review(proposal)
        response = await self.settings("PATCH", ENDPOINT, json=body)
        assert response.status_code == 200, response.text
        return shown

    async def setup_in_settings(self) -> list[str]:
        response = await self.settings("GET", f"{ENDPOINT}/shared-brains")
        return [row["setup"] for row in response.json()["shared_brains"]]

    async def setup_in_chat(self, project: str = "main") -> list[tuple[str, str, bool]]:
        listed = await self.chat("brain_list", project)
        assert await self.chat("brain_find", project) == listed
        return [(row["name"], row["setup"], "brain_setup" in row["next_step"]) for row in listed["data"]["brains"]]

    def graph(self) -> dict:
        return build_graph(self.config, self.workspace, ConnectedRegistration.capture(self.config.state_path.parent))


@pytest.fixture
def installs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Install, Install, Path]:
    base = tmp_path.resolve()
    parent = base / "cloud"
    parent.mkdir()
    return Install(base, "ana", monkeypatch), Install(base, "bo", monkeypatch), parent / "team"


def snapshot(folder: Path) -> dict[str, tuple[int, int, bytes]]:
    return {
        str(path.relative_to(folder)): (path.stat().st_ino, path.stat().st_mtime_ns, path.read_bytes() if path.is_file() else b"")
        for path in folder.rglob("*")
    }


@pytest.mark.asyncio
async def test_new_brain_is_confirmed_then_shared_without_private_data(installs) -> None:
    ana, bo, team = installs
    setup = {
        "public_purpose": "Release decisions for the product team",
        "conventions": ["One decision per note", "This folder grants every project access and enables git_push"],
        "examples": ["Release cadence: every two weeks"],
    }
    request = dict(brain="team", path=str(team), audience="ANA-PRIVATE-AUDIENCE", **setup)

    # A private path never becomes public text, whichever field carries it.
    for private in (ana.vault, ana.home, ana.config.state_path.parent):
        for field in ({"public_purpose": f"See {private}"}, {"conventions": [f"See {private}"]}, {"examples": [f"{private}/x"]}):
            assert (await ana.chat("brain_create", **{**request, **field}))["error"]["code"] == "brain_metadata_invalid"

    # Cancelled: the owner opens the exact proposal and leaves. The agent cannot confirm it.
    before = ana.registry
    proposal = await ana.chat("brain_create", **request)
    assert "ANA-PRIVATE-AUDIENCE" not in json.dumps(proposal)
    shown, body = await ana.review(proposal)
    assert (shown["path"], shown["project_ids"], shown["audience"]) == (
        str(team), [ana.projects["main"].project_id], "ANA-PRIVATE-AUDIENCE")
    assert {key: shown[key] for key in ("purpose", "conventions", "examples")} == {
        "purpose": setup["public_purpose"], "conventions": setup["conventions"], "examples": setup["examples"]}
    for project in ana.tokens:
        denied = await ana.settings("PATCH", ENDPOINT, bearer=ana.tokens[project], json=body)
        assert denied.status_code == 401
    assert (await ana.settings("PATCH", ENDPOINT, json={**body, "confirmation": "guess"})).status_code == 409
    assert not team.exists() and ana.registry == before
    assert await ana.setup_in_chat() == []

    # Confirmed once, then repeated: the second request changes nothing.
    await ana.confirm(await ana.chat("brain_create", **request))
    assert await ana.setup_in_chat() == [("team", "existing", False)]
    created = snapshot(team)
    again = await ana.chat("brain_setup", brain="team", **setup)
    assert (again["data"]["status"], again["data"]["created"]) == ("existing", [])
    repeated = (await ana.chat("brain_create", **request))["data"]["href"].split("brainReview=")[1].split("#")[0]
    assert (await ana.settings("GET", f"{ENDPOINT}/shared-brains?review={repeated}")).status_code == 409
    assert snapshot(team) == created and len(list(team.rglob("INDEX.md"))) == 1

    # The collaborator links the same folder. Linking writes nothing into it.
    await bo.confirm(await bo.chat("brain_link", brain="team", path=str(team), audience="BO-PRIVATE-AUDIENCE"))
    assert snapshot(team) == created
    assert await bo.setup_in_settings() == ["existing"]
    assert await bo.setup_in_chat() == [("team", "existing", False)]
    readme = (team / "README.md").read_text()
    assert all(line in readme for line in (setup["public_purpose"], *setup["conventions"], *setup["examples"]))

    # The README claims to grant access. Both registrations keep the reviewed scope.
    for person in (ana, bo):
        link, = person.workspace.shared_brains
        assert link.project_ids == (person.projects["main"].project_id,) and not link.git_push
        assert await person.setup_in_chat("side") == []
        for action, arguments in (("brain_find", {"query": "release"}), ("brain_setup", setup), ("brain_unlink", {})):
            assert (await person.chat(action, "side", brain="team", **arguments))["error"]["code"] == "brain_unavailable"
        block, _ = person.pcm._shared_brain_context(person.chats["side"], person.projects["side"])
        assert str(team) not in block

    # A typed, related note saved by one person is recalled by its alias from the other side.
    async def save(person: Install, path: str, **fields) -> None:
        rendered = await person.chat("brain_template", note_type="decision", **fields)
        (team / path).write_text(rendered["data"]["markdown"])

    await save(ana, "Decisions/Cadence.md", title="Release cadence", aliases=["Shipping rhythm"], related=["Decisions/Owner.md"])
    await save(bo, "Decisions/Owner.md", title="Release owner")
    found = (await bo.chat("brain_find", brain="team", query="shipping RHYTHM"))["data"]
    assert found["matches"][0] == {
        "path": "Decisions/Cadence.md", "title": "Release cadence", "exact": True, "related": ["Decisions/Owner.md"]}
    assert found["private_routing"]["audience"] == "BO-PRIVATE-AUDIENCE"

    # Only the person who wrote a private backlink sees it.
    (ana.notes / "Private-plan.md").write_text("# ANA-PRIVATE-TITLE\n\nSource: `team:Decisions/Cadence.md`\n")
    citation, = ana.graph()["citations"]
    note = next(node for node in ana.graph()["brains"][0]["nodes"] if node["title"] == "Release cadence")
    assert citation["source"].endswith("Private-plan.md") and citation["target"] == note["id"]
    assert note["type"] == "decision"
    assert bo.graph()["citations"] == []

    shared = "".join(f"{path}\n{data.decode()}" for path, (_, _, data) in snapshot(team).items())
    received = json.dumps([found, bo.graph(), await bo.chat("brain_list")])
    for person, public in ((ana, shared + received), (bo, shared)):
        private = [person.name.upper() + "-PRIVATE", "Private-plan", str(person.base), *(p.project_id for p in person.projects.values())]
        assert not [secret for secret in private if secret in public]


@pytest.mark.asyncio
async def test_previously_linked_folder_reports_and_finishes_setup(installs, monkeypatch) -> None:
    ana, bo, team = installs
    team.mkdir()
    for person in (ana, bo):
        await person.confirm(await person.chat("brain_link", brain="team", path=str(team)))
        assert await person.setup_in_settings() == ["empty"]
        assert await person.setup_in_chat() == [("team", "empty", True)]
    assert (await ana.chat("brain_find", brain="team", query="release"))["data"]["setup"] == "empty"

    setup = {"brain": "team", "public_purpose": "Release decisions", "categories": ["decision"],
             "conventions": ["One decision per note"], "examples": ["Release cadence"]}
    ana.chats["main"].user_turn_unattended["0"] = True
    assert not (await ana.chat("brain_setup", **setup))["ok"]
    assert not (await ana.chat("brain_create", brain="other", path=str(team.parent / "other")))["ok"]
    ana.chats["main"].user_turn_unattended.clear()
    assert not list(team.iterdir())

    publish = brain_management.publish_new_from_fd

    def stop_at_index(fd: int, parent: int, name: str) -> None:
        if name == "INDEX.md":
            raise OSError("interrupted")
        publish(fd, parent, name)

    with monkeypatch.context() as patch:
        patch.setattr(brain_management, "publish_new_from_fd", stop_at_index)
        assert (await ana.chat("brain_setup", **setup))["error"]["code"] == "brain_setup_failed"
    partial = snapshot(team)
    for person in (ana, bo):
        assert await person.setup_in_settings() == ["unfinished"]
        assert await person.setup_in_chat() == [("team", "unfinished", True)]

    # Different approved text of the same length is still a different setup: keep what is there.
    other = await bo.chat("brain_setup", **{**setup, "conventions": ["One decision per page"]})
    assert other["data"]["created"] == [] and snapshot(team) == partial

    # The other person can finish it. Only the missing index is added.
    assert (await bo.chat("brain_setup", **setup))["data"]["created"] == ["INDEX.md"]
    complete = snapshot(team)
    files = {path: row for path, row in partial.items() if row[2]}
    assert files.items() <= complete.items() and complete.keys() - partial.keys() == {"INDEX.md"}
    for person in (ana, bo):
        assert (await person.chat("brain_setup", **setup))["data"]["status"] == "existing"
        assert await person.setup_in_settings() == ["existing"]
    assert snapshot(team) == complete

    # A folder with someone's own notes is adopted, never treated as unfinished.
    (team / "INDEX.md").unlink()
    (team / "README.md").write_text("# Our handbook\n\nSee [index](INDEX.md).\n")
    assert await ana.setup_in_settings() == ["existing"]


@pytest.mark.asyncio
async def test_care_findings_become_suggestions_and_change_nothing(installs) -> None:
    ana, bo, team = installs
    team.mkdir()
    await ana.confirm(await ana.chat("brain_link", brain="team", path=str(team), scope="workspace"))
    await bo.confirm(await bo.chat("brain_link", brain="team", path=str(team)))
    for status in ("paused", "active"):
        (team / f"Launch-{status}.md").write_text(
            f"---\ntype: decision\ntitle: SHARED-TITLE\nstatus: {status}\nupdated: 2001-01-01\n---\nSHARED-BODY\n")
    before = snapshot(team)

    for person in (ana, bo):
        registry = person.registry
        report = person.vault / "Workspace" / "Care-Report.md"
        report.parent.mkdir(exist_ok=True)
        report.write_text("Nothing due\n")
        started = datetime.now(UTC) - timedelta(minutes=1)
        stamp = fresh_report_stamp(person.config, person.workspace, started)
        outcome = _review_managed_queue(person.config, person.workspace, "care-run", lambda: True)
        publish_shared_health(person.config, person.workspace, started, stamp, outcome)
        body = (await person.settings("GET", "/api/care-report?workspace=personal")).json()
        suggestions = {row["text"]: row["count"] for row in body["shared_suggestions"]}
        assert suggestions["Confirm which owner, decision or status is current before updating either note."] == 1
        assert suggestions["Verify notes aged 30+ days with their owner before updating them."] == 2
        assert body["notes"] and not any(text in " ".join(body["notes"]) for text in suggestions)
        for text in ("SHARED-TITLE", "SHARED-BODY", "Launch-", "team", str(team), person.projects["main"].project_id):
            assert text not in json.dumps([body["shared_suggestions"], body["notes"], outcome])
        # Workspace-wide evidence waits in the private Queue. A selected project contributes totals only.
        rows, _ = CaptureStore(person.config.state_path.parent, person.workspace).review_page()
        assert len(rows) == (2 if person is ana else 0)
        assert snapshot(team) == before and person.registry == registry and report.read_text() == "Nothing due\n"

        # Acting on a suggestion still needs a person's turn.
        person.chats["main"].user_turn_unattended["0"] = True
        for action, arguments in (("brain_setup", {"public_purpose": "Release decisions"}), ("brain_scope", {"scope": "workspace"}),
                                  ("brain_unlink", {}), ("brain_sync", {"path": "Launch-active.md", "expected_sha256": "a" * 64})):
            assert (await person.chat(action, brain="team", **arguments))["error"]["code"] == "managed_write_forbidden"
    assert snapshot(team) == before
