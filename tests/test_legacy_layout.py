"""Offline layout tests use only disposable installations."""

import json
import os
import subprocess
from pathlib import Path

import pytest

from ciao import legacy_layout as layout
from ciao.config import read_rooting_receipt


def put(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(value if isinstance(value, str) else json.dumps(value), encoding="utf-8")


def snapshot(root: Path) -> dict[Path, bytes | None]:
    return {p: p.read_bytes() if p.is_file() else None for p in root.rglob("*")}


def test_refused_ignored_chats_and_workspace_assets(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path
    runtime = root / ".runtime"
    vault = root / "memory-vault"
    marker = runtime / "migration/workspace-rooting.json"
    put(marker, {"status": "refused", "refusals": ["git mv failed for memory-vault/Logs"]})
    put(runtime / "workspaces.json", [
        {"name": "work", "vault_root": "memory-vault/work", "unknown": [1]},
        {"name": "personal", "vault_root": "personal"},
    ])
    for name in ("work", "personal"):
        put(vault / name / "People/A.md", name)
    put(root / ".gitignore", "**/Logs/\n")
    put(root / ".git/index", "unchanged")
    for i in range(45):
        put(vault / f"Logs/Chats/chat-{i}/transcript.md", str(i))
    put(vault / ".obsidian/workspace.json", {"layout": 1})
    (vault / "Templates").mkdir()
    put(vault / "MEMORY.md", "aggregate")
    put(vault / ".DS_Store", "finder")
    put(root / "skills/custom/SKILL.md", "custom")
    put(root / "commands/custom.md", "command")
    put(root / "subagents/example.md", "agent")
    put(root / ".mcp.json", {"private": True})
    guide = "shared\n<!-- ciao:memory:start cap=3000 -->\nprivate\n<!-- ciao:memory:end -->\n"
    put(root / "CLAUDE.md", guide)
    (root / "AGENTS.md").symlink_to("CLAUDE.md")
    prompt = "See memory-vault/work/A and memory-vault/Logs. https://x/memory-vault/work memory-vault/worker"
    put(runtime / "schedules.json", {"other": 42, "schedules": [
        {"schedule_id": "a", "prompt": prompt, "extra": True},
        {"schedule_id": "b", "prompt": prompt, "scope": "system"},
    ]})
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **kw: pytest.fail("no subprocess"))
    before = snapshot(root)
    layout.validate(root, runtime)
    assert snapshot(root) == before
    layout.migrate(root, runtime)
    assert not vault.exists()
    assert (root / ".git/index").read_text() == "unchanged"
    assert len(list((root / "Logs/Chats").glob("*/transcript.md"))) == 45
    for i in range(45):
        assert (root / f"Logs/Chats/chat-{i}/transcript.md").read_text() == str(i)
    assert (root / "templates-src").is_dir()
    assert (root / ".obsidian/workspace.json").is_file()
    assert (runtime / "migration/reroot-regenerated/MEMORY.md").read_text() == "aggregate"
    for name in ("work", "personal"):
        assert (root / name / "memory-vault/People/A.md").read_text() == name
    assert (root / "personal/AGENTS.md").read_text() == guide
    secondary = (root / "work/AGENTS.md").read_text()
    assert secondary.startswith("shared\n") and "private" not in secondary
    assert "ciao:memory:start" in secondary and "ciao:profile:start" in secondary
    for asset in ("skills/custom/SKILL.md", "commands/custom.md", "subagents/example.md", ".mcp.json"):
        assert (root / "personal" / asset).is_file()
        assert not (root / "work" / asset).exists()
    assert json.loads((runtime / "workspaces.json").read_text())[0] == {
        "name": "work", "vault_root": "work/memory-vault", "unknown": [1],
    }
    schedules = json.loads((runtime / "schedules.json").read_text())
    assert schedules["other"] == 42
    user, system = schedules["schedules"]
    assert user["extra"] and user["prompt"] == "See work/memory-vault/A and Logs. https://x/memory-vault/work memory-vault/worker"
    assert system["prompt"] == prompt
    receipt = read_rooting_receipt(runtime)
    assert receipt and {"source": "memory-vault/work", "destination": "work/memory-vault"} in receipt["applied"]
    after = snapshot(root)
    layout.validate(root, runtime)
    layout.migrate(root, runtime)
    assert snapshot(root) == after


@pytest.mark.parametrize("nested", [True, False])
def test_pre_registry_install(tmp_path: Path, nested: bool) -> None:
    vault = tmp_path / "memory-vault"
    runtime = tmp_path / ".runtime"
    put((vault / "personal" if nested else vault) / "People/A.md", "note")
    put(vault / "Logs/Chats/a.md", "log")
    layout.validate(tmp_path, runtime)
    assert not runtime.exists()
    layout.migrate(tmp_path, runtime)
    assert (tmp_path / "personal/memory-vault/People/A.md").read_text() == "note"
    assert (tmp_path / "Logs/Chats/a.md").read_text() == "log"
    assert json.loads((runtime / "workspaces.json").read_text()) == [
        {"name": "personal", "vault_root": "personal/memory-vault"}
    ]


def test_adopted_install_keeps_notes(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    put(runtime / "workspaces.json", {"mine": {"vault_root": "."}})
    put(tmp_path / "People/A.md", "note")
    put(tmp_path / "AGENTS.md", "guide")
    layout.migrate(tmp_path, runtime)
    assert (tmp_path / "People/A.md").read_text() == "note"
    assert (tmp_path / "mine/AGENTS.md").read_text() == "guide"


def test_schedule_prose_and_absolute_paths(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    put(tmp_path / "memory-vault/personal/People/A.md", "note")
    put(tmp_path / "skills/abc/SKILL.md", "skill")
    path = runtime / "schedules.json"
    put(path, {"schedules": [{
        "schedule_id": "a",
        "prompt": f"Review skills in skills/abc and {tmp_path}/memory-vault/personal/People",
    }]})
    layout.migrate(tmp_path, runtime)
    assert json.loads(path.read_text())["schedules"][0]["prompt"] == (
        f"Review skills in personal/skills/abc and {tmp_path}/personal/memory-vault/People"
    )


@pytest.mark.parametrize("rows", [
    [{"name": "../other"}],
    [{"name": "personal"}, {"name": "Personal"}],
    [{"name": "personal", "vault_root": "/other/notes"}],
    [{"name": "Logs"}],
    [{"name": "personal", "vault_root": "memory-vault/work"}],
])
def test_bad_registry(tmp_path: Path, rows: list[dict[str, str]]) -> None:
    runtime = tmp_path / ".runtime"
    put(runtime / "workspaces.json", rows)
    put(tmp_path / "memory-vault/personal/People/A.md", "note")
    before = snapshot(tmp_path)
    with pytest.raises(ValueError):
        layout.migrate(tmp_path, runtime)
    assert snapshot(tmp_path) == before


def test_mixed_flat_and_nested_cannot_be_assigned(tmp_path: Path) -> None:
    put(tmp_path / "memory-vault/People/A.md", "note")
    put(tmp_path / "memory-vault/client/People/A.md", "other")
    put(tmp_path / ".runtime/workspaces.json", [{"name": "personal"}])
    with pytest.raises(ValueError):
        layout.validate(tmp_path, tmp_path / ".runtime")


@pytest.mark.parametrize("receipt", [True, False])
def test_per_root_untouched(tmp_path: Path, receipt: bool) -> None:
    runtime = tmp_path / ".runtime"
    put(runtime / "workspaces.json", [{"name": "mine", "vault_root": "mine/memory-vault"}])
    put(tmp_path / "mine/memory-vault/People/A.md", "note")
    put(tmp_path / "mine/Logs/Chats/a.md", "log")
    if receipt:
        put(runtime / "migration/workspace-rooting.json", {"status": "migrated"})
    before = snapshot(tmp_path)
    layout.validate(tmp_path, runtime)
    layout.migrate(tmp_path, runtime)
    assert snapshot(tmp_path) == before


@pytest.mark.parametrize("bad", [
    "memory-vault/unclassified", "personal/AGENTS.md", "Logs/existing",
    ".runtime/migration/workspace-rooting.json", ".runtime/schedules.json",
])
def test_ambiguous_inputs_never_mutate(tmp_path: Path, bad: str) -> None:
    runtime = tmp_path / ".runtime"
    put(tmp_path / "memory-vault/personal/People/A.md", "note")
    put(tmp_path / "memory-vault/Logs/Chats/a.md", "log")
    put(tmp_path / bad, "private")
    before = snapshot(tmp_path)
    for run in (layout.validate, layout.migrate):
        with pytest.raises(ValueError) as exc:
            run(tmp_path, runtime)
        assert "private" not in str(exc.value)
        assert snapshot(tmp_path) == before


@pytest.mark.parametrize("path", [
    ".runtime", ".runtime/migration", ".runtime/workspaces.json", "personal",
    "memory-vault/personal/People/link", "skills", "AGENTS.md", "Logs",
])
def test_no_symlink_traversal(tmp_path: Path, path: str) -> None:
    root = tmp_path / "install"
    put(root / "memory-vault/personal/People/A.md", "note")
    put(root / "memory-vault/Logs/Chats/a.md", "log")
    link = root / path
    link.parent.mkdir(parents=True, exist_ok=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    link.symlink_to(outside)
    with pytest.raises(ValueError):
        layout.migrate(root, root / ".runtime")
    assert not list(outside.iterdir())
    assert (root / "memory-vault/personal/People/A.md").is_file()


def test_failure_cannot_publish_success(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    runtime = tmp_path / ".runtime"
    marker = runtime / "migration/workspace-rooting.json"
    put(marker, {"status": "refused"})
    put(tmp_path / "memory-vault/personal/People/A.md", "note")
    monkeypatch.setattr(os, "rename", lambda src, dst, **kw: os.mkdir(dst, dir_fd=kw["dst_dir_fd"]))
    with pytest.raises(ValueError, match="verify"):
        layout.migrate(tmp_path, runtime)
    assert json.loads(marker.read_text()) == {"status": "refused"}


@pytest.mark.parametrize("issue", [
    "shared", "missing", "overlap", "wrong-owner", "name", "receipt", "registry", "symlink",
])
def test_stale_completed_layout_rejected(tmp_path: Path, issue: str) -> None:
    runtime = tmp_path / ".runtime"
    names = ["personal", "work"]
    rows = [{"name": n, "vault_root": f"{n}/memory-vault"} for n in names]
    for n in names:
        (tmp_path / n / "memory-vault").mkdir(parents=True)
    if issue == "shared":
        put(tmp_path / "memory-vault/work/People/a.md", "missed")
    if issue == "missing":
        (tmp_path / "work/memory-vault").rmdir()
    if issue == "overlap":
        for i, n in enumerate(names):
            (tmp_path / n / "memory-vault").rmdir()
            rows[i]["vault_root"] = "notes/adopted" + ("/sub" if i else "")
        (tmp_path / "notes/adopted/sub").mkdir(parents=True)
    if issue == "wrong-owner":
        rows[1]["vault_root"] = "personal/memory-vault"
    if issue == "name":
        rows[1]["name"] = "unacceptable name"
    if issue == "symlink":
        (tmp_path / "work/memory-vault").rmdir()
        (tmp_path / "work/memory-vault").symlink_to(tmp_path / "personal/memory-vault")
    if issue != "registry":
        put(runtime / "workspaces.json", rows)
    put(runtime / "migration/workspace-rooting.json", {
        "status": "migrated", "workspaces": "invalid" if issue == "receipt" else names,
    })
    before = snapshot(tmp_path)
    for run in (layout.validate, layout.migrate):
        with pytest.raises(ValueError):
            run(tmp_path, runtime)
        assert snapshot(tmp_path) == before


@pytest.mark.parametrize("change", ["added", "renamed", "archived", "reordered"])
def test_historical_workspace_list_is_not_the_registry(tmp_path: Path, change: str) -> None:
    runtime = tmp_path / ".runtime"
    initial = ["personal"] if change == "added" else ["personal", "office"]
    current = {
        "added": ["personal", "office"],
        "renamed": ["personal", "studio"],
        "archived": ["personal"],
        "reordered": ["office", "personal"],
    }[change]
    put(runtime / "migration/workspace-rooting.json", {
        "status": "migrated", "workspaces": initial, "born_per_root": change == "added",
        "applied": [] if change == "added" else [
            {"source": f"memory-vault/{n}", "destination": f"{n}/memory-vault"} for n in initial
        ],
    })
    put(runtime / "workspaces.json", [{"name": n, "vault_root": f"{n}/memory-vault"} for n in current])
    for n in current:
        (tmp_path / n / "memory-vault").mkdir(parents=True)
    before = snapshot(tmp_path)
    layout.validate(tmp_path, runtime)
    layout.migrate(tmp_path, runtime)
    assert snapshot(tmp_path) == before
    # Current workspaces must have destinations even without a historical move.
    (tmp_path / current[-1] / "memory-vault").rmdir()
    with pytest.raises(ValueError):
        layout.validate(tmp_path, runtime)


def test_110_pruned_empty_workspace_needs_positive_evidence(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    marker = runtime / "migration/workspace-rooting.json"
    put(runtime / "workspaces.json", [{"name": "work", "vault_root": "work/memory-vault"}])
    put(tmp_path / "work/AGENTS.md", "seeded guide")
    receipt = {
        "status": "migrated", "workspaces": ["work"], "applied": [],
        "pruned_empty": ["memory-vault/Templates", "memory-vault/work"],
    }
    put(marker, receipt)
    before = snapshot(tmp_path)
    layout.validate(tmp_path, runtime)
    layout.migrate(tmp_path, runtime)
    assert snapshot(tmp_path) == before
    for changed in (
        {"pruned_empty": ["memory-vault/Templates"]},
        {"workspaces": ["previous"]},
        {"applied": [{"source": "memory-vault/work", "destination": "work/memory-vault"}]},
    ):
        put(marker, {**receipt, **changed})
        with pytest.raises(ValueError):
            layout.validate(tmp_path, runtime)
    put(marker, receipt)
    (tmp_path / "work").rename(tmp_path / "missing")
    with pytest.raises(ValueError):
        layout.validate(tmp_path, runtime)


def test_active_move_must_identify_its_own_destination(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    put(runtime / "workspaces.json", [{"name": "work", "vault_root": "work/memory-vault"}])
    (tmp_path / "work/memory-vault").mkdir(parents=True)
    put(runtime / "migration/workspace-rooting.json", {
        "status": "migrated", "workspaces": ["work", "archived"],
        "applied": [{"source": "memory-vault/work", "destination": "archived/memory-vault"}],
    })
    with pytest.raises(ValueError):
        layout.validate(tmp_path, runtime)


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("owner,alias", [
    ("notes/adopted", "Notes/adopted"),
    ("notes/Café", "notes/Cafe\u0301"),
    ("work", "Work"),
    ("Logs", "logs"),
    ("skills", "SKILLS"),
    ("personal/commands", "personal/Commands"),
    ("templates-src", "TEMPLATES-SRC"),
])
def test_adopted_vault_cannot_hide_under_alias(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, owner: str, alias: str, reverse: bool,
) -> None:
    runtime = tmp_path / ".runtime"
    for name in ("personal", "work"):
        (tmp_path / name).mkdir()
    (tmp_path / owner / "sub").mkdir(parents=True)
    other = owner if owner.startswith("notes/") else "notes/other"
    (tmp_path / other).mkdir(parents=True, exist_ok=True)
    rows = [{"name": "personal", "vault_root": f"{alias}/sub"},
            {"name": "work", "vault_root": other}]
    put(runtime / "workspaces.json", rows[::-1] if reverse else rows)
    put(runtime / "migration/workspace-rooting.json", {"status": "migrated"})

    # Use the real directory aliases on default APFS. On case-sensitive or
    # normalization-sensitive filesystems emulate only the OS lookup, leaving
    # the registry paths distinct and the directory identities real.
    if not (tmp_path / alias).exists():
        original = layout._stat
        aliases = dict(zip(Path(alias).parts, Path(owner).parts, strict=True))

        def lookup(path: Path) -> os.stat_result:
            if path.is_relative_to(tmp_path):
                parts = path.relative_to(tmp_path).parts
                path = tmp_path.joinpath(*(aliases.get(part, part) for part in parts))
            return original(path)

        monkeypatch.setattr(layout, "_stat", lookup)
    before = snapshot(tmp_path)
    for run in (layout.validate, layout.migrate):
        with pytest.raises(ValueError):
            run(tmp_path, runtime)
    assert snapshot(tmp_path) == before


def test_adopted_siblings_can_share_a_parent(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    rows = []
    for name in ("personal", "work"):
        (tmp_path / name).mkdir()
        (tmp_path / "notes" / name).mkdir(parents=True)
        rows.append({"name": name, "vault_root": f"notes/{name}"})
    put(runtime / "workspaces.json", rows)
    put(runtime / "migration/workspace-rooting.json", {"status": "migrated"})
    before = snapshot(tmp_path)
    layout.validate(tmp_path, runtime)
    layout.migrate(tmp_path, runtime)
    assert snapshot(tmp_path) == before


def test_rechecks_destinations_before_receipt(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    runtime = tmp_path / ".runtime"
    put(tmp_path / "memory-vault/personal/People/A.md", "note")
    original = layout._write

    def remove_vault(path: Path, contents: bytes) -> None:
        original(path, contents)
        if path.name == "workspaces.json":
            (tmp_path / "personal/memory-vault").rename(tmp_path / "elsewhere")

    monkeypatch.setattr(layout, "_write", remove_vault)
    with pytest.raises(ValueError):
        layout.migrate(tmp_path, runtime)
    assert read_rooting_receipt(runtime) is None


@pytest.mark.parametrize("operation", ["rename", "replace"])
def test_parent_swap_cannot_redirect_writes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operation: str,
) -> None:
    root = tmp_path / "install"
    runtime = root / ".runtime"
    outside = tmp_path / "outside"
    outside.mkdir()
    put(root / "memory-vault/personal/People/A.md", "note")
    put(runtime / "workspaces.json", [{"name": "personal"}])
    parent = root / "personal" if operation == "rename" else runtime
    original = getattr(os, operation)
    rename = os.rename
    swapped = False

    def swap(src: str, dst: str, **kwargs: int) -> None:
        nonlocal swapped
        if not swapped:
            assert "src_dir_fd" in kwargs and "dst_dir_fd" in kwargs
            rename(parent, tmp_path / "detached")
            parent.symlink_to(outside)
            swapped = True
        original(src, dst, **kwargs)

    monkeypatch.setattr(os, operation, swap)
    with pytest.raises(ValueError):
        layout.migrate(root, runtime)
    assert swapped and not list(outside.iterdir())
    assert not list(tmp_path.rglob("workspace-rooting.json"))


def test_refresh_only_open_sessions_preserves_provider_history(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    put(tmp_path / "memory-vault/personal/People/A.md", "note")
    store = runtime / "web_projects.json"
    chat = {"session_id": "s", "provider": "claude", "model": "opus", "thinking_level": "high",
            "previous_session_ids": ["before"], "future": {"keep": True}}
    chats = {
        "open": chat, "archived": {**chat, "archived": True},
        "pending": {**chat, "handover_context_pending": True},
        "new": {"session_id": ""},
        "prior": {**chat, "handover_messages": [{"sent_context": "old"}], "context_digest": "stale"},
    }
    put(store, {"chats": chats, "other": True})
    layout.migrate(tmp_path, runtime)
    assert json.loads(store.read_text()) == {
        "other": True,
        "chats": {
            **chats, "open": {**chat, "handover_context_pending": True},
            "prior": {**chats["prior"], "context_digest": "", "context_session_id": ""},
        },
    }
    before = snapshot(tmp_path)
    layout.migrate(tmp_path, runtime)
    assert snapshot(tmp_path) == before


def test_secondary_keeps_only_own_legacy_proposals(tmp_path: Path) -> None:
    runtime = tmp_path / ".runtime"
    for name in ("personal", "work"):
        put(tmp_path / "memory-vault" / name / "Workspace/Memory-Proposals.md", name)
    guide = (
        "shared\n<!-- ciao:memory:start cap=3000 -->\n## Agent memory\nprivate one\n"
        "<!-- ciao:memory:end -->\n<!-- ciao:profile:start -->\nprivate two\n"
        "<!-- ciao:profile:end -->\n<!-- ciao:vocabulary:start cap=100 digest=aaa -->"
        "private three<!-- ciao:vocabulary:end -->"
    )
    put(tmp_path / "AGENTS.md", guide)
    layout.migrate(tmp_path, runtime)
    assert (tmp_path / "personal/AGENTS.md").read_text() == guide
    assert (tmp_path / "work/memory-vault/Workspace/Memory-Proposals.md").read_text() == "work"
    assert all(b"private" not in (payload or b"") for payload in snapshot(tmp_path / "work").values())
    receipt = read_rooting_receipt(runtime)
    assert receipt and receipt["guide_split"]["primary_review_counts"] == {"memory": 1, "profile": 1}
    assert all(f"private {word}" not in json.dumps(receipt) for word in ("one", "two", "three"))


def test_released_provider_mirrors_are_not_followed(tmp_path: Path) -> None:
    # Both released sync_skills versions: relative custom skill directories,
    # absolute file links for commands and agents. Startup rebuilds the mirrors.
    for mirror, target in (
        ("skills/demo", "../../skills/demo"),
        ("commands/do.md", str(tmp_path / "commands/do.md")),
        ("agents/test.md", str(tmp_path / "subagents/test.md")),
    ):
        link = tmp_path / ".claude" / mirror
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(target)
    for source in ("skills/demo/SKILL.md", "commands/do.md", "subagents/test.md"):
        put(tmp_path / source, "custom")
    put(tmp_path / "memory-vault/personal/People/a.md", "note")
    layout.migrate(tmp_path, tmp_path / ".runtime")
    assert os.readlink(tmp_path / ".claude/skills/demo") == "../../skills/demo"
    assert (tmp_path / "personal/skills/demo/SKILL.md").read_text() == "custom"
