"""Explicit one-note publication against a disposable bare remote only."""

import asyncio
import hashlib
import shutil
from dataclasses import replace

import pytest

from ciao import brain_git as bg
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.workspaces import acquire_workspace_registry
from tests.test_shared_brain import GITHUB_URL, git, link_of, pair, push_from_seed, root  # noqa: F401
from tests.test_shared_brain_graph import approved_identity


@pytest.fixture
def brain(pair, monkeypatch):
    runtime = pair.root / "install" / ".runtime"
    runtime.mkdir(parents=True)
    pair.link = replace(link_of(pair.clone), directory_identity=approved_identity(pair.clone), git_push=True)
    pair.config = CiaoConfig(
        pwa_auth_token="test", workspace_root=runtime.parent, vault_root=runtime.parent / "vault",
        state_path=runtime / "state.json", media_root=runtime / "media",
        workspaces={"team": WorkspaceConfig(name="team", vault_root="vault/team", shared_brains=[pair.link])},
    )
    pair.config.persist_workspace_registry()
    pair.calls = []
    run = bg.run_git_bounded

    async def local_only(folder, *args, env, **kwargs):
        if env["GIT_ALLOW_PROTOCOL"]:
            assert folder != pair.clone and env["GIT_CONFIG_VALUE_0"] == GITHUB_URL
            assert env["GIT_CONFIG_GLOBAL"] == "/dev/null"
            assert env["GIT_CONFIG_VALUE_1"] == "false"
            assert not any(arg.startswith(("--force", "+")) for arg in args)
            pair.calls.append("push" if "push" in args else "fetch")
        return await run(folder, *args, env={**env, "GIT_ALLOW_PROTOCOL": "file"}, **kwargs)

    monkeypatch.setattr(bg, "run_git_bounded", local_only)
    (pair.clone / "a.md").write_text("edit\n")
    return pair


async def publish(b, path="a.md", *, callback=lambda: None, digest=None):
    return await bg.sync_note(
        b.config, b.link, path, before_push=callback,
        expected_sha256=digest or hashlib.sha256((b.clone / path).read_bytes()).hexdigest(),
    )


@pytest.mark.asyncio
async def test_only_selected_bytes_and_no_checkout_hooks(brain):
    b = brain
    hook = b.clone / ".git/hooks/pre-push"
    hook.write_text("#!/bin/sh\ntouch ran\nexit 1\n")
    hook.chmod(0o755)
    (b.clone / "private.md").write_text("unrelated")
    git(b.clone, "add", "private.md")
    path = "new [1].md"
    (b.clone / path).write_text("publish me\n")
    parent = push_from_seed(b, "other.md")
    status = git(b.clone, "status", "--porcelain")
    loop = asyncio.get_running_loop()

    def guard():
        assert asyncio.get_running_loop() is loop
        acquire_workspace_registry(b.config, blocking=False).close()
        b.calls.append("guard")

    assert "Pushed" in await publish(b, path, callback=guard)
    assert b.calls == ["fetch", "guard", "push"]
    assert git(b.origin, "rev-parse", "HEAD^") == parent
    assert git(b.origin, "diff", "--name-only", "HEAD^", "HEAD") == path
    assert git(b.origin, "show", f"HEAD:{path}") == "publish me"
    assert git(b.clone, "status", "--porcelain") == status
    assert "already present" in await publish(b, path)
    assert b.calls.count("push") == 1


@pytest.mark.asyncio
async def test_consecutive_publish_updates_refs_and_index(brain):
    b = brain
    for path in ("a.md", "new note.md", "a.md"):
        (b.clone / path).write_text(f"edit {len(b.calls)}\n")
        result = await publish(b, path)
        assert "Local checkout synchronized" in result, result
        tip = git(b.origin, "rev-parse", "HEAD")
        assert git(b.clone, "rev-parse", "HEAD") == git(b.clone, "rev-parse", "@{u}") == tip
        assert git(b.clone, "status", "--porcelain") == ""
    assert b.calls.count("push") == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["edit", "stage", "untracked", "branch", "lock", "config"])
async def test_concurrent_local_change_after_push(brain, monkeypatch, change):
    b = brain
    old = git(b.clone, "rev-parse", "HEAD")
    run = bg._git

    async def mutate(folder, *args, **kwargs):
        result = await run(folder, *args, **kwargs)
        if args[0] == "push":
            if change == "edit":
                (b.clone / "a.md").write_text("next edit\n")
            elif change in ("stage", "untracked"):
                (b.clone / "mine.md").write_text("private\n")
                if change == "stage":
                    git(b.clone, "add", "mine.md")
            elif change == "branch":
                git(b.clone, "switch", "-c", "other")
            elif change == "lock":
                (b.clone / ".git/index.lock").write_text("owner")
            else:
                git(b.clone, "config", "core.fsmonitor", "false")
        return result

    monkeypatch.setattr(bg, "_git", mutate)
    result = await publish(b)
    assert f"Pushed {git(b.origin, 'rev-parse', 'HEAD')}" in result
    assert "Local reconciliation required" in result and "Do not push again" in result
    assert git(b.clone, "rev-parse", "HEAD") == old
    assert git(b.origin, "show", "HEAD:a.md") == "edit"
    assert (b.clone / "a.md").read_text() == ("next edit\n" if change == "edit" else "edit\n")
    if change == "stage":
        assert git(b.clone, "show", ":mine.md") == "private"
    if change == "lock":
        assert (b.clone / ".git/index.lock").read_text() == "owner"
    else:
        assert not (b.clone / ".git/index.lock").exists()


@pytest.mark.asyncio
async def test_nonoverlap_and_conflict(brain):
    b = brain
    initial = "first\nmiddle\nlast\n"
    (b.seed / "a.md").write_text(initial)
    git(b.seed, "commit", "-am", "base")
    git(b.seed, "push")
    git(b.clone, "fetch", str(b.origin), "main")
    git(b.clone, "reset", "--hard", "FETCH_HEAD")
    (b.clone / "a.md").write_text(initial.replace("first", "local"))
    (b.seed / "a.md").write_text(initial.replace("last", "remote"))
    git(b.seed, "commit", "-am", "remote")
    git(b.seed, "push")
    assert "Merged" in await publish(b)
    assert git(b.origin, "show", "HEAD:a.md") == "local\nmiddle\nremote"
    (b.clone / "a.md").write_text("conflict\nmiddle\nlast\n")
    with pytest.raises(bg.BrainGitConflict, match="Human review"):
        await publish(b)
    assert b.calls.count("push") == 1


@pytest.mark.asyncio
async def test_guard_and_push_race(brain):
    def cancel():
        raise RuntimeError("turn expired")

    with pytest.raises(RuntimeError, match="turn expired"):
        await publish(brain, callback=cancel)
    assert brain.calls == ["fetch"]
    def race():
        push_from_seed(brain, "race.md")

    with pytest.raises(ValueError, match="not confirmed"):
        await publish(brain, callback=race)
    assert git(brain.origin, "show", "HEAD:a.md") == "one"
    assert git(brain.origin, "show", "HEAD:race.md") == "race.md"


@pytest.mark.asyncio
@pytest.mark.parametrize("problem", [
    "disabled", "approval", "permission", "stale", "origin", "pushurl", "unsafe", "registry",
    "symlink", "hardlink", "ignored", "staged", "credentials", "lifetime", "pin", "merge",
])
async def test_refuse_before_network(brain, problem):
    b = brain
    note = b.clone / "a.md"
    if problem == "disabled":
        b.link = replace(b.link, enabled=False)
    elif problem == "approval":
        b.link = replace(b.link, sync_approval=None)
    elif problem == "permission":
        b.link = replace(b.link, git_push=False)
    elif problem == "origin":
        git(b.clone, "remote", "set-url", "origin", GITHUB_URL + ".git")
    elif problem == "pushurl":
        git(b.clone, "config", "remote.origin.pushurl", GITHUB_URL + ".git")
    elif problem == "unsafe":
        git(b.clone, "config", "core.sshCommand", "false")
    elif problem == "registry":
        (b.config.state_path.parent / "workspaces.json").write_text("[]")
    elif problem in ("symlink", "hardlink"):
        note.unlink()
        (note.symlink_to if problem == "symlink" else note.hardlink_to)(b.seed / "a.md")
    elif problem == "ignored":
        note = b.clone / "secret.md"
        note.write_text("ignored")
        (b.clone / ".gitignore").write_text("secret.md\n")
    elif problem == "staged":
        git(b.clone, "add", "a.md")
    elif problem == "credentials":
        note.write_text("sk-" + "A" * 44)
    elif problem == "lifetime":
        b.link = replace(b.link, lifetime_id="stale")
    elif problem == "pin":
        b.clone.rename(b.root / "old")
        shutil.copytree(b.root / "old", b.clone)
    elif problem == "merge":
        (b.clone / ".git/MERGE_HEAD").write_text(git(b.clone, "rev-parse", "HEAD"))
    with pytest.raises(ValueError):
        await publish(b, note.name, digest="0" * 64 if problem == "stale" else None)
    assert not b.calls


@pytest.mark.asyncio
async def test_local_commits_refused(brain):
    git(brain.clone, "commit", "--allow-empty", "-m", "private")
    with pytest.raises(bg.BrainLocalCommits, match="not on the remote. Human review"):
        await publish(brain)
    assert brain.calls == ["fetch"]


@pytest.mark.asyncio
@pytest.mark.parametrize("value", [
    "password: example123", "Authorization: Bearer example123", "Bearer example123",
    "[docs](https://user:example123@example.invalid/notes)", "https://example123@example.invalid/",
])
async def test_refuse_credentials_before_transport(brain, value):
    (brain.clone / "a.md").write_text("ordinary\n" * 5000 + value + "\n")
    with pytest.raises(ValueError, match="credentials") as error:
        await publish(brain)
    assert "example123" not in str(error.value)
    assert brain.calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("value", [
    "password=example123", "Bearer example123", "https://user:example123@example.invalid/",
])
async def test_refuse_credentials_in_merged_bytes(brain, value):
    b = brain
    # Both sides insert at opposite ends of the seed note.
    (b.clone / "a.md").write_text("local\none\n")
    (b.seed / "a.md").write_text(f"one\n{value}\n")
    git(b.seed, "commit", "-am", "upstream edit")
    git(b.seed, "push")
    with pytest.raises(ValueError, match="credentials") as error:
        await publish(b, callback=lambda: pytest.fail("reached push guard"))
    assert "example123" not in str(error.value)
    assert b.calls == ["fetch"]
    assert git(b.origin, "show", "HEAD:a.md") == f"one\n{value}"


@pytest.mark.asyncio
@pytest.mark.parametrize("scanner", ["redact_text", "scan_file_for_secrets"])
async def test_inspection_errors_fail_closed(brain, monkeypatch, scanner):
    def fail(_):
        raise OSError("sensitive data")

    monkeypatch.setattr(bg, scanner, fail)
    with pytest.raises(ValueError, match="Could not inspect") as error:
        await publish(brain)
    assert "sensitive" not in str(error.value)
    assert not brain.calls


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["note", "origin", "registry"])
async def test_revalidate_after_fetch(brain, monkeypatch, change):
    prepare = bg._prepare

    async def mutate(*args):
        result = await prepare(*args)
        if change == "note":
            (brain.clone / "a.md").write_text("new edit")
        elif change == "origin":
            git(brain.clone, "remote", "set-url", "origin", GITHUB_URL + ".git")
        else:
            (brain.config.state_path.parent / "workspaces.json").write_text("[]")
        return result

    monkeypatch.setattr(bg, "_prepare", mutate)
    with pytest.raises(ValueError, match="changed"):
        await publish(brain, callback=lambda: pytest.fail("reached push guard"))
    assert brain.calls == ["fetch"]
