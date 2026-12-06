"""Startup removes the runtime files the 2.0 removals left behind."""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

import pytest

from ciao.main import remove_retired_runtime_files


def _old_install(runtime: Path) -> None:
    snapshot = runtime / "snapshots" / "chat-1" / "%2Ftmp%2Fnote.md"
    snapshot.mkdir(parents=True)
    (snapshot / "meta.json").write_text("[]")
    (snapshot / "0001.snap").write_text("copy")
    (runtime / "mcp_tool_calls_totals.json").write_text("{}")


def test_removes_both_paths_and_nothing_else(tmp_path: Path) -> None:
    _old_install(tmp_path)
    (tmp_path / "state.json").write_text("{}")
    (tmp_path / "mcp_tool_calls.jsonl").write_text("{}\n")
    (tmp_path / "mcp_tool_calls_totals.json.bak").write_text("mine")
    (tmp_path / "snapshots-mine").mkdir()
    nested = tmp_path / "other" / "snapshots"
    nested.mkdir(parents=True)

    assert remove_retired_runtime_files(tmp_path) == ["snapshots", "mcp_tool_calls_totals.json"]
    assert sorted(p.name for p in tmp_path.iterdir()) == [
        "mcp_tool_calls.jsonl", "mcp_tool_calls_totals.json.bak", "other", "snapshots-mine", "state.json",
    ]
    assert nested.is_dir()


def test_missing_paths_and_a_second_run_are_no_ops(tmp_path: Path) -> None:
    assert remove_retired_runtime_files(tmp_path) == []
    _old_install(tmp_path)
    assert len(remove_retired_runtime_files(tmp_path)) == 2
    assert remove_retired_runtime_files(tmp_path) == []
    assert remove_retired_runtime_files(tmp_path / "no-such-runtime") == []


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need privileges on Windows")
def test_symlinks_are_unlinked_and_their_targets_kept(tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "keep.txt").write_text("keep")
    (outside / "totals.json").write_text("keep")
    runtime = tmp_path / "runtime"
    runtime.mkdir()
    (runtime / "snapshots").symlink_to(outside, target_is_directory=True)
    (runtime / "mcp_tool_calls_totals.json").symlink_to(outside / "totals.json")

    assert remove_retired_runtime_files(runtime) == ["snapshots", "mcp_tool_calls_totals.json"]
    assert list(runtime.iterdir()) == []
    assert (outside / "keep.txt").read_text() == "keep"
    assert (outside / "totals.json").read_text() == "keep"


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need privileges on Windows")
def test_a_symlink_inside_the_snapshot_folder_is_not_followed(tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "keep.txt").write_text("keep")
    runtime = tmp_path / "runtime"
    (runtime / "snapshots" / "chat-1").mkdir(parents=True)
    (runtime / "snapshots" / "chat-1" / "link").symlink_to(outside, target_is_directory=True)

    assert remove_retired_runtime_files(runtime) == ["snapshots"]
    assert (outside / "keep.txt").read_text() == "keep"


def test_a_path_of_the_wrong_kind_is_left_alone(tmp_path: Path) -> None:
    (tmp_path / "snapshots").write_text("not ours")
    (tmp_path / "mcp_tool_calls_totals.json").mkdir()

    assert remove_retired_runtime_files(tmp_path) == []
    assert (tmp_path / "snapshots").read_text() == "not ours"
    assert (tmp_path / "mcp_tool_calls_totals.json").is_dir()


def test_a_failed_delete_is_logged_and_the_other_path_still_goes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture,
) -> None:
    _old_install(tmp_path)

    def refuse(path: Path) -> None:
        raise PermissionError(13, "denied", str(path))

    monkeypatch.setattr(shutil, "rmtree", refuse)
    with caplog.at_level("WARNING", logger="ciao.main"):
        assert remove_retired_runtime_files(tmp_path) == ["mcp_tool_calls_totals.json"]
    assert (tmp_path / "snapshots").is_dir()
    assert "could not remove retired runtime path" in caplog.text
