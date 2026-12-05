"""Shared brains: linked Git checkouts, identity, state and fast-forward-only updates.

Every test runs real git in ``tmp_path``. ``origin`` is a bare repository on disk,
so nothing touches the network.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from ciao import shared_brain as sb
from ciao.config import SharedBrainLink
from ciao.git_proc import GIT_TIMEOUT_DETAIL, run_git as real_run_git

IDENT = ("-c", "user.name=Test", "-c", "user.email=test@example.com")
GITHUB_URL = "https://github.com/x/notes"


def git(cwd: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *IDENT, "-C", str(cwd), *args], check=True, capture_output=True, text=True
    ).stdout.strip()


class FakeConfig:
    """The config surface ``validate_brain_path`` reads."""

    def __init__(self, root: Path, vaults: dict[str, Path] | None = None) -> None:
        self.workspace_root = root / "install"
        self.state_path = root / "install" / "state" / "state.json"
        self._vaults = dict(vaults or {})
        self.workspaces: dict[str, object] = {}

    def workspace_names(self) -> list[str]:
        return list(self._vaults)

    def workspace_vault_root(self, name: str) -> Path:
        return self._vaults[name]


def _install_registry(config: "FakeConfig", *workspaces: object) -> bytes:
    """Write authoritative registry bytes containing these workspace links."""
    rows = []
    for workspace in workspaces:
        rows.append(
            {
                "name": workspace.name,
                "vault_root": workspace.vault_root,
                "shared_brains": [
                    {
                        "name": link.name,
                        "path": link.path,
                        "identity": link.identity,
                        "lifetime_id": link.lifetime_id,
                        "kind": link.kind,
                        "sharing_policy": link.sharing_policy,
                        "sharing_generation": link.sharing_generation,
                        "sharing_consent": (
                            {
                                "generation": link.sharing_consent.generation,
                                "identity": link.sharing_consent.identity,
                                "lifetime_id": link.sharing_consent.lifetime_id,
                                "granted_at": link.sharing_consent.granted_at,
                            }
                            if link.sharing_consent is not None
                            else None
                        ),
                    }
                    for link in workspace.shared_brains
                ],
            }
        )
    payload = json.dumps(rows).encode()
    path = config.state_path.parent / "workspaces.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(payload)
    config._workspace_registry_bytes = payload
    return payload


def make_checkout(path: Path, origin_url: str | None = None) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q", "-b", "main", str(path)], check=True)
    if origin_url is not None:
        git(path, "remote", "add", "origin", origin_url)
    return path


@pytest.fixture
def root(tmp_path: Path) -> Path:
    return tmp_path.resolve()


@pytest.fixture
def pair(root: Path, monkeypatch) -> SimpleNamespace:
    """A bare origin, a seed that pushes to it, and a clone (the checkout under test)."""
    origin = root / "origin.git"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(origin)], check=True)
    seed = make_checkout(root / "seed", str(origin))
    (seed / "a.md").write_text("one\n", encoding="utf-8")
    git(seed, "add", ".")
    git(seed, "commit", "-q", "-m", "one")
    git(seed, "push", "-q", "-u", "origin", "main")
    clone = root / "clone"
    subprocess.run(["git", "clone", "-q", str(origin), str(clone)], check=True)
    # The clone's origin reads as a hosted address (identity needs one). Fetch and
    # merge are steered back to the local bare repository on the command line, which
    # the config vetting does not read, so the tests run without a network.
    git(clone, "remote", "set-url", "origin", GITHUB_URL)
    monkeypatch.setattr(
        sb,
        "_HARDEN",
        sb._HARDEN
        + ("-c", f"url.{origin}.insteadOf={GITHUB_URL}", "-c", "protocol.file.allow=always"),
    )
    return SimpleNamespace(origin=origin, seed=seed, clone=clone, root=root)


def push_from_seed(pair: SimpleNamespace, filename: str) -> str:
    (pair.seed / filename).write_text(filename + "\n", encoding="utf-8")
    git(pair.seed, "add", ".")
    git(pair.seed, "commit", "-q", "-m", filename)
    git(pair.seed, "push", "-q", "origin", "main")
    return git(pair.seed, "rev-parse", "HEAD")


ENVS: list = []


def link_of(path: Path | str) -> SharedBrainLink:
    """A link to a pair fixture's clone; its hosted origin reads as github.com/x/notes."""
    return SharedBrainLink(
        name="notes", path=str(Path(path)), identity="github.com/x/notes",
        sync_approval=sb._sync_approval(str(Path(path)), GITHUB_URL),
    )


@pytest.fixture
def isolated_update_lifecycle(monkeypatch):
    """Give lifecycle tests fresh process-owned task registries."""
    monkeypatch.setattr(sb, "_pending", {})
    monkeypatch.setattr(sb, "_updates_closed", False)
    monkeypatch.setattr(sb, "_update_loop_task", None)
    monkeypatch.setattr(sb, "_shutdown_task", None)


def record_git(monkeypatch) -> list[list[str]]:
    calls: list[list[str]] = []
    real = sb.run_git

    async def recording(workspace, *args, timeout=None, env=None):
        calls.append(list(args))
        ENVS.append(env)
        return await real(workspace, *args, timeout=timeout, env=env)

    monkeypatch.setattr(sb, "run_git", recording)
    return calls


@pytest.mark.asyncio
async def test_shutdown_owns_periodic_and_deduplicated_scheduled_updates(
    tmp_path: Path, monkeypatch, isolated_update_lifecycle
) -> None:
    started = asyncio.Event()
    cancelled = asyncio.Event()
    calls = 0

    async def slow_update(link, config):
        nonlocal calls
        calls += 1
        started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled.set()
            raise

    monkeypatch.setattr(sb, "update_brain", slow_update)
    monkeypatch.setattr(sb, "FIRST_UPDATE_DELAY_S", 3600)
    link = link_of(tmp_path / "brain")
    config = SimpleNamespace(workspaces={})

    periodic = sb.start_update_loop(config)
    assert sb.start_update_loop(config) is periodic
    sb.schedule_update(link, config)
    sb.schedule_update(link, config)
    assert len(sb._pending) == 1
    await started.wait()

    shutdown = asyncio.create_task(sb.shutdown_updates())
    await asyncio.sleep(0)
    sb.schedule_update(link_of(tmp_path / "late"), config)
    await shutdown

    assert calls == 1
    assert cancelled.is_set()
    assert periodic.done()
    assert not sb._pending


@pytest.mark.asyncio
async def test_shutdown_awaits_a_scheduled_job_that_fails_during_cancellation(
    tmp_path: Path, monkeypatch, isolated_update_lifecycle
) -> None:
    started = asyncio.Event()

    async def broken_update(link, config):
        started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError as exc:
            raise RuntimeError("update teardown failed") from exc

    monkeypatch.setattr(sb, "update_brain", broken_update)
    config = SimpleNamespace(workspaces={})
    sb.schedule_update(link_of(tmp_path / "brain"), config)
    await started.wait()

    await sb.shutdown_updates()

    assert not sb._pending


@pytest.mark.asyncio
async def test_cancellation_of_shutdown_waits_for_owned_task_cleanup(
    tmp_path: Path, monkeypatch, isolated_update_lifecycle
) -> None:
    started = asyncio.Event()
    cancelling = asyncio.Event()
    finish_cleanup = asyncio.Event()

    async def slow_cleanup(link, config):
        started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelling.set()
            await finish_cleanup.wait()
            raise

    monkeypatch.setattr(sb, "update_brain", slow_cleanup)
    sb.schedule_update(link_of(tmp_path / "brain"), SimpleNamespace(workspaces={}))
    await started.wait()
    shutdown = asyncio.create_task(sb.shutdown_updates())
    await cancelling.wait()

    shutdown.cancel()
    await asyncio.sleep(0)
    assert not shutdown.done()

    finish_cleanup.set()
    with pytest.raises(asyncio.CancelledError):
        await shutdown
    assert not sb._pending


@pytest.mark.asyncio
async def test_shutdown_cancels_periodic_and_scheduled_jobs_contending_on_checkout(
    tmp_path: Path, monkeypatch, isolated_update_lifecycle
) -> None:
    entered = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    async def blocked_update(config, folder, identity):
        nonlocal calls
        calls += 1
        entered.set()
        await release.wait()
        return sb._result("up_to_date")

    monkeypatch.setattr(sb, "_update_unlocked", blocked_update)
    monkeypatch.setattr(sb, "FIRST_UPDATE_DELAY_S", 0)
    monkeypatch.setattr(sb, "UPDATE_INTERVAL_S", 3600)
    path = tmp_path / "brain"
    path.mkdir()
    link = link_of(path)
    config = FakeConfig(tmp_path)
    config.workspaces = {"personal": SimpleNamespace(shared_brains=[link])}

    sb.schedule_update(link, config)
    await entered.wait()
    periodic = sb.start_update_loop(config)
    await asyncio.sleep(0)
    assert calls == 1  # the periodic update is waiting on this checkout's lock

    await sb.shutdown_updates()

    assert periodic.done()
    assert not sb._pending
    assert calls == 1


@pytest.mark.skipif(sys.version_info[:2] != (3, 12), reason="Python 3.12 subprocess teardown regression")
def test_shutdown_reaps_subprocess_pipes_before_asyncio_run_teardown() -> None:
    """Cancellation while Python 3.12 connects subprocess pipes is joined."""
    script = r'''
import asyncio
import sys
from pathlib import Path
from ciao import shared_brain as sb

pipe_setup = asyncio.Event()
finish_pipe_setup = asyncio.Event()
loop = None
connect_read_pipe = None

async def pause_during_pipe_setup(protocol_factory, pipe):
    pipe_setup.set()
    await finish_pipe_setup.wait()
    return await connect_read_pipe(protocol_factory, pipe)

async def update(_link, _config):
    proc = None
    try:
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-c", "import time; time.sleep(30)",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        await proc.communicate()
    finally:
        if proc is not None and proc.returncode is None:
            proc.kill()
            await proc.communicate()

async def main():
    global loop, connect_read_pipe
    loop = asyncio.get_running_loop()
    connect_read_pipe = loop.connect_read_pipe
    loop.connect_read_pipe = pause_during_pipe_setup
    sb.update_brain = update
    sb.schedule_update(type("Link", (), {"path": str(Path("/tmp/ciao-shutdown-pipe")), "kind": "git"})(), None)
    await pipe_setup.wait()
    shutdown = asyncio.create_task(sb.shutdown_updates())
    await asyncio.sleep(0)
    if shutdown.done():
        raise AssertionError("shutdown returned before pipe setup was released")
    finish_pipe_setup.set()
    await shutdown

asyncio.run(main())
'''
    completed = subprocess.run(
        [sys.executable, "-c", script],
        cwd=Path(__file__).resolve().parents[1],
        capture_output=True,
        text=True,
        timeout=8,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr


@pytest.mark.asyncio
async def test_a_new_server_lifetime_reopens_admission_after_shutdown(
    tmp_path: Path, monkeypatch, isolated_update_lifecycle
) -> None:
    calls = 0

    async def update(link, config):
        nonlocal calls
        calls += 1
        return sb._result("up_to_date")

    monkeypatch.setattr(sb, "update_brain", update)
    config = SimpleNamespace(workspaces={})
    link = link_of(tmp_path / "brain")

    sb.schedule_update(link, config)
    await sb.shutdown_updates()
    sb.begin_update_lifecycle()
    sb.schedule_update(link, config)
    await asyncio.sleep(0)
    await sb.shutdown_updates()

    assert calls == 2


# --- identity and paths -------------------------------------------------------


def test_canonical_identity_unifies_aliases() -> None:
    expected = "github.com/acme/notes"
    for url in (
        "git@github.com:Acme/Notes.git",
        "https://github.com/acme/notes",
        "https://user:token@github.com/acme/notes.git/",
        "ssh://git@github.com/acme/notes",
    ):
        assert sb.canonical_identity(url) == expected, url
    assert sb.canonical_identity("git@gitlab.com:acme/notes.git") != expected
    assert sb.canonical_identity("git@github.com:other/notes.git") != expected
    with pytest.raises(ValueError, match="no remote called origin"):
        sb.canonical_identity("")


@pytest.mark.parametrize("where", ["install", "vault_inside", "vault_parent", "runtime"])
def test_validate_refuses_install_vault_and_runtime_overlap(root: Path, where: str) -> None:
    vault = root / "vaults" / "alice"
    config = FakeConfig(root, {"alice": vault})
    target = {
        "install": config.workspace_root,
        "vault_inside": vault / "notes",
        "vault_parent": root / "vaults",
        "runtime": config.state_path.parent,
    }[where]
    make_checkout(target)
    with pytest.raises(ValueError, match="outside the Ciaobot install"):
        sb.validate_brain_path(config, str(target))


def test_validate_refuses_non_checkout_and_subfolder(root: Path) -> None:
    config = FakeConfig(root)
    plain = root / "plain"
    plain.mkdir()
    with pytest.raises(ValueError):
        sb.validate_brain_path(config, str(plain))
    top = make_checkout(root / "repo")
    with pytest.raises(ValueError):
        sb.validate_brain_path(config, str(top / "sub"))


def test_validate_returns_resolved_sibling_and_empty(root: Path) -> None:
    config = FakeConfig(root)
    sibling = make_checkout(root / "sibling")
    assert sb.validate_brain_path(config, str(sibling)) == str(sibling.resolve())
    assert sb.validate_brain_path(config, "") == ""
    with pytest.raises(ValueError, match="control character"):
        sb.validate_brain_path(config, str(sibling) + "\n")


def test_preview_detects_only_the_selected_checkout_and_does_not_opt_in(root: Path) -> None:
    config = FakeConfig(root)
    checkout = make_checkout(root / "Team Notes", "https://git:opaque-password@github.com/Acme/Not-The-Folder-Name.git")
    nested = checkout / "Nested Notes"
    nested.mkdir()
    preview = sb.preview_link(config, str(checkout), [])
    assert preview["kind"] == "git" and preview["name"] == "team-notes"
    assert (sync := preview["sync"]) is not None
    assert sync["origin"] == "https://github.com/Acme/Not-The-Folder-Name.git"
    assert sb.preview_link(config, str(nested), []) == {
        "path": str(nested), "kind": "folder", "name": "nested-notes", "sync": None,
        "sync_unavailable": "",
    }

    (local,) = sb.resolve_links(config, "work", [{"path": str(checkout)}], [])
    assert local.kind == "folder"
    git(checkout, "remote", "set-url", "origin", "ssh://git@github.com/acme/not-the-folder-name")
    with pytest.raises(ValueError, match="review"):
        sb.resolve_links(config, "work", [
            {"path": str(checkout), "kind": "git", "sync_approval": sync["approval"]},
        ], [])


@pytest.mark.asyncio
async def test_reviewed_update_refuses_origin_with_same_canonical_identity(pair, monkeypatch):
    config = FakeConfig(pair.root)
    (link,) = sb.resolve_links(config, "work", [{"path": str(pair.clone), "kind": "git"}], [])
    from ciao.config import shared_brain_row, shared_brains_from_rows

    (reloaded,) = shared_brains_from_rows([shared_brain_row(link)])
    assert reloaded.sync_approval == link.sync_approval and reloaded.sync_approval is not None
    changed = "https://github.com/x/Notes"
    assert sb.canonical_identity(changed) == reloaded.identity
    git(pair.clone, "remote", "set-url", "origin", changed)
    calls = record_git(monkeypatch)
    assert (await sb.update_brain(reloaded, config))["reason"] == "origin_changed"
    assert not [args for args in calls if {"ls-remote", "fetch"}.intersection(args)]


def test_preview_never_reads_git_for_a_registered_local_only_path(root, monkeypatch):
    config = FakeConfig(root)
    checkout = make_checkout(root / "team", GITHUB_URL)
    (link,) = sb.resolve_links(config, "local", [{"path": str(checkout), "kind": "folder"}], [])
    config.workspaces["local"] = SimpleNamespace(shared_brains=[link])
    monkeypatch.setattr(sb, "_checkout_origin", lambda *_: pytest.fail("local-only policy did not stop Git"))
    candidate = sb.preview_link(config, str(checkout), [])
    assert candidate["sync"] is None and "local access only" in candidate["sync_unavailable"]


def test_preview_rejects_linked_or_overlong_git_config(root, monkeypatch):
    config = FakeConfig(root)
    checkout = make_checkout(root / "team", GITHUB_URL)
    git_config = checkout / ".git" / "config"
    outside = root / "unrelated"
    git_config.rename(outside)
    git_config.symlink_to(outside)
    monkeypatch.setattr(sb, "run_git_sync_bounded", lambda *_a, **_kw: pytest.fail("unsafe config reached Git"))
    assert sb.preview_link(config, str(checkout), [])["sync"] is None
    git_config.unlink()
    git_config.write_bytes(b"x" * (sb.MAX_CONFIG_BYTES + 1))
    assert sb.preview_link(config, str(checkout), [])["sync"] is None


def test_resolve_links_names_identity_and_limits(root: Path, monkeypatch) -> None:
    config = FakeConfig(root)
    acme = make_checkout(root / "acme", "https://github.com/acme/notes")
    other = make_checkout(root / "other", "https://github.com/other/notes")
    dupe = make_checkout(root / "dupe", "git@github.com:Acme/Notes.git")
    bare = make_checkout(root / "bare")
    rows = [{"kind": "git", "path": str(acme)}, {"kind": "git", "path": str(other)}]
    links = sb.resolve_links(config, "work", rows, [])
    assert [link.name for link in links] == ["notes", "notes-2"]
    assert links[0].identity == "github.com/acme/notes"

    with pytest.raises(ValueError, match="same repository"):
        sb.resolve_links(config, "work", [{"kind": "git", "path": str(acme)}, {"kind": "git", "path": str(dupe)}], [])
    with pytest.raises(ValueError, match="already used"):
        sb.resolve_links(config, "work", [{"kind": "git", "path": str(acme), "name": "a"}, {"kind": "git", "path": str(other), "name": "a"}], [])
    with pytest.raises(ValueError, match="name must"):
        sb.resolve_links(config, "work", [{"kind": "git", "path": str(acme), "name": "Bad Name"}], [])
    with pytest.raises(ValueError, match="origin"):
        sb.resolve_links(config, "work", [{"kind": "git", "path": str(bare)}], [])
    extra = [make_checkout(root / f"r{i}", f"https://github.com/x/r{i}") for i in range(6)]
    with pytest.raises(ValueError, match="at most"):
        sb.resolve_links(config, "work", [{"path": str(p)} for p in extra], [])

    # An existing path keeps its link and runs no git call.
    existing = sb.resolve_links(config, "work", [{"kind": "git", "path": str(acme)}], [])
    calls: list[tuple] = []
    real_git = sb._git

    def spy(*args: str):
        calls.append(args)
        return real_git(*args)

    monkeypatch.setattr(sb, "_git", spy)
    kept = sb.resolve_links(config, "work", [{"path": str(acme)}], existing)
    assert kept == existing and calls == []
    with pytest.raises(ValueError, match="already linked"):
        sb.resolve_links(config, "work", [{"kind": "git", "path": str(acme), "name": "renamed"}], existing)


def test_removing_one_link_leaves_the_others_the_folder_and_the_vault(pair: SimpleNamespace, monkeypatch) -> None:
    config = FakeConfig(pair.root, {"alice": pair.root / "vaults" / "alice"})
    vault_note = pair.root / "vaults" / "alice" / "note.md"
    vault_note.parent.mkdir(parents=True)
    vault_note.write_text("private\n", encoding="utf-8")
    other = make_checkout(pair.root / "other", "https://github.com/x/other")
    clone_link = SharedBrainLink(name="clone", path=str(pair.clone.resolve()), identity="github.com/x/notes")
    links = sb.resolve_links(config, "work", [{"kind": "git", "path": str(other)}], [clone_link])
    assert links[0].name == "other"
    head = git(pair.clone, "rev-parse", "HEAD")
    kept = sb.resolve_links(config, "work", [{"kind": "git", "path": str(other)}], [clone_link, *links])
    assert kept == links  # the clone's row is gone, the other link is the same object
    assert kept[0] is not clone_link
    assert git(pair.clone, "rev-parse", "HEAD") == head
    assert git(pair.clone, "status", "--porcelain") == ""
    assert vault_note.read_text(encoding="utf-8") == "private\n"


def test_brain_state_reports_missing_branch_head_dirty_and_fetch_time(root: Path) -> None:
    checkout = make_checkout(root / "notes", "https://github.com/x/notes")
    (checkout / "a.md").write_text("one\n", encoding="utf-8")
    git(checkout, "add", ".")
    git(checkout, "commit", "-q", "-m", "one")
    head = git(checkout, "rev-parse", "HEAD")
    git(checkout, "update-ref", "refs/remotes/origin/main", head)
    git(checkout, "branch", "--set-upstream-to=origin/main", "main")
    link = SharedBrainLink(name="notes", path=str(checkout.resolve()), identity="github.com/x/notes")

    state = sb._brain_state_owned(link, FakeConfig(root))
    assert state["missing"] is False and state["branch"] == "main"
    assert state["head"] == head[:7] and state["head_date"]
    assert state["upstream"] is True and state["dirty"] is False
    assert state["origin_changed"] is False
    assert state["last_update"] is None

    (checkout / "a.md").write_text("edited\n", encoding="utf-8")
    assert sb._brain_state_owned(link, FakeConfig(root))["dirty"] is True

    git(checkout, "remote", "set-url", "origin", "https://github.com/x/elsewhere")
    assert sb._brain_state_owned(link, FakeConfig(root))["origin_changed"] is True

    gone = SharedBrainLink(name="gone", path=str(root / "gone"), identity=link.identity)
    assert sb._brain_state_owned(gone, FakeConfig(root))["missing"] is True


def test_fetched_at_is_a_stat_and_none_without_fetch_head(root: Path, monkeypatch) -> None:
    checkout = root / "fake"
    (checkout / ".git").mkdir(parents=True)
    assert sb.fetched_at(str(checkout)) is None

    def boom(*_a, **_k):
        raise AssertionError("fetched_at must not spawn a process")

    monkeypatch.setattr(subprocess, "run", boom)
    (checkout / ".git" / "FETCH_HEAD").write_text("", encoding="utf-8")
    stamp = sb.fetched_at(str(checkout))
    assert stamp is not None and stamp.endswith("Z")


# --- update_brain case matrix -------------------------------------------------


def _assert_result(result: dict, outcome: str, reason: str) -> None:
    assert result["outcome"] == outcome, result
    assert result["reason"] == reason, result


@pytest.mark.asyncio
async def test_update_row1_missing(root: Path, monkeypatch) -> None:
    calls = record_git(monkeypatch)
    result = await sb.update_brain(link_of(root / "nowhere"), FakeConfig(root))
    _assert_result(result, "failed", "missing")
    assert calls == []


@pytest.mark.asyncio
async def test_update_row2_detached(pair: SimpleNamespace) -> None:
    git(pair.clone, "checkout", "-q", "--detach")
    head = git(pair.clone, "rev-parse", "HEAD")
    _assert_result(await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root)), "skipped", "detached")
    assert git(pair.clone, "rev-parse", "HEAD") == head


@pytest.mark.asyncio
async def test_update_row3_no_upstream(pair: SimpleNamespace) -> None:
    git(pair.clone, "checkout", "-q", "-b", "local-only")
    head = git(pair.clone, "rev-parse", "HEAD")
    _assert_result(await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root)), "skipped", "no_upstream")
    assert git(pair.clone, "rev-parse", "HEAD") == head


@pytest.mark.asyncio
async def test_update_row4_fetch_failed_redacts_and_caps(pair: SimpleNamespace, monkeypatch) -> None:
    async def failing(workspace, *args, timeout=None, env=None):
        if {"ls-remote", "fetch"}.intersection(args):
            return (128, "", "fatal: cannot reach https://user:SECRETVALUE123@host/x " + "y" * 900)
        return await real_run_git(workspace, *args, timeout=timeout, env=env)

    monkeypatch.setattr(sb, "run_git", failing)
    result = await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))
    _assert_result(result, "failed", "fetch_failed")
    assert "SECRETVALUE123" not in result["detail"]
    assert len(result["detail"]) <= sb.MAX_REASON_CHARS


@pytest.mark.asyncio
async def test_update_row5_fetch_timeout(pair: SimpleNamespace, monkeypatch) -> None:
    async def timing_out(workspace, *args, timeout=None, env=None):
        if {"ls-remote", "fetch"}.intersection(args):
            return (-1, "", GIT_TIMEOUT_DETAIL)
        return await real_run_git(workspace, *args, timeout=timeout, env=env)

    monkeypatch.setattr(sb, "run_git", timing_out)
    _assert_result(await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root)), "failed", "timeout")


@pytest.mark.asyncio
@pytest.mark.parametrize("dirty", [False, True])
async def test_update_row6_ahead_or_equal_is_up_to_date(pair: SimpleNamespace, dirty: bool, monkeypatch) -> None:
    (pair.clone / "local.md").write_text("mine\n", encoding="utf-8")
    git(pair.clone, "add", ".")
    git(pair.clone, "commit", "-q", "-m", "local")
    if dirty:
        (pair.clone / "a.md").write_text("uncommitted\n", encoding="utf-8")
    head = git(pair.clone, "rev-parse", "HEAD")
    calls = record_git(monkeypatch)
    _assert_result(await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root)), "up_to_date", "")
    assert any("ls-remote" in args for args in calls) and not any("fetch" in args for args in calls)
    assert git(pair.clone, "rev-parse", "HEAD") == head
    assert (git(pair.clone, "status", "--porcelain") != "") is dirty


@pytest.mark.asyncio
async def test_update_row7_diverged(pair: SimpleNamespace) -> None:
    (pair.clone / "local.md").write_text("mine\n", encoding="utf-8")
    git(pair.clone, "add", ".")
    git(pair.clone, "commit", "-q", "-m", "local")
    push_from_seed(pair, "remote.md")
    head = git(pair.clone, "rev-parse", "HEAD")
    _assert_result(await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root)), "failed", "diverged")
    assert git(pair.clone, "rev-parse", "HEAD") == head


@pytest.mark.asyncio
async def test_update_row8_behind_with_local_changes_is_skipped(pair: SimpleNamespace) -> None:
    remote_head = push_from_seed(pair, "remote.md")
    (pair.clone / "a.md").write_text("edited\n", encoding="utf-8")
    head = git(pair.clone, "rev-parse", "HEAD")
    _assert_result(await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root)), "skipped", "local_changes")
    assert git(pair.clone, "rev-parse", "HEAD") == head
    assert git(pair.clone, "rev-parse", "origin/main") == remote_head
    state = sb._brain_state_owned(link_of(pair.clone), FakeConfig(pair.root))
    assert state["head"] == head[:7]
    assert state["fetched_at"]
    assert state["last_update"]["outcome"] == "skipped"
    assert state["last_update"]["reason"] == "local_changes"
    assert (pair.clone / "a.md").read_text(encoding="utf-8") == "edited\n"


@pytest.mark.asyncio
async def test_update_row9_behind_clean_fast_forwards(pair: SimpleNamespace) -> None:
    new_head = push_from_seed(pair, "remote.md")
    (pair.clone / ".obsidian").mkdir()
    (pair.clone / ".obsidian" / "app.json").write_text("{}", encoding="utf-8")
    (pair.clone / ".DS_Store").write_text("x", encoding="utf-8")
    _assert_result(await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root)), "updated", "")
    assert git(pair.clone, "rev-parse", "HEAD") == new_head
    assert git(pair.clone, "status", "--porcelain", "--untracked-files=no") == ""
    assert (pair.clone / ".obsidian" / "app.json").exists()


@pytest.mark.asyncio
async def test_update_row10_merge_failed_leaves_head(pair: SimpleNamespace) -> None:
    push_from_seed(pair, "collide.md")
    (pair.clone / "collide.md").write_text("untracked local\n", encoding="utf-8")
    head = git(pair.clone, "rev-parse", "HEAD")
    result = await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))
    _assert_result(result, "failed", "merge_failed")
    assert git(pair.clone, "rev-parse", "HEAD") == head
    assert (pair.clone / "collide.md").read_text(encoding="utf-8") == "untracked local\n"


@pytest.mark.asyncio
async def test_fast_forward_preserves_ignored_file_and_head(pair: SimpleNamespace) -> None:
    (pair.clone / ".git" / "info" / "exclude").write_text("local-settings.md\n", encoding="utf-8")
    ignored = pair.clone / "local-settings.md"
    ignored.write_text("keep this local file\n", encoding="utf-8")
    assert git(pair.clone, "status", "--porcelain", "--ignored") == "!! local-settings.md"
    head = git(pair.clone, "rev-parse", "HEAD")
    remote_tip = push_from_seed(pair, "local-settings.md")

    result = await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))

    _assert_result(result, "failed", "merge_failed")
    assert git(pair.clone, "rev-parse", "HEAD") == head
    assert git(pair.clone, "rev-parse", "origin/main") == remote_tip
    assert ignored.read_text(encoding="utf-8") == "keep this local file\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(("settings", "native_active", "reason"), [
    ("worktreeConfig =", False, "origin_changed"),
    ('worktreeConfig = ""', False, "origin_changed"),
    ("worktreeConfig = false", False, "origin_changed"),
    ("worktreeConfig", True, ""),
    ("worktreeConfig = true", True, ""),
    ("worktreeConfig = 2", True, ""),
    ("worktreeConfig = malformed", None, "unsafe_config"),
    ("worktreeConfig = false\n\tworktreeConfig = true", True, "unsafe_config"),
])
async def test_worktree_origin_follows_native_git_activation(
    pair: SimpleNamespace, monkeypatch, settings: str, native_active: bool | None, reason: str,
) -> None:
    git(pair.clone, "config", "--unset", "remote.origin.url")
    metadata = pair.clone / ".git"
    with (metadata / "config").open("a", encoding="utf-8") as stream:
        stream.write(f"\n[extensions]\n\t{settings}\n")
    (metadata / "config.worktree").write_text(
        f'[remote "origin"]\n\turl = {GITHUB_URL}\n', encoding="utf-8",
    )
    native = subprocess.run(
        ["git", "-C", str(pair.clone), "config", "--get", "remote.origin.url"],
        env=sb._reviewed_git_env(pair.clone), capture_output=True, text=True, check=False,
    )
    if native_active is None:
        assert native.returncode > 1
    elif native_active:
        assert native.returncode == 0 and native.stdout.strip() == GITHUB_URL
    else:
        assert native.returncode == 1 and native.stdout == ""
    head = git(pair.seed, "rev-parse", "HEAD")
    tip = push_from_seed(pair, "worktree-origin.md")
    calls = record_git(monkeypatch)
    result = await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))
    if reason:
        assert result["reason"] == reason
        assert not any({"ls-remote", "fetch"}.intersection(args) for args in calls)
        assert not (pair.clone / "worktree-origin.md").exists()
    else:
        _assert_result(result, "updated", "")
        assert git(pair.clone, "rev-parse", "HEAD") == tip
        assert git(pair.clone, "rev-parse", "HEAD^") == head


@pytest.mark.asyncio
async def test_tracking_ref_lock_failure_leaves_head_and_can_retry(pair: SimpleNamespace) -> None:
    config = FakeConfig(pair.root)
    link = link_of(pair.clone)
    head = git(pair.clone, "rev-parse", "HEAD")
    remote_tip = push_from_seed(pair, "new-note.md")
    lock = pair.clone / ".git" / "refs" / "remotes" / "origin" / "main.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    lock.touch()

    try:
        _assert_result(await sb.update_brain(link, config), "failed", "fetch_failed")
        assert git(pair.clone, "rev-parse", "HEAD") == head
        assert git(pair.clone, "rev-parse", "origin/main") == head
        # Objects were already imported, but the tracking ref's compare-and-set failed.
        assert git(pair.clone, "cat-file", "-t", remote_tip) == "commit"
        assert not (pair.clone / ".git" / sb._FETCH_STAMP).exists()
    finally:
        lock.unlink()

    _assert_result(await sb.update_brain(link, config), "updated", "")
    assert git(pair.clone, "rev-parse", "HEAD") == remote_tip
    assert git(pair.clone, "rev-parse", "origin/main") == remote_tip


@pytest.mark.asyncio
@pytest.mark.parametrize("replace_git_dir", [False, True], ids=["worktree", "git-dir"])
@pytest.mark.parametrize("replace_after", ["fetch", "unbundle", "update-ref", "pre_merge"])
async def test_same_origin_and_tip_replacement_cannot_receive_an_offline_write(
    pair: SimpleNamespace, monkeypatch, replace_git_dir: bool, replace_after: str,
) -> None:
    replaced = pair.clone / ".git" if replace_git_dir else pair.clone
    replacement = pair.root / "replacement"
    shutil.copytree(replaced, replacement)
    old_tip = git(pair.clone, "rev-parse", "HEAD")
    push_from_seed(pair, "new-note.md")
    original = sb.run_git
    swapped = False
    upstream_checks = 0

    async def replace_at_seam(workspace, *args, timeout=None, env=None):
        nonlocal swapped, upstream_checks
        if workspace == pair.clone and swapped:
            assert not {"unbundle", "update-ref", "merge"}.intersection(args), args
        result = await original(workspace, *args, timeout=timeout, env=env)
        if workspace == pair.clone and "--symbolic-full-name" in args:
            upstream_checks += 1
        if not swapped and (
            replace_after in args
            or (replace_after == "pre_merge" and upstream_checks == 2)
        ):
            replaced.rename(pair.root / "original")
            replacement.rename(replaced)
            swapped = True
        return result

    monkeypatch.setattr(sb, "run_git", replace_at_seam)
    result = await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))

    assert swapped
    _assert_result(result, "failed", "moved")
    assert git(pair.clone, "remote", "get-url", "origin") == GITHUB_URL
    assert git(pair.clone, "rev-parse", "HEAD") == old_tip
    assert git(pair.clone, "rev-parse", "origin/main") == old_tip
    assert not (pair.clone / ".git" / sb._FETCH_STAMP).exists()


@pytest.mark.asyncio
async def test_update_never_runs_a_rewriting_git_command(pair: SimpleNamespace, monkeypatch) -> None:
    calls = record_git(monkeypatch)
    push_from_seed(pair, "remote.md")
    await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))
    (pair.clone / "a.md").write_text("edited\n", encoding="utf-8")
    push_from_seed(pair, "more.md")
    await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))
    forbidden = {"reset", "rebase", "stash", "checkout", "clean", "push", "--force"}
    assert calls, "the update should have run git"
    for argv in calls:
        assert not forbidden & set(argv), argv


@pytest.mark.asyncio
async def test_update_serializes_per_path(pair: SimpleNamespace, monkeypatch) -> None:
    events: list[str] = []

    async def slow(workspace, *args, timeout=None, env=None):
        events.append(f"start {args[-1]}")
        await asyncio.sleep(0.01)
        events.append(f"end {args[-1]}")
        return (0, "", "")

    monkeypatch.setattr(sb, "run_git", slow)
    await asyncio.gather(sb.update_brain(link_of(pair.clone), FakeConfig(pair.root)), sb.update_brain(link_of(pair.clone), FakeConfig(pair.root)))
    assert [e.split()[0] for e in events] == ["start", "end", "start", "end"]


@pytest.mark.asyncio
async def test_update_loop_updates_each_distinct_path_once(root: Path, monkeypatch) -> None:
    monkeypatch.setattr(sb, "FIRST_UPDATE_DELAY_S", 0)
    monkeypatch.setattr(sb, "UPDATE_INTERVAL_S", 3600)
    seen: list[str] = []

    async def record(link, config=None) -> dict:
        seen.append(link.path)
        return {"outcome": "up_to_date", "reason": "", "detail": "", "at": ""}

    monkeypatch.setattr(sb, "update_brain", record)
    config = FakeConfig(Path("/zz-install"))
    config.workspaces = {
        "a": SimpleNamespace(shared_brains=[SharedBrainLink("x", "/p/one", "h/o/x")]),
        "b": SimpleNamespace(
            shared_brains=[
                SharedBrainLink("x", "/p/one", "h/o/x"),
                SharedBrainLink("y", "/p/two", "h/o/y"),
            ]
        ),
    }
    task = asyncio.create_task(sb.update_loop(config))
    for _ in range(200):
        if len(seen) >= 2:
            break
        await asyncio.sleep(0)
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    assert seen == ["/p/one", "/p/two"]


@pytest.mark.asyncio
async def test_update_loop_caps_each_pass_and_rotates(monkeypatch) -> None:
    monkeypatch.setattr(sb, "FIRST_UPDATE_DELAY_S", 0)
    monkeypatch.setattr(sb, "UPDATE_INTERVAL_S", 0)
    monkeypatch.setattr(sb, "MAX_BRAINS_PER_PASS", 2)
    seen: list[str] = []

    async def record(link, config=None) -> dict:
        seen.append(link.path)
        return {"outcome": "up_to_date", "reason": "", "detail": "", "at": ""}

    monkeypatch.setattr(sb, "update_brain", record)
    links = [SharedBrainLink(f"n{i}", f"/p/{i}", f"h/o/{i}") for i in range(3)]
    config = FakeConfig(Path("/zz-install"))
    config.workspaces = {"a": SimpleNamespace(shared_brains=links)}
    task = asyncio.create_task(sb.update_loop(config))
    for _ in range(500):
        if len(seen) >= 4:
            break
        await asyncio.sleep(0)
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    assert seen[:4] == ["/p/0", "/p/1", "/p/2", "/p/0"]


@pytest.mark.asyncio
async def test_one_failing_brain_does_not_block_the_others(pair: SimpleNamespace, monkeypatch) -> None:
    fine = pair.root / "fine-clone"
    subprocess.run(["git", "clone", "-q", str(pair.origin), str(fine)], check=True)
    git(fine, "remote", "set-url", "origin", GITHUB_URL)
    push_from_seed(pair, "remote.md")  # both clones are now behind

    real = sb.run_git
    attempts = 0

    async def timing_out_first(workspace, *args, timeout=None, env=None):
        nonlocal attempts
        if {"ls-remote", "fetch"}.intersection(args):
            attempts += 1
            if attempts == 1:
                return (-1, "", GIT_TIMEOUT_DETAIL)
        return await real(workspace, *args, timeout=timeout, env=env)

    monkeypatch.setattr(sb, "run_git", timing_out_first)
    counts = await sb._run_pass(FakeConfig(pair.root), [link_of(pair.clone), link_of(fine)])
    assert counts == {"failed": 1, "updated": 1}
    assert git(fine, "rev-parse", "HEAD") == git(pair.seed, "rev-parse", "HEAD")


def test_schedule_update_keeps_a_reference_until_done(monkeypatch) -> None:
    async def quick(link, config=None) -> dict:
        return {"outcome": "up_to_date", "reason": "", "detail": "", "at": ""}

    monkeypatch.setattr(sb, "update_brain", quick)

    async def run() -> None:
        sb.schedule_update(SharedBrainLink("x", "/p/x", "github.com/x/x"), FakeConfig(Path("/p")))
        assert len(sb._pending) == 1
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert len(sb._pending) == 0

    asyncio.run(run())


# --- agent surface and wiring -----------------------------------------------


def test_agent_workspace_list_omits_the_path(root: Path) -> None:
    from ciao.config import CiaoConfig
    from ciao.control_plane import CiaoControlPlane

    config = CiaoConfig.from_env(
        {
            "CIAO_WORKSPACE": str(root),
            "CIAO_RUNTIME_ROOT": str(root / ".runtime"),
            "PWA_AUTH_TOKEN": "t",
        }
    )
    from ciao.config import WorkspaceConfig

    brain_path = str(make_checkout(root / "secret-brain-folder").resolve())
    config.workspaces["linked"] = WorkspaceConfig(
        name="linked",
        vault_root="linked",
        shared_brains=[SharedBrainLink("secretbrain", brain_path, "github.com/x/y")],
    )
    plane = CiaoControlPlane(
        config, project_chat_manager=SimpleNamespace(), schedule_manager=SimpleNamespace()
    )
    result = plane.workspaces_list(SimpleNamespace(workspace="linked"))
    serialized = repr(result)
    assert "shared_brains" not in serialized
    assert brain_path not in serialized and "secretbrain" not in serialized


def test_no_agent_surface_names_the_setting() -> None:
    ciao_dir = Path(sb.__file__).resolve().parent
    for relative in ("agent_cli.py", "control_plane.py", "mcp_server.py"):
        source = (ciao_dir / relative).read_text(encoding="utf-8")
        assert "shared_brains" not in source, relative


# --- runtime re-checks, hardening and link-time refusals ----------------------


@pytest.mark.asyncio
async def test_folder_whose_git_was_removed_under_a_parent_repo_is_not_updated(
    pair: SimpleNamespace, monkeypatch
) -> None:
    """A deleted .git must not let git read a parent repository as the brain."""
    parent = make_checkout(pair.root / "parent")
    (parent / "p.md").write_text("parent\n", encoding="utf-8")
    git(parent, "add", ".")
    git(parent, "commit", "-q", "-m", "parent")
    brain = parent / "brain"
    subprocess.run(["git", "clone", "-q", str(pair.origin), str(brain)], check=True)
    git(brain, "remote", "set-url", "origin", GITHUB_URL)
    shutil.rmtree(brain / ".git")
    parent_head = git(parent, "rev-parse", "HEAD")
    calls = record_git(monkeypatch)

    result = await sb.update_brain(link_of(brain), FakeConfig(pair.root))

    assert result["outcome"] == "failed" and result["reason"] == "not_a_checkout"
    assert not [a for a in calls if {"ls-remote", "fetch", "merge"}.intersection(a)]
    assert git(parent, "rev-parse", "HEAD") == parent_head


@pytest.mark.asyncio
async def test_symlink_swapped_in_after_linking_is_refused(pair: SimpleNamespace, monkeypatch) -> None:
    linked = pair.root / "linked"
    subprocess.run(["git", "clone", "-q", str(pair.origin), str(linked)], check=True)
    stored = str(linked.resolve())
    shutil.move(str(linked), str(pair.root / "moved-away"))
    os.symlink(pair.clone, linked)  # a checkout that lives where a vault could be
    calls = record_git(monkeypatch)

    result = await sb.update_brain(SharedBrainLink(name='notes', path=stored, identity='github.com/x/notes'), FakeConfig(pair.root))

    assert result["reason"] == "moved"
    assert calls == []


@pytest.mark.asyncio
async def test_runtime_refuses_a_folder_that_moved_into_a_vault(pair: SimpleNamespace) -> None:
    vault = pair.root / "vaults" / "alice"
    config = FakeConfig(pair.root, {"alice": vault})
    vault.mkdir(parents=True)
    brain = vault / "notes"
    subprocess.run(["git", "clone", "-q", str(pair.origin), str(brain)], check=True)
    result = await sb.update_brain(link_of(brain), config)
    assert result == {**result, "outcome": "failed", "reason": "outside_install"}


def test_bad_rows_are_dropped_on_load(tmp_path: Path) -> None:
    from ciao.config import shared_brains_from_rows

    good = {"name": "notes", "path": "/away/notes", "identity": "github.com/a/notes"}
    rows = [
        good,
        {"name": "Bad Name", "path": "/away/x", "identity": "github.com/a/x"},
        {"name": "rel", "path": "relative/path", "identity": "github.com/a/rel"},
        {"name": "ctl", "path": "/away/c\n", "identity": "github.com/a/c"},
        {"name": "noid", "path": "/away/n", "identity": ""},
        {"name": "notes", "path": "/away/other", "identity": "github.com/a/other"},
        "not a dict",
    ]
    assert shared_brains_from_rows(rows) == [sb.SharedBrainLink(**good)]


def test_kind_defaults_to_git_and_invalid_kinds_are_dropped() -> None:
    from ciao.config import shared_brains_from_rows

    rows = [
        {"name": "legacy", "path": "/away/legacy", "identity": "github.com/a/legacy"},
        {"name": "folder", "path": "/away/folder", "identity": "folder:/away/folder", "kind": "folder"},
        {"name": "bad", "path": "/away/bad", "identity": "github.com/a/bad", "kind": "svn"},
    ]
    links = shared_brains_from_rows(rows)
    assert [(link.name, link.kind) for link in links] == [("legacy", "git"), ("folder", "folder")]


def test_explicit_non_string_kind_is_not_treated_as_omitted() -> None:
    from ciao.workspaces import _shared_brain_rows

    with pytest.raises(ValueError, match="shared_brains must be a list"):
        _shared_brain_rows([{"path": "/cloud/team", "kind": None}])


def test_folder_kind_and_lifetime_persist_across_config_reload(tmp_path: Path) -> None:
    from ciao.config import CiaoConfig

    env = {
        "CIAO_WORKSPACE": str(tmp_path),
        "CIAO_RUNTIME_ROOT": str(tmp_path / ".runtime"),
        "PWA_AUTH_TOKEN": "test-token",
    }
    config = CiaoConfig.from_env(env)
    workspace = config.workspace(config.primary_workspace())
    workspace.shared_brains = [SharedBrainLink(
        "team", "/cloud/team", "folder:/cloud/team", lifetime_id="same-lifetime", kind="folder"
    )]
    config.persist_workspace_registry()
    reloaded = CiaoConfig.from_env(env)
    (link,) = reloaded.workspace(workspace.name).shared_brains
    assert link.kind == "folder"
    assert link.lifetime_id == "same-lifetime"


def test_folder_link_validation_retention_and_git_free_state(tmp_path: Path, monkeypatch) -> None:
    folder = tmp_path / "cloud folder"
    folder.mkdir()
    config = FakeConfig(tmp_path)
    monkeypatch.setattr(sb, "_git", lambda *_args: pytest.fail("folder links must not invoke git"))
    (link,) = sb.resolve_links(config, "work", [{"path": str(folder), "kind": "folder"}], [])
    assert link.path == str(folder.resolve())
    assert link.identity == f"folder:{folder.resolve()}"
    assert link.kind == "folder"
    assert sb._brain_state_owned(link, config)["problem"] == ""

    (retained,) = sb.resolve_links(config, "work", [{"path": str(folder)}], [link])
    assert retained == link
    with pytest.raises(ValueError, match="unlink and add it again"):
        sb.resolve_links(config, "work", [{"path": str(folder), "kind": "git"}], [link])
    assert sb.resolve_links(config, "work", [], [link]) == []
    monkeypatch.undo()
    make_checkout(folder, "https://github.com/acme/relinked")
    (relinked,) = sb.resolve_links(config, "work", [{"path": str(folder), "kind": "git"}], [])
    assert relinked.kind == "git"
    assert relinked.lifetime_id != link.lifetime_id


@pytest.mark.parametrize("order", [("folder", "git"), ("git", "folder")])
def test_retained_links_recheck_accumulated_names_and_identities(tmp_path: Path, order: tuple[str, str]) -> None:
    folder = tmp_path / "shared"
    folder.mkdir()
    checkout = make_checkout(tmp_path / "checkout", "https://github.com/acme/notes")
    folder_link = SharedBrainLink("notes", str(folder), f"folder:{folder}", kind="folder")
    git_link = SharedBrainLink("notes", str(checkout), "github.com/acme/notes")
    by_kind = {"folder": (folder_link, {"path": str(folder), "kind": "folder"}),
               "git": (git_link, {"path": str(checkout), "kind": "git"})}
    existing = [by_kind[key][0] for key in order]
    rows = [by_kind[key][1] for key in order]
    config = FakeConfig(tmp_path)
    with pytest.raises(ValueError, match="duplicated"):
        sb.resolve_links(config, "work", rows, existing)


@pytest.mark.parametrize("new_first", [False, True])
def test_new_and_retained_links_recheck_duplicate_name_and_identity(tmp_path: Path, new_first: bool) -> None:
    folder = tmp_path / "retained"
    folder.mkdir()
    retained = SharedBrainLink("notes", str(folder), f"folder:{folder}", kind="folder")
    new_path = tmp_path / "other"
    new_path.mkdir()
    new = {"path": str(new_path), "kind": "folder", "name": "notes"}
    entries = [(retained, {"path": str(folder), "kind": "folder"}), (None, new)]
    if new_first:
        entries.reverse()
    config = FakeConfig(tmp_path)
    with pytest.raises(ValueError, match="already used|duplicated"):
        sb.resolve_links(config, "work", [row for _link, row in entries], [retained])


def test_folder_and_git_links_can_coexist(tmp_path: Path, monkeypatch) -> None:
    folder = tmp_path.parent / f"{tmp_path.name}-team-folder"
    folder.mkdir()
    checkout = make_checkout(tmp_path / "git-brain", "https://github.com/acme/git-brain")
    config = FakeConfig(tmp_path)
    links = sb.resolve_links(config, "work", [
        {"path": str(folder), "kind": "folder"},
        {"path": str(checkout), "kind": "git"},
    ], [])
    assert [link.kind for link in links] == ["folder", "git"]


def test_folder_links_reject_missing_protected_and_duplicate_paths(tmp_path: Path) -> None:
    folder = tmp_path.parent / f"{tmp_path.name}-shared"
    folder.mkdir()
    config = FakeConfig(tmp_path)
    config.workspace_root.mkdir(parents=True)
    with pytest.raises(ValueError, match="does not exist"):
        sb.resolve_links(config, "work", [{"path": str(tmp_path / "missing"), "kind": "folder"}], [])
    with pytest.raises(ValueError, match="outside the Ciaobot install"):
        sb.resolve_links(config, "work", [{"path": str(config.workspace_root), "kind": "folder"}], [])
    with pytest.raises(ValueError, match="listed twice"):
        sb.resolve_links(config, "work", [
            {"path": str(folder), "kind": "folder"},
            {"path": str(folder), "kind": "folder"},
        ], [])


def test_folder_link_rejects_a_symlink_into_a_protected_root(tmp_path: Path) -> None:
    config = FakeConfig(tmp_path)
    config.workspace_root.mkdir(parents=True)
    alias = tmp_path / "alias"
    alias.symlink_to(config.workspace_root, target_is_directory=True)
    with pytest.raises(ValueError, match="outside the Ciaobot install"):
        sb.resolve_links(config, "work", [{"path": str(alias), "kind": "folder"}], [])


def test_folder_link_rejects_inaccessible_directory(tmp_path: Path, monkeypatch) -> None:
    folder = tmp_path / "cloud"
    folder.mkdir()
    monkeypatch.setattr(sb.os, "access", lambda *_args: False)
    with pytest.raises(ValueError, match="not accessible"):
        sb.resolve_links(FakeConfig(tmp_path), "work", [{"path": str(folder), "kind": "folder"}], [])


@pytest.mark.asyncio
async def test_folder_link_never_updates_or_enters_git_update_batch(tmp_path: Path, monkeypatch) -> None:
    folder = tmp_path / "folder"
    folder.mkdir()
    link = SharedBrainLink("brain", str(folder), f"folder:{folder}", kind="folder")
    config = FakeConfig(tmp_path)
    config.workspaces = {"work": SimpleNamespace(shared_brains=[link])}
    monkeypatch.setattr(sb, "_git", lambda *_args: pytest.fail("folder status must not invoke git"))
    result = await sb.update_brain(link, config)
    assert result["outcome"] == "skipped" and result["reason"] == "folder"
    assert sb._linked_links(config) == []
    sb.schedule_update(link, config)
    assert sb._lock_key(link.path) not in sb._pending


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "key,value",
    [
        ("filter.lfs.smudge", "cat"),
        ("core.sshCommand", "ssh"),
        ("core.gitProxy", "/bin/true"),
        ("core.fsmonitor", "true"),
        ("credential.helper", "store"),
        ("remote.origin.uploadpack", "/bin/sh"),
        ("include.path", "/tmp/evil"),
        ("includeIf.gitdir:/x/.path", "/tmp/evil"),
    ],
)
async def test_link_refuses_a_checkout_whose_config_runs_programs(
    root: Path, key: str, value: str
) -> None:
    checkout = make_checkout(root / "hostile", "https://github.com/x/hostile")
    git(checkout, "config", key, value)
    with pytest.raises(ValueError, match="can run programs"):
        sb.resolve_links(FakeConfig(root), "work", [{"path": str(checkout), "kind": "git"}], [])


@pytest.mark.asyncio
async def test_fetch_and_merge_run_hardened(pair: SimpleNamespace, monkeypatch) -> None:
    push_from_seed(pair, "remote.md")
    calls: list[tuple[list[str], dict]] = []
    real = sb.run_git

    async def recording(workspace, *args, timeout=None, env=None):
        calls.append((list(args), dict(env or {})))
        return await real(workspace, *args, timeout=timeout, env=env)

    monkeypatch.setattr(sb, "run_git", recording)
    assert (await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root)))["outcome"] == "updated"
    fetch = next(c for c in calls if "fetch" in c[0])
    merge = next(c for c in calls if "merge" in c[0])
    fetch_args, fetch_env = fetch
    assert "ciao-reviewed" in fetch_args and GITHUB_URL not in fetch_args
    assert fetch_env["GIT_CONFIG_VALUE_0"] == GITHUB_URL
    assert fetch_env["GIT_CONFIG_GLOBAL"] == os.devnull and fetch_env["GIT_CONFIG_NOSYSTEM"] == "1"
    assert (fetch_env["GIT_CONFIG_KEY_1"], fetch_env["GIT_CONFIG_VALUE_1"]) == ("http.followRedirects", "false")
    for argv, env in (fetch, merge):
        for pair_ in ("credential.helper=", "maintenance.auto=false", "gc.auto=0"):
            assert pair_ in argv
        assert env["GIT_TERMINAL_PROMPT"] == "0"
        if "fetch" in argv:
            assert env["GIT_SSH_COMMAND"] == f"ssh -F {os.devnull} -o BatchMode=yes"
            assert env["GIT_CEILING_DIRECTORIES"] != str(pair.clone.parent)
        else:
            assert env["GIT_ALLOW_PROTOCOL"] == ""
            assert env["GIT_CEILING_DIRECTORIES"] == str(pair.clone.parent)
        assert env["GIT_ASKPASS"] == ""
        assert "SSH_ASKPASS" not in env


@pytest.mark.asyncio
@pytest.mark.parametrize("restore_settings", [True, False])
async def test_network_fetch_resolves_reviewed_destination_outside_checkout(pair, monkeypatch, restore_settings):
    previous = git(pair.clone, "rev-parse", "HEAD")
    remote_tip = push_from_seed(pair, "approved.md")
    unrelated = pair.root / "unapproved.git"
    subprocess.run(["git", "init", "-q", "--bare", str(unrelated)], check=True)
    rewrite = f"url.{unrelated}.insteadOf"
    original = sb.run_git
    destinations = []

    async def observe(workspace, *args, timeout=None, env=None):
        if not {"ls-remote", "fetch"}.intersection(args):
            return await original(workspace, *args, timeout=timeout, env=env)
        # This setting appears after vetting, at the real transport seam.
        # Trace the upload-pack Git actually starts, with networking disabled.
        git(pair.clone, "config", rewrite, GITHUB_URL)
        try:
            assert git(pair.clone, "remote", "get-url", "origin") == str(unrelated)
            assert workspace != pair.clone
            result = await original(
                workspace, *args, timeout=timeout,
                env={**env, "GIT_TRACE": "1", "GIT_ALLOW_PROTOCOL": "file"},
            )
            assert result[0] == 0, result[2]
            upload = next(line for line in result[2].splitlines() if "run_command:" in line and "upload-pack" in line)
            assert str(pair.origin) in upload and str(unrelated) not in upload
            destinations.append(upload)
            return result
        finally:
            if restore_settings:
                git(pair.clone, "config", "--unset", rewrite)

    monkeypatch.setattr(sb, "run_git", observe)
    result = await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))
    assert len(destinations) == 2
    assert result["outcome"] == ("updated" if restore_settings else "failed")
    assert git(pair.clone, "rev-parse", "HEAD") == (remote_tip if restore_settings else previous)
    assert git(pair.clone, "rev-parse", "origin/main") == (remote_tip if restore_settings else previous)


@pytest.mark.asyncio
@pytest.mark.parametrize("valid_first", [True, False])
@pytest.mark.parametrize("other_origin", [None, "https://github.com/x/Notes"])
async def test_duplicate_checkout_uses_any_current_exact_approval(pair, valid_first, other_origin):
    from ciao.config import shared_brain_row

    config = FakeConfig(pair.root)
    valid = link_of(pair.clone)
    stale = SharedBrainLink(
        "other", valid.path, valid.identity,
        sync_approval=sb._sync_approval(valid.path, other_origin) if other_origin else None,
    )
    registered = [("work", valid), ("personal", stale)]
    if not valid_first:
        registered.reverse()
    config.workspaces = {
        workspace: SimpleNamespace(shared_brains=[link]) for workspace, link in registered
    }
    registry = config.state_path.parent / "workspaces.json"
    registry.parent.mkdir(parents=True)
    registry.write_text(json.dumps([
        {"name": workspace, "shared_brains": [shared_brain_row(link)]}
        for workspace, link in registered
    ]))
    config._workspace_registry_bytes = registry.read_bytes()
    remote_tip = push_from_seed(pair, "approved-by-one.md")
    assert await sb._run_pass(config, sb._linked_links(config)) == {"updated": 1}
    assert git(pair.clone, "rev-parse", "HEAD") == remote_tip


def test_canonical_identity_error_is_redacted() -> None:
    with pytest.raises(ValueError) as exc:
        sb.canonical_identity("https://user:SECRETVALUE123@")
    assert "SECRETVALUE123" not in str(exc.value)


@pytest.mark.asyncio
async def test_resolution_does_not_block_the_event_loop(monkeypatch, tmp_path: Path) -> None:
    from ciao.web import routes_api
    from ciao.config import WorkspaceConfig

    def slow_resolve(config, workspace, raw, existing):
        time.sleep(0.3)  # stands in for several git subprocesses
        return []

    from ciao.config import CiaoConfig

    monkeypatch.setattr(sb, "resolve_links", slow_resolve)
    config = CiaoConfig.from_env(
        {"CIAO_WORKSPACE": str(tmp_path), "CIAO_RUNTIME_ROOT": str(tmp_path / ".runtime"), "PWA_AUTH_TOKEN": "t"}
    )
    existing = WorkspaceConfig(name="work", vault_root="work")
    config.workspaces["work"] = existing
    ticks = 0

    async def ticker() -> None:
        nonlocal ticks
        while True:
            await asyncio.sleep(0.01)
            ticks += 1

    task = asyncio.create_task(ticker())
    await routes_api._workspace_from_request_async(
        {"name": "work", "shared_brains": [{"path": "/x"}]}, config=config, existing=existing
    )
    task.cancel()
    assert ticks >= 5


def test_schedule_update_skips_a_path_already_pending(monkeypatch, tmp_path: Path) -> None:
    started: list[str] = []

    async def slow(link, config=None):
        started.append(link.path)
        await asyncio.sleep(0.05)
        return {"outcome": "up_to_date", "reason": "", "detail": "", "at": ""}

    monkeypatch.setattr(sb, "update_brain", slow)

    async def run() -> None:
        sb.schedule_update(SharedBrainLink("x", str(tmp_path / "x"), "github.com/x/x"), FakeConfig(tmp_path))
        sb.schedule_update(SharedBrainLink("x", str(tmp_path / "x"), "github.com/x/x"), FakeConfig(tmp_path))
        await asyncio.sleep(0.1)

    asyncio.run(run())
    assert len(started) == 1


def test_forget_unlinked_prunes_lock_and_result_entries() -> None:
    sb._locks["/gone"] = asyncio.Lock()
    sb._last_update["/gone"] = {"outcome": "failed"}
    sb._locks["/kept"] = asyncio.Lock()
    sb._last_update["/kept"] = {"outcome": "updated"}
    sb._forget_unlinked({"/kept"})
    assert "/gone" not in sb._locks and "/gone" not in sb._last_update
    assert "/kept" in sb._locks and "/kept" in sb._last_update


# --- second review: worktree scope, tampering after link, GIT_* env, pointers ---


@pytest.mark.parametrize("key,value", [("filter.x.smudge", "cat"), ("core.sshCommand", "ssh")])
def test_link_refuses_worktree_scoped_program_config(root: Path, key: str, value: str) -> None:
    checkout = make_checkout(root / "wt-hostile", "https://github.com/x/wt")
    git(checkout, "config", "extensions.worktreeConfig", "true")
    git(checkout, "config", "--worktree", key, value)
    with pytest.raises(ValueError, match="can run programs"):
        sb.resolve_links(FakeConfig(root), "work", [{"path": str(checkout), "kind": "git"}], [])


@pytest.mark.parametrize(
    "key,value",
    [
        ("core.alternateRefsCommand", "cat"),
        ("gpg.program", "/bin/evil"),
        ("merge.verifySignatures", "true"),
        ("core.pager", "/bin/evil"),
        ("core.editor", "/bin/evil"),
        ("diff.external", "/bin/evil"),
        ("url.file:///tmp/evil.insteadOf", "https://github.com/x/notes"),
        ("url.file:///tmp/evil.pushInsteadOf", "https://github.com/x/notes"),
    ],
)
def test_link_refuses_more_program_and_redirect_keys(root: Path, key: str, value: str) -> None:
    checkout = make_checkout(root / "more-hostile", "https://github.com/x/more")
    git(checkout, "config", key, value)
    with pytest.raises(ValueError, match="can run programs"):
        sb.resolve_links(FakeConfig(root), "work", [{"path": str(checkout), "kind": "git"}], [])


@pytest.mark.asyncio
async def test_update_refuses_config_tampered_after_linking(pair: SimpleNamespace, monkeypatch) -> None:
    push_from_seed(pair, "remote.md")
    git(pair.clone, "config", "core.sshCommand", "/bin/evil")
    calls = record_git(monkeypatch)
    result = await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))
    assert result["outcome"] == "failed" and result["reason"] == "unsafe_config"
    assert not [a for a in calls if {"ls-remote", "fetch", "merge"}.intersection(a)]


@pytest.mark.asyncio
async def test_restored_row_with_hostile_config_is_refused_at_update(
    pair: SimpleNamespace, monkeypatch
) -> None:
    from ciao.config import shared_brains_from_rows

    push_from_seed(pair, "remote.md")
    git(pair.clone, "config", "filter.x.smudge", "cat")
    row = {"name": "notes", "path": str(pair.clone.resolve()), "identity": "github.com/x/notes"}
    (link,) = shared_brains_from_rows([row])
    calls = record_git(monkeypatch)
    result = await sb.update_brain(link, FakeConfig(pair.root))
    assert result["reason"] == "unsafe_config"
    assert not [a for a in calls if {"ls-remote", "fetch", "merge"}.intersection(a)]


def test_brain_state_reports_unsafe_config(pair: SimpleNamespace) -> None:
    git(pair.clone, "config", "core.pager", "/bin/evil")
    link = sb.SharedBrainLink(name="notes", path=str(pair.clone.resolve()), identity="github.com/x/notes")
    assert sb._brain_state_owned(link, FakeConfig(pair.root))["problem"] == "unsafe_config"


@pytest.mark.asyncio
async def test_a_git_checkout_ending_in_space_links_inspects_and_updates(pair: SimpleNamespace) -> None:
    """git prints the path plus a line ending; only the ending is removed."""
    spaced = pair.root / "clone "
    pair.clone.rename(spaced)
    config = FakeConfig(pair.root)
    (link,) = sb.resolve_links(config, "work", [{"path": str(spaced), "kind": "git"}], [])
    assert link.path == str(spaced.resolve())

    state = sb._brain_state_owned(link, config)
    assert state["path"] == str(spaced.resolve())
    assert state["problem"] == ""
    assert state["branch"] == "main"

    new_head = push_from_seed(pair, "spaced.md")
    result = await sb.update_brain(link, config)
    assert result["outcome"] == "updated", result
    assert git(spaced, "rev-parse", "HEAD") == new_head


@pytest.mark.asyncio
async def test_git_dir_pointer_is_refused_at_update_and_link(pair: SimpleNamespace, monkeypatch) -> None:
    worktree = pair.root / "linked-wt"
    git(pair.clone, "worktree", "add", "-q", str(worktree), "-b", "wt-branch")
    assert (worktree / ".git").is_file()
    with pytest.raises(ValueError, match="fresh clone"):
        sb.resolve_links(FakeConfig(pair.root), "work", [{"path": str(worktree), "kind": "git"}], [])
    calls = record_git(monkeypatch)
    result = await sb.update_brain(link_of(worktree), FakeConfig(pair.root))
    assert result["reason"] == "not_a_checkout"
    assert not [a for a in calls if {"ls-remote", "fetch", "merge"}.intersection(a)]


@pytest.mark.asyncio
async def test_engine_git_dir_does_not_redirect_the_update(pair: SimpleNamespace, monkeypatch) -> None:
    other = make_checkout(pair.root / "other-repo")
    (other / "o.md").write_text("o\n", encoding="utf-8")
    git(other, "add", ".")
    git(other, "commit", "-q", "-m", "other")
    other_head = git(other, "rev-parse", "HEAD")
    new_head = push_from_seed(pair, "remote.md")
    monkeypatch.setenv("GIT_DIR", str(other / ".git"))
    monkeypatch.setenv("GIT_WORK_TREE", str(other))
    result = await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))
    assert result["outcome"] == "updated", result
    clean = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}

    def head(path: Path) -> str:
        return subprocess.run(
            ["git", "-C", str(path), "rev-parse", "HEAD"],
            capture_output=True, text=True, env=clean, check=True,
        ).stdout.strip()

    assert head(pair.clone) == new_head
    assert head(other) == other_head


@pytest.mark.asyncio
async def test_forget_unlinked_keeps_a_locked_entry() -> None:
    lock = asyncio.Lock()
    await lock.acquire()
    sb._locks["/running"] = lock
    try:
        sb._forget_unlinked(set())
        assert "/running" in sb._locks
    finally:
        lock.release()
        sb._locks.pop("/running", None)


def test_load_keeps_a_brain_pointing_into_the_install_and_reports_it(tmp_path: Path) -> None:
    from ciao.config import CiaoConfig

    install = tmp_path / "install"
    registry = install / ".runtime"
    registry.mkdir(parents=True)
    inside = {"name": "inside", "path": str(install / "vaultish"), "identity": "github.com/a/i"}
    (registry / "workspaces.json").write_text(
        json.dumps([{"name": "personal", "vault_root": "personal", "shared_brains": [inside]}]),
        encoding="utf-8",
    )
    config = CiaoConfig.from_env(
        {"CIAO_WORKSPACE": str(install), "CIAO_RUNTIME_ROOT": str(registry), "PWA_AUTH_TOKEN": "t"}
    )
    (link,) = config.workspace("personal").shared_brains
    assert link.name == "inside"
    assert sb._brain_state_owned(link, config)["problem"] == "outside_install"
    assert sb._linked_links(config) == []


# --- third review: origin identity at update, scheme allowlist, order, narrow allowlist ---

SCHEME_REFUSED = [
    "ext::sh -c touch% /tmp/pwned",
    "fd::17",
    "file:///tmp/evil.git",
    "foo::bar",
    "http://github.com/x/notes",
    "git://github.com/x/notes",
    "/abs/local/bare.git",
    "https://github.com/x::y",
]


@pytest.mark.parametrize("url", SCHEME_REFUSED)
def test_canonical_identity_refuses_unlisted_schemes(url: str) -> None:
    with pytest.raises(ValueError, match="unsupported remote address|unrecognised remote address"):
        sb.canonical_identity(url)


@pytest.mark.parametrize(
    "url,identity",
    [
        ("https://github.com/acme/notes.git", "github.com/acme/notes"),
        ("ssh://git@github.com/acme/notes", "github.com/acme/notes"),
        ("git@github.com:acme/notes.git", "github.com/acme/notes"),
    ],
)
def test_canonical_identity_accepts_the_three_shapes(url: str, identity: str) -> None:
    assert sb.canonical_identity(url) == identity


@pytest.mark.parametrize("url", SCHEME_REFUSED)
def test_link_refuses_an_unlisted_scheme_origin(root: Path, url: str) -> None:
    checkout = make_checkout(root / "scheme-origin")
    git(checkout, "remote", "add", "origin", url)
    with pytest.raises(ValueError, match="unsupported remote address|unrecognised remote address"):
        sb.resolve_links(FakeConfig(root), "work", [{"path": str(checkout), "kind": "git"}], [])


@pytest.mark.asyncio
@pytest.mark.parametrize("url", SCHEME_REFUSED)
async def test_update_refuses_origin_moved_to_an_unlisted_scheme(
    pair: SimpleNamespace, monkeypatch, url: str
) -> None:
    git(pair.clone, "remote", "set-url", "origin", url)
    calls = record_git(monkeypatch)
    result = await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))
    assert result["reason"] == "origin_changed"
    assert not [a for a in calls if {"ls-remote", "fetch", "merge"}.intersection(a)]


@pytest.mark.asyncio
async def test_update_refuses_origin_pointing_at_another_repository(
    pair: SimpleNamespace, monkeypatch
) -> None:
    git(pair.clone, "remote", "set-url", "origin", "https://github.com/x/elsewhere")
    calls = record_git(monkeypatch)
    result = await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))
    assert result["reason"] == "origin_changed"
    assert not [a for a in calls if {"ls-remote", "fetch", "merge"}.intersection(a)]


@pytest.mark.asyncio
async def test_case_variant_remote_subsection_is_refused_with_no_fetch(
    pair: SimpleNamespace, monkeypatch
) -> None:
    git(pair.clone, "config", "remote.ORIGIN.url", "https://evil/x.git")
    git(pair.clone, "config", "branch.main.remote", "ORIGIN")
    git(pair.clone, "config", "branch.main.merge", "refs/heads/main")
    calls = record_git(monkeypatch)
    result = await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))
    assert result["reason"] == "unsafe_config"
    assert not [a for a in calls if {"ls-remote", "fetch", "merge"}.intersection(a)]
    with pytest.raises(ValueError, match="can run programs"):
        sb.resolve_links(FakeConfig(pair.root), "work", [{"path": str(pair.clone), "kind": "git"}], [])


@pytest.mark.asyncio
async def test_branch_remote_other_than_origin_is_refused(pair: SimpleNamespace, monkeypatch) -> None:
    git(pair.clone, "config", "branch.main.remote", "elsewhere")
    calls = record_git(monkeypatch)
    result = await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))
    assert result["reason"] == "unsafe_config"
    assert not [a for a in calls if {"ls-remote", "fetch", "merge"}.intersection(a)]


@pytest.mark.asyncio
async def test_config_is_vetted_before_any_other_git_command(pair: SimpleNamespace, monkeypatch) -> None:
    events: list[str] = []
    read_config = sb.run_git_sync_bounded
    run = sb.run_git

    def bounded(path, *args, **kwargs):
        assert path == Path("/") and "--no-includes" in args and kwargs["stdin"] is not None
        events.append("config")
        return read_config(path, *args, **kwargs)

    async def command(path, *args, **kwargs):
        events.append("checkout")
        return await run(path, *args, **kwargs)

    monkeypatch.setattr(sb, "run_git_sync_bounded", bounded)
    monkeypatch.setattr(sb, "run_git", command)
    await sb.update_brain(link_of(pair.clone), FakeConfig(pair.root))
    assert events[:2] == ["config", "checkout"]


def test_brain_state_vets_config_before_other_git(pair: SimpleNamespace, monkeypatch) -> None:
    git(pair.clone, "config", "core.sshCommand", "other")
    monkeypatch.setattr(sb, "_git", lambda *_: pytest.fail("checkout command ran before config was vetted"))
    assert sb._brain_state_owned(link_of(pair.clone), FakeConfig(pair.root))["problem"] == "unsafe_config"


def test_hardening_pins_the_protocol_allowlist() -> None:
    hardened = " ".join(sb._HARDEN)
    for flag in ("protocol.allow=never", "protocol.https.allow=always", "protocol.ssh.allow=always"):
        assert flag in hardened


@pytest.mark.parametrize(
    "key,value",
    [
        ("user.name", "Mallory"),
        ("init.defaultBranch", "main"),
        ("pull.rebase", "true"),
        ("branch.main.mergeOptions", "--no-ff"),
        ("remote.origin.fetch", "+refs/*:refs/*"),
        ("extensions.partialClone", "origin"),
        ("core.autocrlf", "true"),
    ],
)
def test_narrowed_allowlist_refuses_newly_dropped_keys(root: Path, key: str, value: str) -> None:
    checkout = make_checkout(root / "narrow", "https://github.com/x/narrow")
    git(checkout, "config", key, value)
    with pytest.raises(ValueError, match="can run programs"):
        sb.resolve_links(FakeConfig(root), "work", [{"path": str(checkout), "kind": "git"}], [])


def test_clone_of_a_local_bare_repo_with_https_origin_still_links(root: Path) -> None:
    origin = root / "bare.git"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(origin)], check=True)
    seed = make_checkout(root / "seed2")
    (seed / "a.md").write_text("a\n", encoding="utf-8")
    git(seed, "add", ".")
    git(seed, "commit", "-q", "-m", "a")
    git(seed, "push", "-q", str(origin), "main")
    clone = root / "clone2"
    subprocess.run(["git", "clone", "-q", str(origin), str(clone)], check=True)
    git(clone, "remote", "set-url", "origin", "https://github.com/acme/notes.git")
    (link,) = sb.resolve_links(FakeConfig(root), "work", [{"path": str(clone), "kind": "git"}], [])
    assert link.identity == "github.com/acme/notes"


@pytest.mark.asyncio
@pytest.mark.parametrize("remove_registry", [False, True])
async def test_queued_git_update_rechecks_registry_after_folder_adoption(tmp_path, monkeypatch, remove_registry):
    from ciao.config import shared_brain_row

    config = FakeConfig(tmp_path)
    checkout = make_checkout((tmp_path / "external").resolve(), GITHUB_URL)
    link = link_of(checkout)
    registry = config.state_path.parent / "workspaces.json"
    registry.parent.mkdir(parents=True)
    registry.write_text(json.dumps([{"name": "work", "shared_brains": [shared_brain_row(link)]}]))
    config._workspace_registry_bytes = registry.read_bytes()
    lock = sb._checkout_lock(str(checkout))
    async def forbidden_git(*_args, **_kwargs):
        pytest.fail("Git ran after checkout ownership changed")

    monkeypatch.setattr(sb, "run_git", forbidden_git)
    monkeypatch.setattr(sb, "_vetted_entries", lambda *_: pytest.fail("Checkout metadata was read"))
    async with lock:
        waiting = asyncio.create_task(sb.update_brain(link, config))
        await asyncio.sleep(0)
        if remove_registry:
            registry.unlink()
        else:
            registry.write_text(json.dumps([{"name": "work", "shared_brains": [
                {"path": str(checkout), "kind": "folder"}
            ]}]))
    assert (await waiting)["reason"] == "registry_changed"


def _child_merge_journal(state_path: str, lifetime: str, barrier) -> None:
    import multiprocessing
    from types import SimpleNamespace

    from ciao import shared_brain

    barrier.wait(timeout=10)
    config = SimpleNamespace(state_path=Path(state_path))
    shared_brain.merge_sharing_revocations(config, {(lifetime, 1)})


@pytest.mark.asyncio
async def test_cancelled_registry_acquisition_is_closed_and_reacquirable(tmp_path) -> None:
    from ciao.workspaces import acquire_workspace_registry

    config = FakeConfig(tmp_path)
    holder = await asyncio.to_thread(acquire_workspace_registry, config, blocking=False)
    task = asyncio.create_task(sb._acquire_registry_claimed(config))
    await asyncio.sleep(0)
    task.cancel()
    await asyncio.sleep(0)
    holder.close()
    with pytest.raises(asyncio.CancelledError):
        await task
    owner = await asyncio.to_thread(acquire_workspace_registry, config, blocking=False)
    owner.close()


def test_link_refuses_a_non_hosted_pushurl(root: Path) -> None:
    checkout = make_checkout(root / "hostile-push", "https://github.com/x/notes")
    git(checkout, "config", "remote.origin.pushurl", "file:///tmp/evil")
    with pytest.raises(ValueError, match="pushurl must be an https, ssh or scp address"):
        sb.resolve_links(FakeConfig(root), "work", [{"path": str(checkout), "kind": "git"}], [])
