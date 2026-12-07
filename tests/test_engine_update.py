from __future__ import annotations

import base64
import hashlib
import json
import os
import plistlib
import shutil
import subprocess
import urllib.error
import urllib.request
import zipfile
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import ciao.engine_update as engine_update
import ciao.update_host as update_host
from ciao.engine_update import (
    OPERATION_NAME,
    PHASES,
    PREVIOUS_ENV_NAME,
    SERVER_LABEL,
    Operation,
    acquire_lock,
    main,
    read_operation,
    recover_apply,
    recover_interrupted_apply,
    release_lock,
    run_apply,
    write_operation,
)
from ciao.update_host import (
    RECOVER_LABEL,
    RECOVER_PLIST_NAME,
    UPDATER_LABEL,
    UPDATER_PLIST_NAME,
    MacUpdateHost,
    UpdateHost,
)
from ciao import macos_service
from ciao.install_receipt import InstallReceipt, read_receipt, write_receipt
from ciao.release_manifest import (
    artifact_entry,
    build_manifest,
    verify_manifest,
)

# The minisign helpers are copied from tests/test_release_manifest.py rather
# than imported, so a change there cannot silently change what these tests
# actually sign.
TRUSTED = "timestamp:1\tfile:ciaobot-engine-manifest.json"

# What the release's wheel declares, and the directory uv names the tool env
# after. Both are read by the swap rather than spelled out anywhere in
# `engine_update`: the entry-point names come out of the wheel's own
# `entry_points.txt`, and the env's name is the distribution's, which uv
# normalises. So the two are not the same string here either: `TOOL_DIR_NAME` is
# what uv would actually create for the `TOOL_NAME` distribution, and every fake
# below writes the env under that name — a fake that agreed with the
# distribution's spelling could not tell "read it off the directory" from
# "spelled it out and got lucky".
TOOL_NAME = "ciaobot"
TOOL_DIR_NAME = "ciao_bot"
ENTRY_POINTS = ("ciao", "ciaobot")


def _fake_wheel(path: Path, version: str) -> Path:
    """A real wheel, as small as one can be: the metadata the swap reads.

    The apply reads the release's own `entry_points.txt` to learn which entry
    points it has to place, so a staged "wheel" that is only bytes could not
    stand in for one. The digest and size checks see the same bytes either way.
    """
    dist_info = f"{TOOL_NAME}-{version}.dist-info"
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(
            f"{dist_info}/METADATA", f"Name: {TOOL_NAME}\nVersion: {version}\n"
        )
        archive.writestr(
            f"{dist_info}/entry_points.txt",
            "[console_scripts]\n"
            + "".join(f"{name} = ciao.cli:main\n" for name in ENTRY_POINTS),
        )
    return path


def _keypair() -> tuple[Ed25519PrivateKey, str, bytes]:
    """A throwaway minisign key: (private key, public key text, key id)."""
    private_key = Ed25519PrivateKey.generate()
    key_id = b"\x01" * 8
    public_raw = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )
    return private_key, base64.b64encode(b"Ed" + key_id + public_raw).decode(), key_id


def _sign(data: bytes, priv: Ed25519PrivateKey, key_id: bytes) -> str:
    """Minisign text (prehashed) over ``data``."""
    signature = priv.sign(hashlib.blake2b(data, digest_size=64).digest())
    global_sig = priv.sign(signature + TRUSTED.encode())
    return (
        "untrusted comment: test\n"
        f"{base64.b64encode(b'ED' + key_id + signature).decode()}\n"
        f"trusted comment: {TRUSTED}\n"
        f"{base64.b64encode(global_sig).decode()}\n"
    )


def test_read_operation_reads_a_record_written_before_env_freeze(
    tmp_path: Path,
) -> None:
    # A record staged by the release before `env_freeze` existed is still a
    # record: the apply reads it to find the env to move, and a reader that
    # refused it would strand every update already staged.
    state = tmp_path / "state"
    state.mkdir()
    (state / OPERATION_NAME).write_text(
        json.dumps(
            {
                "id": "20260925T100000-1.2.3",
                "phase": "staged",
                "from_version": "1.2.2",
                "to_version": "1.2.3",
                "started_at": "2026-09-25T10:00:00+00:00",
                "updated_at": "2026-09-25T10:00:05+00:00",
                "env_python": "/u/.local/state/ciaobot/updates/1.2.3/env/bin/python",
            }
        ),
        encoding="utf-8",
    )

    op = read_operation(state)

    assert op is not None
    assert op.env_freeze == ""
    assert op.env_python.endswith("/env/bin/python")


def test_read_operation_ignores_the_retired_host_fields(
    tmp_path: Path,
) -> None:
    # A record written by v1.5.x carries the retired host-migration fields. The
    # reader drops them rather than refusing the record, so an update staged
    # before this release still applies.
    state = tmp_path / "state"
    state.mkdir()
    (state / OPERATION_NAME).write_text(
        json.dumps(
            {
                "id": "20260925T100000-1.2.3",
                "phase": "staged",
                "from_version": "1.2.2",
                "to_version": "1.2.3",
                "started_at": "2026-09-25T10:00:00+00:00",
                "updated_at": "2026-09-25T10:00:05+00:00",
                "env_python": "/u/.local/state/ciaobot/updates/1.2.3/env/bin/python",
                "host_archive": "/x/host.zip",
                "host_status": "migrated",
                "host_error": "boom",
            }
        ),
        encoding="utf-8",
    )

    op = read_operation(state)

    assert op is not None
    assert op.id == "20260925T100000-1.2.3"
    assert op.phase == "staged"
    assert not hasattr(op, "host_status")


def test_update_cli_has_no_stage_or_apply(capsys: pytest.CaptureFixture[str]) -> None:
    """`ciao update` keeps only the receiving verbs of the 1.x -> 2.x hop.

    Staging and applying moved to the Mac app and the Linux installer (#3130
    P6), so argparse refuses both verbs rather than running them. The
    mutation this guards is re-adding either subparser: then the verb parses
    and the exit code is no longer 2.
    """
    for verb in ("stage", "apply"):
        with pytest.raises(SystemExit) as refused:
            main([verb])
        assert refused.value.code == 2
        assert f"invalid choice: '{verb}'" in capsys.readouterr().err
    with pytest.raises(SystemExit):
        main(["--help"])
    usage = capsys.readouterr().out
    assert "{status,run-apply,run-recover}" in usage


def test_cli_status_without_record(capsys: pytest.CaptureFixture[str]) -> None:
    assert main(["status"]) == 0

    assert "no update staged" in capsys.readouterr().out


# The record's phase is what an operator reads. Printing every record as
# "staged" told a reader the update was ready right after a failure.
def test_cli_status_reports_failed_phase(capsys: pytest.CaptureFixture[str]) -> None:
    write_operation(
        Operation(
            id="20260925T100000-1.2.3",
            phase="failed",
            from_version="1.2.2",
            to_version="1.2.3",
            started_at="2026-09-25T10:00:00+00:00",
            updated_at="2026-09-25T10:00:05+00:00",
            error="boom",
            stage_dir="/home/u/.local/state/ciaobot/updates/1.2.3",
        )
    )

    assert main(["status"]) == 0

    out = capsys.readouterr().out
    assert out.startswith("failed")
    assert "boom" in out


# A 1.x updater staged a 2.0 env and wrote a `staged` record, then was removed
# (#3130). Nothing else ever retires that record, so `status` kept reporting an
# update that could never apply, with its whole env on disk (#3410).
def _legacy_staged_record(state: Path, stage_dir: Path) -> None:
    state.mkdir(parents=True, exist_ok=True)
    (state / OPERATION_NAME).write_text(
        json.dumps(
            {
                "id": "20261118T101500Z-op1",
                "phase": "staged",
                "from_version": "1.10.0",
                "to_version": "2.0.0",
                "started_at": "2026-11-18T10:15:00+00:00",
                "updated_at": "2026-11-18T10:18:00+00:00",
                "error": "",
                "stage_dir": str(stage_dir),
                "wheel": "ciaobot-2.0.0-py3-none-any.whl",
                "wheel_sha256": "0" * 64,
                "env_python": str(stage_dir / "env" / "bin" / "python"),
                "env_freeze": "ciaobot==2.0.0",
                "previous_receipt": "",
            }
        )
    )


def test_status_retires_legacy_staged_record_and_its_env(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    state = tmp_path / "update-state"
    stage_dir = state / "stage-20261118T101500Z-op1"
    (stage_dir / "env" / "bin").mkdir(parents=True)
    (stage_dir / "env" / "bin" / "python").write_text("")
    _legacy_staged_record(state, stage_dir)

    assert main(["status"]) == 0

    assert "no update staged" in capsys.readouterr().out
    assert not stage_dir.exists()
    assert not (state / OPERATION_NAME).exists()


def test_retire_staged_refuses_a_directory_outside_the_state_dir(tmp_path: Path) -> None:
    state = tmp_path / "update-state"
    outside = tmp_path / "somebody-elses-data"
    outside.mkdir()
    (outside / "keep.txt").write_text("keep")
    _legacy_staged_record(state, outside)

    assert engine_update.retire_staged(state) is False

    assert (outside / "keep.txt").read_text() == "keep"
    assert read_operation(state) is not None


def test_retire_staged_refuses_a_symlink_that_leaves_the_state_dir(tmp_path: Path) -> None:
    state = tmp_path / "update-state"
    state.mkdir()
    outside = tmp_path / "somebody-elses-data"
    outside.mkdir()
    (outside / "keep.txt").write_text("keep")
    link = state / "stage-link"
    link.symlink_to(outside, target_is_directory=True)
    _legacy_staged_record(state, link)

    assert engine_update.retire_staged(state) is False

    assert (outside / "keep.txt").read_text() == "keep"
    assert link.is_symlink()


def test_retire_staged_leaves_an_in_flight_record_alone(tmp_path: Path) -> None:
    state = tmp_path / "update-state"
    stage_dir = state / "stage-applying"
    stage_dir.mkdir(parents=True)
    _legacy_staged_record(state, stage_dir)
    record = json.loads((state / OPERATION_NAME).read_text())
    record["phase"] = "applying"
    (state / OPERATION_NAME).write_text(json.dumps(record))

    assert engine_update.retire_staged(state) is False

    assert stage_dir.is_dir()
    assert read_operation(state) is not None
    assert read_operation(state).phase == "applying"  # type: ignore[union-attr]


def test_retire_staged_is_idempotent(tmp_path: Path) -> None:
    state = tmp_path / "update-state"
    stage_dir = state / "stage-once"
    stage_dir.mkdir(parents=True)
    _legacy_staged_record(state, stage_dir)

    assert engine_update.retire_staged(state) is True
    assert engine_update.retire_staged(state) is False

    assert not stage_dir.exists()
    assert read_operation(state) is None


def test_retire_staged_waits_out_a_running_update(tmp_path: Path) -> None:
    state = tmp_path / "update-state"
    stage_dir = state / "stage-busy"
    stage_dir.mkdir(parents=True)
    _legacy_staged_record(state, stage_dir)

    handle = acquire_lock(state)
    try:
        assert engine_update.retire_staged(state) is False
    finally:
        release_lock(handle)

    assert stage_dir.is_dir()
    assert read_operation(state) is not None


def _staged_env(state: Path, name: str = "stage-op1") -> Path:
    stage_dir = state / name
    (stage_dir / "env" / "bin").mkdir(parents=True)
    (stage_dir / "env" / "bin" / "python").write_text("")
    return stage_dir


def test_status_survives_a_failed_rmtree(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # `status` is read by the 0.5.x app: an OSError here must not become a
    # traceback on stderr or a non-zero exit (#3410 review).
    state = tmp_path / "update-state"
    stage_dir = _staged_env(state)
    _legacy_staged_record(state, stage_dir)

    def busy(path: object, *args: object, **kwargs: object) -> None:
        raise PermissionError("busy")

    monkeypatch.setattr(engine_update.shutil, "rmtree", busy)

    assert main(["status"]) == 0

    captured = capsys.readouterr()
    assert captured.err == ""
    assert captured.out.startswith("staged 2.0.0 in ")
    assert stage_dir.is_dir()
    assert read_operation(state) is not None
    assert engine_update.retire_staged(state) is False


def test_retire_staged_survives_a_failed_unlink(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    state = tmp_path / "update-state"
    stage_dir = _staged_env(state)
    _legacy_staged_record(state, stage_dir)
    real_unlink = Path.unlink

    def refuse_record(self: Path, missing_ok: bool = False) -> None:
        if self.name == OPERATION_NAME:
            raise PermissionError("read-only volume")
        real_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", refuse_record)

    assert engine_update.retire_staged(state) is False
    assert main(["status"]) == 0
    assert capsys.readouterr().err == ""


def test_status_survives_an_unwritable_state_dir(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # The lock file cannot be created, so the lock step raises before anything
    # is touched; the record stays readable and `status` still answers.
    state = tmp_path / "update-state"
    stage_dir = _staged_env(state)
    _legacy_staged_record(state, stage_dir)
    state.chmod(0o500)
    try:
        assert engine_update.retire_staged(state) is False
        assert main(["status"]) == 0
    finally:
        state.chmod(0o700)

    captured = capsys.readouterr()
    assert captured.err == ""
    assert stage_dir.is_dir()


def test_retire_staged_skips_an_operation_path_that_is_a_directory(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    state = tmp_path / "update-state"
    (state / OPERATION_NAME).mkdir(parents=True)

    assert engine_update.retire_staged(state) is False
    assert main(["status"]) == 0
    captured = capsys.readouterr()
    assert captured.err == ""
    assert (state / OPERATION_NAME).is_dir()


def test_retire_staged_refuses_a_symlinked_state_dir(tmp_path: Path) -> None:
    real = tmp_path / "real-updates"
    real.mkdir()
    stage_dir = _staged_env(real)
    _legacy_staged_record(real, stage_dir)
    link = tmp_path / "updates-link"
    link.symlink_to(real, target_is_directory=True)
    # The record names the env through the link, so only the state-dir check
    # (not the parent comparison) can refuse it.
    _legacy_staged_record(real, link / stage_dir.name)

    assert engine_update.retire_staged(link) is False

    assert stage_dir.is_dir()
    assert read_operation(real) is not None


def test_retire_staged_refuses_an_intermediate_symlink(tmp_path: Path) -> None:
    state = tmp_path / "update-state"
    state.mkdir()
    outside = tmp_path / "elsewhere"
    victim = _staged_env(outside, name="stage-victim")
    (state / "mid").symlink_to(outside, target_is_directory=True)
    _legacy_staged_record(state, state / "mid" / "stage-victim")

    assert engine_update.retire_staged(state) is False

    assert victim.is_dir()
    assert read_operation(state) is not None


@pytest.mark.parametrize(
    "where",
    ["state-itself", "parent", "nested", "non-stage-sibling", "dotdot"],
)
def test_retire_staged_refuses_paths_that_are_not_a_stage_child(
    tmp_path: Path, where: str
) -> None:
    state = tmp_path / "update-state"
    keep = _staged_env(state, name="stage-keep")
    sibling = state / "backups"
    sibling.mkdir()
    (sibling / "data.txt").write_text("keep")
    nested = _staged_env(state / "stage-outer", name="stage-inner")
    targets = {
        "state-itself": str(state),
        "parent": str(tmp_path),
        "nested": str(nested),
        "non-stage-sibling": str(sibling),
        "dotdot": str(state / "stage-keep" / ".." / "backups"),
    }
    _legacy_staged_record(state, Path(targets[where]))

    assert engine_update.retire_staged(state) is False

    assert keep.is_dir()
    assert (sibling / "data.txt").read_text() == "keep"
    assert nested.is_dir()
    assert read_operation(state) is not None


def test_retire_staged_refuses_a_relative_stage_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Relative state dir and relative record: the parent comparison alone would
    # accept this, so only the absolute-path rule refuses it.
    monkeypatch.chdir(tmp_path)
    state = Path("update-state")
    state.mkdir()
    relative = state / "stage-relative"
    relative.mkdir()
    _legacy_staged_record(state, relative)

    assert engine_update.retire_staged(state) is False

    assert relative.is_dir()
    assert read_operation(state) is not None


@pytest.mark.parametrize("phase", PHASES[PHASES.index("staged") + 1 :])
def test_retire_staged_leaves_every_later_phase_alone(tmp_path: Path, phase: str) -> None:
    state = tmp_path / "update-state"
    stage_dir = _staged_env(state)
    _legacy_staged_record(state, stage_dir)
    record = json.loads((state / OPERATION_NAME).read_text())
    record["phase"] = phase
    (state / OPERATION_NAME).write_text(json.dumps(record))

    assert engine_update.retire_staged(state) is False

    assert stage_dir.is_dir()
    op = read_operation(state)
    assert op is not None
    assert op.phase == phase


# ── the receiving half (#570): fakes for launchd, uv, HTTP and the env ───
#
# launchd, uv, the engine's HTTP surface, the clock and sleep are all fakes
# here: nothing below may start a service, move a real environment, or open a
# socket. The engine fake is the interesting one — it is driven by the same
# two events the real engine is (a launchd bootout, a service start), so a
# swap and its rollback are observable end to end without a machine.

PORT = 8443
BASE = f"http://localhost:{PORT}"
FROM_VERSION = "1.2.2"
TO_VERSION = "1.2.3"


def _write_env(env: Path, version: str) -> Path:
    """A stand-in env whose ``bin/python`` reports ``version``, and its path."""
    (env / "bin").mkdir(parents=True, exist_ok=True)
    (env / "bin" / "python").write_text(f"#!/bin/sh\necho {version}\n", encoding="utf-8")
    return env / "bin" / "python"


def _write_tool_env(env: Path, version: str) -> Path:
    """The env ``uv tool install`` leaves, and the path of its interpreter.

    Two things separate it from the plain venv above, and the swap depends on
    both: uv writes a ``uv-receipt.toml`` into the env root (what ``uv tool
    list`` reads, and what ``install-engine.sh`` asks it), and the console
    scripts in ``bin`` carry a shebang naming *this* directory's interpreter —
    which a move out of the stage dir turns into a program that cannot start
    unless the swap repairs it.
    """
    python = _write_env(env, version)
    for name in ENTRY_POINTS:
        (env / "bin" / name).write_text(
            f"#!{python}\n"
            "# -*- coding: utf-8 -*-\n"
            "import sys\n"
            "from ciao.cli import main\n"
            "if __name__ == '__main__':\n"
            "    sys.exit(main())\n",
            encoding="utf-8",
        )
    (env / "uv-receipt.toml").write_text(
        f'[tool]\nrequirements = [{{ name = "{TOOL_NAME}" }}]\npython = "3.12"\n',
        encoding="utf-8",
    )
    return python


def _env_version(env: Path) -> str:
    try:
        return (env / "bin" / "python").read_text(encoding="utf-8").splitlines()[1][5:]
    except (OSError, IndexError):
        return ""


class _FakeClock:
    """A monotonic clock that advances one step per reading, and never really waits."""

    def __init__(self, step: float = 1.0) -> None:
        self.now = 0.0
        self.step = step

    def __call__(self) -> float:
        value = self.now
        self.now += self.step
        return value


class _FakeEngine:
    """The engine the apply half drains, stops, swaps and starts again.

    `/api/startup-status` answers from two facts a real engine has: whether it
    is running (flipped by a launchd bootout and by a service start) and which
    version the env on disk carries. Deriving the version from the env is what
    keeps a test honest — a readiness the install did not produce cannot be
    asserted by accident. ``readiness`` overrides the answer for an engine that
    comes up wrong, and is told how many times the service has been started so
    a test can tell the broken new engine from the restored old one.
    """

    def __init__(self, live_env: Path, *, target: str = TO_VERSION) -> None:
        self.live_env = live_env
        self.target = target
        self.up = True
        # A bootout the engine refuses to honour, to model a stop that never
        # completes.
        self.stubborn = False
        self.readiness: Any = None
        self.starts = 0
        self.launchctl_calls: list[list[str]] = []
        self.posts: list[str] = []
        self.bodies: list[dict[str, Any] | None] = []
        # What the drain reports for scheduled work; None models an engine that
        # predates the field and so cannot say.
        self.schedule_work: int | None = 0
        self.active_script: list[list[str]] = []
        self.polls = 0
        # True while the engine never runs out of work, so a drain cannot
        # finish.
        self.busy = False
        self.run_calls: list[list[str]] = []
        # How many more readiness probes answer after *each* bootout before
        # the engine stops answering, modelling launchd finishing with a job
        # after `bootout` has already returned. 0 is the well-behaved case
        # where a bootout takes effect at once.
        self.lingering = 0
        self.lingering_after_bootout = 0
        # How many `launchctl print` probes still find the engine job after
        # each bootout, modelling launchd tearing the job down after `bootout`
        # has returned (and after the port has gone quiet). While it is there a
        # start is refused the way launchd refuses it: `bootstrap` fails with
        # EIO and nothing starts.
        self.teardown_polls = 0
        self.teardown_polls_after_bootout = 0
        # Set by a test that wants the engine to answer a probe with a
        # failure — a rolled-back-up opener that cannot reach it.
        self.post_error: Exception | None = None

    # -- the engine's HTTP surface ----------------------------------------
    def version(self) -> str:
        return _env_version(self.live_env)

    def post(self, url: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        self.posts.append(url)
        self.bodies.append(body)
        if self.post_error is not None:
            raise self.post_error
        if url.endswith("/api/admin/drain"):
            # The drain is polled by asking again, so this is where the active
            # chat list is read from.
            self.polls += 1
            answer: dict[str, Any] = {"draining": True}
            if self.schedule_work is not None:
                answer["schedule_work_count"] = self.schedule_work
            if self.active_script:
                return {**answer, "active_chat_ids": self.active_script.pop(0)}
            return {**answer, "active_chat_ids": ["still-busy"] if self.busy else []}
        return {}

    def get(self, url: str) -> dict[str, Any] | None:
        if not self.up:
            if self.lingering > 0:
                # Booted out, but launchd has not finished with the process
                # yet: it keeps answering for a while after `bootout` returns.
                self.lingering -= 1
                return {"version": self.version(), "overall_ready": True}
            return None
        if self.readiness is not None:
            return self.readiness(self.starts)
        return {"version": self.version(), "overall_ready": True}

    # -- launchd, uv and the service ------------------------------------
    def launchctl(self, args: list[str]) -> subprocess.CompletedProcess[str]:
        self.launchctl_calls.append(list(args))
        if args[0] == "bootout" and args[-1].endswith(SERVER_LABEL) and not self.stubborn:
            self.up = False
            # Every bootout relights the lingering window, so each one has to
            # be waited out on its own.
            self.lingering = self.lingering_after_bootout
            self.teardown_polls = self.teardown_polls_after_bootout
        if args[0] == "print" and args[-1].endswith(SERVER_LABEL) and not self.up:
            if self.teardown_polls > 0:
                self.teardown_polls -= 1
                return subprocess.CompletedProcess(
                    args, 0, f"{SERVER_LABEL} = {{\n\tstate = running\n}}\n", ""
                )
            return subprocess.CompletedProcess(
                args, 113, "", f'Could not find service "{SERVER_LABEL}" in domain for user gui: 501'
            )
        return subprocess.CompletedProcess(args, 0, "", "")

    def start_service(self) -> SimpleNamespace:
        if not self.up and self.teardown_polls > 0:
            # launchd still has the booted-out job: `bootstrap` is refused
            # with EIO and `kickstart -k` with EALREADY and no output, so the
            # starter reports the bootstrap's own words and nothing runs.
            return SimpleNamespace(
                ok=False,
                message="Bootstrap failed: 5: Input/output error\n"
                "Try re-running the command as root for richer errors.",
            )
        self.starts += 1
        self.up = True
        return SimpleNamespace(ok=True)

    def probe_run(self, argv: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        """The one subprocess the swap runs: the new env's version, asked of it.

        Nothing is installed any more, so there is no `uv` here to fake. The
        answer comes from the env on disk, which is what keeps a test honest: a
        subprocess running the installed interpreter and a server reporting
        `/api/startup-status` are different facts, and both are read off the
        same directory, so a readiness the install did not produce cannot be
        asserted by accident.
        """
        self.run_calls.append(list(argv))
        if "-c" in argv:
            return subprocess.CompletedProcess(argv, 0, f"{_env_version(self.live_env)}\n", "")
        return subprocess.CompletedProcess(argv, 0, "", "")

    def booted_out(self, label: str) -> bool:
        return any(
            call[0] == "bootout" and call[-1].endswith(label)
            for call in self.launchctl_calls
        )

    def changed_jobs(self) -> list[list[str]]:
        """The launchctl calls that load or unload a job.

        `launchctl print` is a read-only question about what launchd already
        has — the pre-flight asks it what `com.ciao.server` is really running,
        and recovery asks it whether a swap is still in flight — so an assertion
        about "nothing was launched" is about the calls that change something.
        """
        return [call for call in self.launchctl_calls if call[0] != "print"]


def _staged(
    root: Path, *, phase: str = "staged", from_version: str = FROM_VERSION
) -> tuple[Operation, Path, Path, _FakeEngine]:
    """A staged update with its wheel, env, live env, receipt and record.

    Built the way the 1.x staging half leaves it, so `run_apply`
    see a real transaction rather than a convenient one: a uv tool env of the
    update's own, with uv's bin dir beside it, and a live install whose entry
    points are links into *its* env.
    """
    state = root / "updates"
    stage_dir = state / TO_VERSION
    staged_env = stage_dir / "tool" / TOOL_DIR_NAME
    staged_env.mkdir(parents=True)
    staged_python = _write_tool_env(staged_env, TO_VERSION)
    for name in ENTRY_POINTS:
        shim = stage_dir / "bin" / name
        shim.parent.mkdir(parents=True, exist_ok=True)
        shim.symlink_to(staged_env / "bin" / name)
    wheel = _fake_wheel(
        root / f"ciaobot-{TO_VERSION}-py3-none-any.whl", TO_VERSION
    )
    previous_receipt = stage_dir / "previous-receipt.json"

    live_env = root / "tools" / TOOL_DIR_NAME
    live_python = _write_tool_env(live_env, from_version)
    # The entry points `uv tool install` puts in the bin dir: links into the
    # env, outside it, which is what `install-engine.sh` then points the
    # LaunchAgent at.
    for name in ENTRY_POINTS:
        _entry_point(root, live_env / "bin" / name, name=name)
    receipt_path = root / "install-receipt.json"
    write_receipt(
        InstallReceipt(
            version=from_version,
            executable=str(root / "bin" / "ciao"),
            python=str(live_python),
            service_backend="launchd",
            service_label=SERVER_LABEL,
            installed_at="2026-09-25T16:00:00+00:00",
            uv="/fake/uv",
        ),
        receipt_path,
    )
    shutil.copy2(receipt_path, previous_receipt)

    op = Operation(
        id=f"20260925T100000-{TO_VERSION}",
        phase=phase,
        from_version=from_version,
        to_version=TO_VERSION,
        started_at="2026-09-25T10:00:00+00:00",
        updated_at="2026-09-25T10:00:00+00:00",
        stage_dir=str(stage_dir),
        wheel=str(wheel),
        wheel_sha256=hashlib.sha256(wheel.read_bytes()).hexdigest(),
        env_python=str(staged_python),
        previous_receipt=str(previous_receipt),
    )
    write_operation(op, state)
    return op, state, receipt_path, _FakeEngine(live_env)


def _run(engine: _FakeEngine, op: Operation, state: Path, receipt_path: Path, **kwargs: Any) -> Operation:
    return run_apply(
        op.id,
        state_dir=state,
        port=PORT,
        http_post=engine.post,
        http_get=engine.get,
        launchctl=kwargs.pop("launchctl", engine.launchctl),
        run=kwargs.pop("run", engine.probe_run),
        start_service=kwargs.pop("start_service", engine.start_service),
        uid=501,
        sleep=lambda seconds: None,
        clock=kwargs.pop("clock", _FakeClock()),
        receipt_path=receipt_path,
        **kwargs,
    )


def _broken_probe(engine: _FakeEngine, stderr: str = "the new env is unreadable") -> Any:
    """A `run` whose version probe fails, so the swap has to roll back.

    The install step installs no longer runs a command, so what is left to fail
    is the move or an entry point (see the shim test). The probe is what stands
    between a placed env and a receipt naming it, and failing it is the honest
    way to reach a rollback from here.
    """

    def run(argv: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        if "-c" in argv:
            raise subprocess.CalledProcessError(1, argv, output="", stderr=stderr)
        return engine.probe_run(argv, **kwargs)

    return run


def _handoff(
    engine: _FakeEngine, state: Path, **kwargs: Any
) -> Operation | None:
    """The in-process half of recovery: recognise the record, load the job.

    `updater_loaded` is injected rather than left to the real `launchctl print`,
    so nothing here can reach a real launchd.
    """
    return recover_interrupted_apply(
        state_dir=state,
        launchctl=kwargs.pop("launchctl", engine.launchctl),
        uid=501,
        updater_loaded=kwargs.pop("updater_loaded", lambda: False),
        **kwargs,
    )


def _recover_apply(
    engine: _FakeEngine, op: Operation, state: Path, receipt_path: Path, **kwargs: Any
) -> Operation | None:
    """The durable job's own entry, running the way launchd runs it."""
    return recover_apply(
        op.id,
        state_dir=state,
        port=PORT,
        http_post=kwargs.pop("http_post", engine.post),
        http_get=engine.get,
        launchctl=kwargs.pop("launchctl", engine.launchctl),
        start_service=kwargs.pop("start_service", engine.start_service),
        uid=501,
        sleep=lambda seconds: None,
        clock=kwargs.pop("clock", _FakeClock()),
        receipt_path=receipt_path,
        **kwargs,
    )


def _recorder(calls: list[str]) -> Any:
    """An injected `http_post` that records every URL it is handed."""

    def post(url: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        calls.append(url)
        return {}

    return post


def _install_recovery_agent(state: Path, op: Operation) -> Path:
    """The durable agent's plist, as the 1.x apply writes it before the stop."""
    return update_host._write_recover_plist(
        op, op.env_python or str(Path(op.stage_dir) / "env" / "bin" / "python"), state
    )


def _login_recover_plist() -> Path:
    """The agent's login-time copy, in the directory launchd itself scans.

    `conftest.py` repoints `CIAO_LAUNCH_AGENTS_DIR` at the test's `tmp_path`, so
    this is a temp file and never the operator's own LaunchAgents directory.
    """
    return macos_service.default_launch_agents_dir() / RECOVER_PLIST_NAME


def _loaded_job(
    engine: _FakeEngine, program: str | Path | None, *, running: bool = True
) -> Any:
    """A launchctl that reports a *loaded* `com.ciao.server` running `program`.

    The rendering is the one `launchctl print` produces, because the pre-flight
    asks launchd what the job really is rather than reading the plist on disk:
    launchd loads a job once, so the file and the running job are two different
    facts. `program=None` is a job that is not loaded at all, which is the only
    case where the on-disk plist is allowed to answer instead.
    """

    def launchctl(args: list[str]) -> subprocess.CompletedProcess[str]:
        if args[0] == "print" and args[-1].endswith(SERVER_LABEL) and engine.up:
            if program is None:
                return subprocess.CompletedProcess(
                    args, 113, "", f'Could not find service "{SERVER_LABEL}" in domain for uid: 501'
                )
            state = "running" if running else "not running"
            return subprocess.CompletedProcess(
                args,
                0,
                f"{SERVER_LABEL} = {{\n"
                "\tactive count = 1\n"
                f"\tpath = {_server_plist_path()}\n"
                "\ttype = LaunchAgent\n"
                f"\tstate = {state}\n"
                f"\tprogram = {program}\n"
                "\targuments = {\n\t\t-m\n\t\tciao.main\n\t}\n"
                f"\tlast exit code = {0 if running else 1}\n"
                "}\n",
                "",
            )
        return engine.launchctl(args)

    return launchctl


def _loaded_hosted_job(
    engine: _FakeEngine,
    served_python: str | Path,
    *,
    executable: str = "Ciaobot Server",
) -> Any:
    """A launchctl reporting `com.ciao.server` loaded as the native host.

    The hosted command launchd would run once the installer selects the host:
    `Ciaobot Server serve --python <interpreter>`. The interpreter is the
    engine install the job actually runs, and the host executable is not part
    of the receipt's install at all, so the loaded-job agreement has to resolve
    the interpreter rather than compare the host's own path.
    """
    host = (
        "/Users/operator/Applications/Ciaobot Server.app/Contents/MacOS/"
        f"{executable}"
    )
    arguments = [host, "serve", "--python", str(served_python)]
    rendered = "\n".join(f"\t\t{argument}" for argument in arguments)

    def launchctl(args: list[str]) -> subprocess.CompletedProcess[str]:
        if args[0] == "print" and args[-1].endswith(SERVER_LABEL) and engine.up:
            return subprocess.CompletedProcess(
                args,
                0,
                f"{SERVER_LABEL} = {{\n"
                "\tactive count = 1\n"
                f"\tpath = {_server_plist_path()}\n"
                "\ttype = LaunchAgent\n"
                "\tstate = running\n"
                f"\tprogram = {host}\n"
                f"\targuments = {{\n{rendered}\n\t}}\n"
                "\tlast exit code = 0\n"
                "}\n",
                "",
            )
        return engine.launchctl(args)

    return launchctl


# What a real `com.ciao.updater` is running when a swap is in flight: the verb
# the 1.x apply writes, with the one-shot's own arguments beside it.
_RUN_APPLY_ARGUMENTS = (
    "-I",
    "-m",
    "ciao.engine_update",
    "run-apply",
    "--operation",
    "20260925T100000-0.9.0",
)


def _updater_print(running: bool, arguments: tuple[str, ...] | None) -> str:
    """What `launchctl print` says about `com.ciao.updater`, in its own rendering.

    A one-shot LaunchAgent stays *loaded* in launchd after its process exits, so
    "loaded" alone cannot tell a live swap from a dead one — the `pid` line is
    what says a process is running it. The `arguments` block beside it says which
    one, and is rendered whether or not the job is running, the way launchd
    renders it: one argument per line inside a block of its own.
    """
    body = [
        f"{UPDATER_LABEL} = {{",
        "\tactive count = 0",
        "\ttype = LaunchAgent",
        f"\tstate = {'running' if running else 'not running'}",
        f"\tlast exit code = {0 if running else 1}",
        "\tprogram = /fake/env/bin/python",
    ]
    if arguments is not None:
        body.append("\targuments = {")
        body.extend(f"\t\t{argument}" for argument in arguments)
        body.append("\t}")
    if running:
        body.append("\tpid = 4242")
    body.append("}")
    return "\n".join(body) + "\n"


def _running_updater(
    engine: _FakeEngine,
    *,
    running: bool,
    arguments: tuple[str, ...] | None = _RUN_APPLY_ARGUMENTS,
) -> Any:
    """A launchctl that reports `com.ciao.updater` loaded, and maybe running.

    The `arguments` block is the second half of the question recovery asks about
    that job, and the reason it is modelled here: the recovery job
    `recover_interrupted_apply` bootstraps runs under *this* label too, so a live
    pid on its own cannot say whether the process behind it is a swap in flight
    or the recovery standing on its own doorstep.
    """

    def launchctl(args: list[str]) -> subprocess.CompletedProcess[str]:
        if args[0] == "print" and args[-1].endswith(UPDATER_LABEL):
            return subprocess.CompletedProcess(
                args, 0, _updater_print(running, arguments), ""
            )
        return engine.launchctl(args)

    return launchctl


def _updater_running_its_own_plist(engine: _FakeEngine, state: Path) -> Any:
    """A launchctl reporting the `com.ciao.updater` the handoff just wrote, running.

    The verb is read back out of the plist on disk rather than spelled out here,
    so this stands in for exactly the job launchd would start — and a fix that
    recognised one hard-coded verb instead of reading the loaded job's own
    arguments would still fail the test that uses it.
    """
    plist = plistlib.loads((state / UPDATER_PLIST_NAME).read_bytes())
    arguments = tuple(str(argument) for argument in plist["ProgramArguments"])
    return _running_updater(engine, running=True, arguments=arguments)


def _server_plist_path() -> Path:
    """The server LaunchAgent's path, from the helper that owns it.

    `conftest.py` redirects `CIAO_LAUNCH_AGENTS_DIR` to the test's `tmp_path`,
    so this is a temp plist and never the operator's live one.
    """
    return macos_service.default_launch_agents_dir() / f"{SERVER_LABEL}.plist"


def _write_server_plist(program: str | Path) -> Path:
    """Write that plist with ``program`` as its `ProgramArguments[0]`."""
    path = _server_plist_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as handle:
        plistlib.dump(
            {
                "Label": SERVER_LABEL,
                "ProgramArguments": [str(program), "-m", "ciao.main"],
                "RunAtLoad": True,
                "KeepAlive": True,
            },
            handle,
        )
    return path


def _entry_point(root: Path, target: Path, *, name: str = "ciao") -> Path:
    """A `bin` entry point as `uv tool install` leaves it: a link into the env.

    `install-engine.sh` installs the wheel as a uv *tool*, so the interpreter is
    in `~/.local/share/uv/tools/ciaobot` (`receipt.python`, so `live_env`) and
    the entry point is a link in `~/.local/bin` (`receipt.executable`) — outside
    that env. The script then runs `ciao setup --python "$ciao"`, so this is what
    `com.ciao.server` runs on every healthy terminal install, and it is part of
    the install the receipt names.
    """
    link = root / "bin" / name
    link.parent.mkdir(parents=True, exist_ok=True)
    link.unlink(missing_ok=True)
    link.symlink_to(target)
    return link


def _interrupted(
    root: Path, phase: str
) -> tuple[Operation, Path, Path, _FakeEngine]:
    """A staged operation a killed swap left in ``phase``.

    The files are as that transaction left them: the live env renamed aside to
    `previous-env` (so it is gone, which is what `swapping` means), the receipt
    still the pre-update one — it is only rewritten at `starting` — and the
    staged env still in place.
    """
    op, state, receipt_path, engine = _staged(root, phase=phase)
    update_host._move_env(engine.live_env, Path(op.stage_dir) / PREVIOUS_ENV_NAME)
    return op, state, receipt_path, engine


@pytest.fixture
def phases(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Every phase the transaction persisted, in order.

    The record is the only thing that survives an update, so the sequence an
    operator would read off it is the outcome under test — not just the last
    value of it.
    """
    seen: list[str] = []
    real = engine_update.write_operation

    def spy(op: Operation, state_dir: Path | None = None) -> None:
        seen.append(op.phase)
        real(op, state_dir)

    monkeypatch.setattr(engine_update, "write_operation", spy)
    return seen


def test_drain_requests_use_the_drain_timeout() -> None:
    seen: list[float] = []

    class _Response:
        def __enter__(self) -> "_Response":
            return self

        def __exit__(self, *exc: object) -> None:
            return None

        def read(self) -> bytes:
            return b"{}"

    def opener(request: Any, timeout: float) -> _Response:
        seen.append(timeout)
        return _Response()

    engine_update._post_json("http://localhost/x", opener=opener)
    engine_update._get_json("http://localhost/x", opener=opener)

    assert seen == [30.0, 5.0]


def test_run_apply_happy_path(tmp_path: Path, phases: list[str]) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")

    result = _run(engine, op, state, receipt_path)

    assert result.phase == "applied"
    assert result.error == ""
    assert phases == ["stopping", "swapping", "starting", "verifying_start", "applied"]
    # The engine was booted out before any file was touched, and started again.
    assert engine.booted_out(SERVER_LABEL)
    assert engine.starts == 1

    receipt = read_receipt(receipt_path)
    assert receipt is not None
    assert receipt.version == TO_VERSION
    assert receipt.previous_version == FROM_VERSION
    # The entry point does not move with the env, so the receipt records the
    # release it replaced rather than pretending the executable changed.
    installed = read_receipt(Path(op.previous_receipt))
    assert installed is not None
    assert receipt.executable == installed.executable
    assert receipt.previous_executable == installed.executable
    assert receipt.uv == "/fake/uv"

    # One rollback generation is retained: the old env is renamed, not deleted.
    previous_env = Path(op.stage_dir) / PREVIOUS_ENV_NAME
    assert (previous_env / "bin" / "python").exists()
    assert _env_version(previous_env) == FROM_VERSION
    assert _env_version(engine.live_env) == TO_VERSION

    # The live env is the staged env, uv receipt and all, and the only command
    # the swap ran is the new env's own interpreter asking for its version.
    assert (engine.live_env / "uv-receipt.toml").is_file()
    assert engine.run_calls == [
        [
            str(engine.live_env / "bin" / "python"),
            "-I",
            "-c",
            "import ciao; print(ciao.__version__)",
        ]
    ]


def test_run_apply_reuses_the_staged_env_without_uv_tool_install(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # A file only the staged env has, so "the live env is the staged env" can be
    # answered from the contents rather than from the version both would report.
    marker = Path(op.env_python).parent.parent / "site-packages" / "ciaobot" / "__init__.py"
    marker.parent.mkdir(parents=True)
    marker.write_text("the release staging verified\n", encoding="utf-8")

    result = _run(engine, op, state, receipt_path)

    assert result.phase == "applied"
    # No resolver runs: nothing in the apply is a `uv tool install`, and the one
    # subprocess left is the interpreter of the env that was just moved.
    assert [call for call in engine.run_calls if "tool" in call] == []
    assert engine.run_calls[0][0] == str(engine.live_env / "bin" / "python")
    assert (engine.live_env / "site-packages" / "ciaobot" / "__init__.py").read_text(
        encoding="utf-8"
    ) == "the release staging verified\n"


def test_run_apply_offline_apply_succeeds(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")

    def run(argv: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        # Nothing but the injected interpreter can run: no uv, no index, no
        # network, which is what an apply on a machine that has lost both looks
        # like.
        if Path(argv[0]) != engine.live_env / "bin" / "python":
            raise OSError(f"no network to run {argv[0]}")
        engine.run_calls.append(list(argv))
        return subprocess.CompletedProcess(
            argv, 0, f"{_env_version(engine.live_env)}\n", ""
        )

    result = _run(engine, op, state, receipt_path, run=run)

    assert result.phase == "applied"
    assert result.error == ""
    assert _env_version(engine.live_env) == TO_VERSION
    # uv's own receipt came across with the env, so `uv tool list` still reports
    # this install and the installer's ownership guard keeps working.
    assert (engine.live_env / "uv-receipt.toml").is_file()


def test_run_apply_entry_point_shims_point_at_the_new_env(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    bin_dir = tmp_path / "bin"
    staged_env = Path(op.env_python).parent.parent
    # The two states an install can be found in: one entry point gone, and one
    # link still naming the env where it was staged. Both have to end up
    # pointing into the new env, so neither can be left to chance.
    (bin_dir / "ciao").unlink()
    (bin_dir / "ciaobot").unlink()
    (bin_dir / "ciaobot").symlink_to(staged_env / "bin" / "ciaobot")

    result = _run(engine, op, state, receipt_path)

    assert result.phase == "applied"
    python = engine.live_env / "bin" / "python"
    for name in ENTRY_POINTS:
        shim = bin_dir / name
        script = engine.live_env / "bin" / name
        # A link into the new env, which is the only thing the move left broken:
        # the staged path the other one used to name is gone.
        assert shim.resolve() == script
        # And a script that can start. uv wrote that shebang in staging, naming
        # the *staged* interpreter, so an entry point that was only re-pointed
        # would answer `bad interpreter` — an installed engine nobody can reach.
        assert script.read_text(encoding="utf-8").splitlines()[0] == f"#!{python}"
        assert str(staged_env) not in shim.read_text(encoding="utf-8")
    assert not staged_env.exists()
    # uv's receipt came across with the env rather than being written here.
    assert (engine.live_env / "uv-receipt.toml").is_file()


def test_run_apply_falls_back_to_rollback_when_shims_cannot_be_written(
    tmp_path: Path,
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # A `bin_dir` that is not a directory, so the entry points cannot be placed
    # there. An install whose `ciao` does not resolve is not an install, and the
    # env is already moved aside by then: this has to be a rollback.
    blocked = tmp_path / "blocked"
    blocked.write_text("not a directory", encoding="utf-8")
    installed = read_receipt(receipt_path)
    assert installed is not None
    write_receipt(replace(installed, executable=str(blocked / "ciao")), receipt_path)

    result = _run(engine, op, state, receipt_path)

    assert result.phase == "rolled_back"
    assert f"rolled back to {FROM_VERSION}" in result.error
    # The install the operator was running is back, and it is the only copy.
    assert _env_version(engine.live_env) == FROM_VERSION
    assert not (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()
    # A running engine, not a stopped one: the engine comes back whatever the
    # update did to the environment behind it.
    assert engine.starts == 1
    assert engine.up is True


def test_run_apply_refuses_an_entry_point_the_staged_path_survives_in(
    tmp_path: Path,
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # A launcher that names the interpreter on its first line without it being a
    # shebang — the shape a rewrite of `#!` lines cannot see, and so the shape
    # that survives the move naming a directory which is about to stop existing.
    # Left there it is a program that cannot start, and the only way to find that
    # out is a new engine that never comes up, at the end of a swap that has
    # already cost the operator their engine.
    (Path(op.env_python).parent.parent / "bin" / "ciao-launcher").write_text(
        f"{op.env_python} -m ciao.cli\n", encoding="utf-8"
    )

    result = _run(engine, op, state, receipt_path)

    # Failed closed instead: a swap that cannot place a runnable environment is
    # a rollback, and this is before the receipt or the service is touched.
    assert result.phase == "rolled_back"
    assert "still in the first line" in result.error
    assert _env_version(engine.live_env) == FROM_VERSION
    assert not (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()


def test_run_apply_rolls_back_when_the_new_env_cannot_be_probed(
    tmp_path: Path, phases: list[str]
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    original_receipt = receipt_path.read_bytes()

    result = _run(
        engine,
        op,
        state,
        receipt_path,
        run=_broken_probe(engine, "no module named ciao"),
    )

    assert result.phase == "rolled_back"
    assert "rolled back" in result.error
    # The probe's own reason survives, and the record says which version came
    # back: `run(..., check=True)` on its own says only "exit status 1".
    assert "no module named ciao" in result.error
    assert f"rolled back to {FROM_VERSION}" in result.error
    assert "rollback_failed" not in phases
    # The old env is back, byte for byte in the places that matter.
    assert _env_version(engine.live_env) == FROM_VERSION
    assert receipt_path.read_bytes() == original_receipt
    # The operator gets a running engine back, not a stopped one.
    assert engine.starts == 1
    assert engine.up is True


def test_run_apply_rolls_back_when_new_engine_never_ready(
    tmp_path: Path, phases: list[str]
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # The engine answers, but the first one back never reports itself ready.
    # The second start is the restored env, which does — so a `rolled_back`
    # phase means the rollback's own readiness check really passed.
    engine.readiness = lambda starts: (
        {"version": TO_VERSION, "overall_ready": False}
        if starts == 1
        else {"version": FROM_VERSION, "overall_ready": True}
    )

    result = _run(engine, op, state, receipt_path)

    assert result.phase == "rolled_back"
    assert "did not report" in result.error
    assert engine.starts == 2
    # The version the restored engine answers with is the one on disk now.
    assert engine.version() == FROM_VERSION
    assert _env_version(engine.live_env) == FROM_VERSION
    receipt = read_receipt(receipt_path)
    assert receipt is not None
    assert receipt.version == FROM_VERSION


def test_run_apply_rollback_failed_is_recorded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")

    # The restore is the one move the swap cannot survive losing, so simulate
    # exactly that: the move *back* into place fails, while the forward moves —
    # which share a destination with it — and every unrelated file operation
    # still work.
    previous_env = Path(op.stage_dir) / PREVIOUS_ENV_NAME
    real_replace = os.replace
    real_move = shutil.move

    def guarded(original: Any) -> Any:
        def call(src: Any, dst: Any, *args: Any, **kwargs: Any) -> Any:
            if Path(src) == previous_env:
                raise OSError(28, "no space left on device")
            return original(src, dst, *args, **kwargs)

        return call

    monkeypatch.setattr(engine_update.os, "replace", guarded(real_replace))
    monkeypatch.setattr(engine_update.shutil, "move", guarded(real_move))

    result = _run(engine, op, state, receipt_path, run=_broken_probe(engine))

    assert result.phase == "rollback_failed"
    # Both reasons, or the record cannot answer the only question it exists for.
    assert "the new env is unreadable" in result.error
    assert "restore the previous env" in result.error
    # The env really is gone, which is why this is not a quiet success.
    assert not engine.live_env.exists()
    # Attempted anyway: a stopped engine is a worse outcome than a broken one.
    assert engine.starts == 1


def test_run_apply_move_failure_keeps_the_live_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    original_receipt = receipt_path.read_bytes()

    # Only the move of the live env is refused; the record and the receipt are
    # still written, so the outcome is readable.
    real_replace = os.replace
    real_move = shutil.move

    def refuse_live_env(original: Any) -> Any:
        def call(src: Any, dst: Any, *args: Any, **kwargs: Any) -> Any:
            if Path(src) == engine.live_env:
                raise OSError(13, "permission denied")
            return original(src, dst, *args, **kwargs)

        return call

    monkeypatch.setattr(engine_update.os, "replace", refuse_live_env(real_replace))
    monkeypatch.setattr(engine_update.shutil, "move", refuse_live_env(real_move))

    result = _run(engine, op, state, receipt_path)

    assert result.phase == "rolled_back"
    # The move never happened, so the live env is still the install the
    # operator is running: a rollback that "restored" it would delete the only
    # working copy of the engine.
    assert _env_version(engine.live_env) == FROM_VERSION
    assert receipt_path.read_bytes() == original_receipt
    assert engine.starts == 1
    # Nothing was placed either, because the swap stopped before the staged env
    # was moved in: not one subprocess ran.
    assert engine.run_calls == []


def test_run_apply_engine_never_stops_touches_nothing(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    engine.stubborn = True  # the bootout does not take

    result = _run(engine, op, state, receipt_path)

    assert result.phase == "failed"
    assert "did not stop" in result.error
    # Nothing moved: the live env is the same env, and the receipt is the
    # receipt the running engine was installed with.
    assert _env_version(engine.live_env) == FROM_VERSION
    assert read_receipt(receipt_path) == read_receipt(
        Path(op.previous_receipt)
    )
    assert not (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()
    assert engine.run_calls == []
    # Starting a service that was never really stopped is idempotent, and it
    # is attempted so an engine the bootout did touch comes back.
    assert engine.starts == 1


def test_run_apply_prunes_older_previous_env_only_after_success(tmp_path: Path) -> None:
    applied_op, applied_state, applied_receipt, applied_engine = _staged(
        tmp_path / "applied", phase="applying"
    )
    (applied_state / "1.0.0" / PREVIOUS_ENV_NAME).mkdir(parents=True)
    older = applied_state / "1.0.0" / PREVIOUS_ENV_NAME

    assert _run(applied_engine, applied_op, applied_state, applied_receipt).phase == "applied"

    # One generation is enough: the superseded one goes, this update's own
    # copy stays, because it is what a rollback would use.
    assert not older.exists()
    assert (Path(applied_op.stage_dir) / PREVIOUS_ENV_NAME).exists()

    rolled_op, rolled_state, rolled_receipt, rolled_engine = _staged(
        tmp_path / "rolled-back", phase="applying"
    )
    kept = rolled_state / "1.0.0" / PREVIOUS_ENV_NAME
    kept.mkdir(parents=True)

    assert _run(
        rolled_engine, rolled_op, rolled_state, rolled_receipt, run=_broken_probe(rolled_engine)
    ).phase == "rolled_back"

    # A failed update has not superseded anything, so the older env stays.
    assert kept.exists()


# ── review round 1 ───────────────────────────────────────────────────────
#
# Each of these is a liveness or robustness hole the round-1 review found in
# this PR's own code. The comments say why the wrong behaviour is worse, not
# just what the assertion is.


def test_run_apply_preflight_refusal_reopens_admission(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # The receipt the swap replaces is gone. The pre-flight refuses here,
    # which is the whole answer — but the foreground half has already closed
    # admission on the engine that is still running, and nothing else would
    # reopen it.
    receipt_path.unlink()

    result = _run(engine, op, state, receipt_path)

    assert result.phase == "failed"
    assert "no install receipt" in result.error
    assert engine.posts == [f"{BASE}/api/admin/drain/cancel"]
    # Nothing was touched: the engine is the install it was, still running.
    assert engine.starts == 0
    assert engine.launchctl_calls == []
    assert _env_version(engine.live_env) == FROM_VERSION


def test_run_apply_refuses_when_the_install_changed(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # The user reinstalled between stage and apply. Applying would silently
    # downgrade the new install; rolling back would restore a receipt that no
    # longer describes what is on disk.
    write_receipt(
        InstallReceipt(
            version="1.3.0",
            executable=str(tmp_path / "bin" / "ciao"),
            python=str(_write_env(tmp_path / "tools" / TOOL_DIR_NAME, "1.3.0")),
            service_backend="launchd",
            service_label=SERVER_LABEL,
            installed_at="2026-09-26T09:00:00+00:00",
            uv="/fake/uv",
        ),
        receipt_path,
    )

    result = _run(engine, op, state, receipt_path)

    assert result.phase == "failed"
    assert "the installed engine is 1.3.0" in result.error
    assert f"staged from {FROM_VERSION}" in result.error
    assert "stage the update again" in result.error
    assert engine.posts == [f"{BASE}/api/admin/drain/cancel"]
    # The install the user actually has is untouched.
    assert _env_version(engine.live_env) == "1.3.0"
    assert engine.run_calls == []


def test_run_apply_rolls_back_when_the_record_write_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    real = engine_update.write_operation

    def flaky(op_written: Operation, state_dir: Path | None = None) -> None:
        # A full disk — the usual cause of a failed record write, and often
        # the same one that broke the swap. It must not be able to stop the
        # rollback, because that is what leaves the env moved aside and the
        # engine down.
        if op_written.phase in {"rolling_back", "rolled_back", "rollback_failed"}:
            raise OSError(28, "no space left on device")
        real(op_written, state_dir)

    monkeypatch.setattr(engine_update, "write_operation", flaky)

    _run(engine, op, state, receipt_path, run=_broken_probe(engine))

    # Every step of the rollback ran, and the operator gets their engine back.
    assert _env_version(engine.live_env) == FROM_VERSION
    assert engine.starts == 1
    assert engine.up is True
    # The persisted record is the last phase that could be written, which is
    # what an operator reading `ciao update status` sees.
    persisted = read_operation(state)
    assert persisted is not None
    assert persisted.phase == "swapping"


def test_run_apply_applied_survives_a_failed_record_write(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    real = engine_update.write_operation

    def flaky(op_written: Operation, state_dir: Path | None = None) -> None:
        if op_written.phase == "applied":
            raise OSError(28, "no space left on device")
        real(op_written, state_dir)

    monkeypatch.setattr(engine_update, "write_operation", flaky)

    result = _run(engine, op, state, receipt_path)

    # The new engine passed readiness and is serving. A record write that
    # fails afterwards is bookkeeping, and must not undo an install that is
    # already up: the env is the new one, the receipt names it, and nothing
    # was restarted or rolled back.
    assert result.phase == "applied"
    assert result.error == ""
    assert _env_version(engine.live_env) == TO_VERSION
    written = read_receipt(receipt_path)
    assert written is not None
    assert written.version == TO_VERSION
    assert engine.starts == 1
    assert engine.up is True
    # One bootout of the engine, the one that starts the swap: a record write
    # that fails afterwards is bookkeeping and must not undo an install that is
    # already serving, and a second stop would be exactly that.
    assert (
        len(
            [
                call
                for call in engine.launchctl_calls
                if call[0] == "bootout" and call[-1].endswith(SERVER_LABEL)
            ]
        )
        == 1
    )


def test_rollback_waits_for_the_engine_to_stop_before_restarting(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # The forward path stops the engine by waiting for it to stop answering.
    # The rollback used to boot it out and start it again about half a second
    # later, which is the same race the retired app installer handled: launchd
    # removes a job asynchronously, and a start landing in that window comes
    # back against a stale environment. The engine below keeps answering for
    # two probes after its bootout, so a rollback that does not wait starts it
    # while the old process is still there.
    engine.lingering_after_bootout = 2

    # Whether the old process was still answering at the moment the start was
    # issued: that, not the flag the bootout set, is the race.
    started_while_up: list[bool] = []

    def start_service() -> SimpleNamespace:
        started_while_up.append(engine.get(f"{BASE}/api/startup-status") is not None)
        return engine.start_service()

    result = _run(
        engine,
        op,
        state,
        receipt_path,
        run=_broken_probe(engine),
        start_service=start_service,
    )

    assert result.phase == "rolled_back"
    assert started_while_up == [False]
    assert _env_version(engine.live_env) == FROM_VERSION


def test_apply_starts_the_new_engine_only_once_launchd_has_forgotten_the_old_job(
    tmp_path: Path,
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # The port goes quiet well before launchd has finished with a booted-out
    # job: the engine closes its listener first and then takes its shutdown
    # grace. A start in that window is refused by launchd ("Bootstrap failed:
    # 5: Input/output error", kickstart EALREADY), and when the rollback's own
    # start lands in the same window the engine is left down. The job below is
    # still in launchd for three `print` probes after every bootout.
    engine.teardown_polls_after_bootout = 3

    result = _run(engine, op, state, receipt_path)

    assert result.phase == "applied", result.error
    assert engine.starts == 1
    assert engine.up is True
    assert _env_version(engine.live_env) == TO_VERSION


def test_rollback_starts_the_old_engine_only_once_launchd_has_forgotten_the_job(
    tmp_path: Path,
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    engine.teardown_polls_after_bootout = 3

    result = _run(engine, op, state, receipt_path, run=_broken_probe(engine))

    assert result.phase == "rolled_back", result.error
    assert "Input/output error" not in (result.error or "")
    assert engine.up is True
    assert engine.starts == 1
    assert _env_version(engine.live_env) == FROM_VERSION


def test_apply_touches_nothing_when_launchd_never_forgets_the_old_job(
    tmp_path: Path, phases: list[str]
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # A job launchd still holds at the deadline is not a stopped engine: moving
    # its env out from under it, or starting into the refusal, are both worse
    # than reporting a stop that did not complete.
    engine.teardown_polls_after_bootout = 10_000

    result = _run(engine, op, state, receipt_path)

    assert result.phase == "failed"
    assert "did not stop" in (result.error or "")
    assert phases == ["stopping", "failed"]
    assert _env_version(engine.live_env) == FROM_VERSION
    assert not (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()


def test_local_opener_bypasses_the_system_proxy() -> None:
    # urllib's default opener honours the macOS system proxy settings, so on a
    # Mac configured with one every loopback probe would go through a proxy
    # that may not resolve `localhost` — and from a rollback that reads as
    # "the restored engine never came back". An empty `ProxyHandler` registers
    # no proxy at all, so the opener only knows how to open a URL directly.
    opener = engine_update._LOCAL_OPENER
    assert not [
        h for h in opener.handlers if isinstance(h, urllib.request.ProxyHandler)
    ]
    for protocol in ("http", "https"):
        assert not [
            h
            for h in opener.handle_open.get(protocol, [])
            if isinstance(h, urllib.request.ProxyHandler)
        ]
    # Both helpers default to it, so the proxy cannot be reintroduced for one
    # and forgotten for the other.
    for helper in (engine_update._post_json, engine_update._get_json):
        assert helper.__kwdefaults__["opener"] == opener.open  # type: ignore[index]


def test_status_prints_new_phases(capsys: pytest.CaptureFixture[str]) -> None:
    write_operation(
        Operation(
            id=f"20260925T100000-{TO_VERSION}",
            phase="rolled_back",
            from_version=FROM_VERSION,
            to_version=TO_VERSION,
            started_at="2026-09-25T10:00:00+00:00",
            updated_at="2026-09-25T10:01:00+00:00",
            error="boom",
            stage_dir="/home/u/.local/state/ciaobot/updates/1.2.3",
        )
    )

    assert main(["status"]) == 0

    out = capsys.readouterr().out
    assert out.strip() == (
        f"rolled_back {TO_VERSION} in /home/u/.local/state/ciaobot/updates/{TO_VERSION}: boom"
    )


# ── startup recovery and the plist↔receipt pre-flight (#609) ───────────
#
# A reboot, a logout or a killed updater job can leave the record in a post-move
# phase with the env moved aside and nothing resuming it. Recovery is two halves
# of the same shape as the apply: the in-process entry (from `ciao/main.py`)
# recognises the record and bootstraps the detached job, and the job does the
# rollback. That split is the point — the engine cannot boot itself out and
# restore the env it is running out of — so the first test asserts the entry
# does exactly two launchctl calls and touches no file.
#
# launchd, the service starter, the engine's HTTP surface, the clock and sleep
# are all doubles, and the updater-loaded check is injected, so nothing here can
# reach a real launchd or move a real environment.


def test_recover_interrupted_apply_bootstraps_a_detached_recovery_job(
    tmp_path: Path,
) -> None:
    op, state, _, engine = _interrupted(tmp_path, "swapping")

    result = _handoff(engine, state)

    assert result is not None
    # The record is left exactly as it was: the job that owns it now, not this
    # process, and the operator sees a real outcome rather than a guess.
    assert result.phase == "swapping"
    assert read_operation(state) == result

    plist_path = state / UPDATER_PLIST_NAME
    assert [call[0] for call in engine.launchctl_calls] == ["bootout", "bootstrap"]
    assert engine.booted_out(UPDATER_LABEL)
    assert Path(engine.launchctl_calls[-1][-1]) == plist_path
    plist = plistlib.loads(plist_path.read_bytes())
    # The same one-shot, abandon-process-group job the 1.x apply uses, in its
    # recovery role — the one that survives the bootout of the engine.
    assert plist["Label"] == UPDATER_LABEL
    assert plist["RunAtLoad"] is True
    assert plist["KeepAlive"] is False
    assert plist["AbandonProcessGroup"] is True
    assert plist["ProgramArguments"] == [
        op.env_python,
        "-I",
        "-m",
        "ciao.engine_update",
        "run-recover",
        "--operation",
        op.id,
    ]

    # Nothing was stopped and nothing was moved in the engine's own process: it
    # is the job that boots `com.ciao.server` out and puts the env back.
    assert not engine.booted_out(SERVER_LABEL)
    assert engine.starts == 0
    assert engine.up is True
    assert not engine.live_env.exists()
    assert (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()


@pytest.mark.parametrize(
    "phase", ["staged", "applying", "stopping", "applied", "failed", "rolled_back"]
)
def test_recover_interrupted_apply_is_a_noop_for_terminal_or_pre_move_phases(
    tmp_path: Path, phase: str
) -> None:
    _, state, _, engine = _staged(tmp_path, phase=phase)

    assert _handoff(engine, state) is None

    # `stopping` is in this list on purpose: the env has not moved yet, and a
    # rollback that "restored" it would delete the only working copy of the
    # engine. The terminal phases are outcomes, not interrupted transactions.
    assert engine.launchctl_calls == []
    assert not (state / UPDATER_PLIST_NAME).exists()
    assert _env_version(engine.live_env) == FROM_VERSION
    record = read_operation(state)
    assert record is not None
    assert record.phase == phase


def test_recover_interrupted_apply_defers_to_a_loaded_updater(tmp_path: Path) -> None:
    op, state, _, engine = _interrupted(tmp_path, "swapping")

    # The injected double answers "a swap is running" — the check reads the
    # loaded job's pid, not merely that launchd still knows the job, because a
    # one-shot job stays loaded after it dies
    # (`test_run_recover_recovers_after_a_killed_updater_job` is the other half).
    result = _handoff(engine, state, updater_loaded=lambda: True)

    # The engine being up says nothing about whether the apply is still running:
    # the swap belongs to a sibling job that may well be mid-swap right now, and
    # two rollbacks over one env is the race recovery exists to prevent.
    assert result is not None
    assert result.phase == "swapping"
    assert read_operation(state) == result
    assert engine.launchctl_calls == []
    assert not (state / UPDATER_PLIST_NAME).exists()
    assert engine.up is True
    assert (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()
    assert not engine.live_env.exists()


def test_recover_interrupted_apply_records_a_job_that_will_not_load(
    tmp_path: Path,
) -> None:
    op, state, _, engine = _interrupted(tmp_path, "swapping")

    def launchctl(args: list[str]) -> subprocess.CompletedProcess[str]:
        engine.launchctl_calls.append(list(args))
        if args[0] == "bootstrap":
            return subprocess.CompletedProcess(args, 113, "", "Load failed: 5: Input/output error")
        return subprocess.CompletedProcess(args, 0, "", "")

    result = _handoff(engine, state, launchctl=launchctl)

    # The phase stays an interrupted swap, so the next boot tries again, and the
    # reason is on the record because a record that says nothing is what leaves
    # an operator guessing why nothing happened.
    assert result is not None
    assert result.phase == "swapping"
    assert "recovery job did not start" in result.error
    assert "Input/output error" in result.error
    assert read_operation(state) == result
    assert not engine.booted_out(SERVER_LABEL)
    assert not engine.live_env.exists()


def test_recover_apply_rolls_back_an_interrupted_swap(
    tmp_path: Path, phases: list[str]
) -> None:
    op, state, receipt_path, engine = _interrupted(tmp_path, "swapping")
    previous_receipt = Path(op.previous_receipt).read_bytes()

    result = _recover_apply(engine, op, state, receipt_path)

    assert result.phase == "rolled_back"
    # The record says this was a recovery, so an operator reading
    # `ciao update status` is not told an update was applied.
    assert "interrupted during recovery" in result.error
    assert f"rolled back to {FROM_VERSION}" in result.error
    assert read_operation(state) == result
    assert phases[-2:] == ["rolling_back", "rolled_back"]

    # The engine was stopped first, the way the forward path stops it: its
    # install watcher would otherwise relaunch into a half-swapped env.
    assert engine.booted_out(SERVER_LABEL)
    # The env on disk is the install the operator was running before the swap.
    assert _env_version(engine.live_env) == FROM_VERSION
    assert not (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()
    # The receipt names that install again, and the operator gets a running
    # engine back rather than a stopped one.
    assert receipt_path.read_bytes() == previous_receipt
    assert engine.starts == 1
    assert engine.up is True
    # Recovery restores; it never re-runs the swap (that is what moving the
    # staged env is for, and recovery has no network to resolve with).
    assert engine.run_calls == []


def test_recover_apply_reports_a_rollback_failure(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _interrupted(tmp_path, "swapping")
    # The restore is the one move a recovery cannot survive losing, so simulate
    # exactly that: the move back into place fails while everything unrelated
    # still works. Recovery runs unattended, so the outcome has to be a record
    # the operator can act on, not an exception nobody is left to read.
    (tmp_path / "gone").write_text("not a directory", encoding="utf-8")
    write_receipt(
        InstallReceipt(
            version=FROM_VERSION,
            executable=str(tmp_path / "bin" / "ciao"),
            python=str(tmp_path / "gone" / "ciaobot" / "bin" / "python"),
            service_backend="launchd",
            service_label=SERVER_LABEL,
            installed_at="2026-09-25T16:00:00+00:00",
            uv="/fake/uv",
        ),
        receipt_path,
    )

    result = _recover_apply(engine, op, state, receipt_path)

    assert result.phase == "rollback_failed"
    assert "restore the previous env" in result.error
    assert read_operation(state) == result
    # Still a returned record rather than an exception, and a running engine
    # attempted: a stopped engine is a worse outcome than a broken one.
    assert engine.starts == 1


def test_recover_apply_reports_missing_receipt(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _interrupted(tmp_path, "swapping")
    # The receipt the rollback is built from is gone, so there is no live env to
    # put back. The reason belongs on the record, and the files stay as they
    # are: nothing is touched on the way to that answer.
    receipt_path.unlink()

    result = _recover_apply(engine, op, state, receipt_path)

    assert result.phase == "rollback_failed"
    assert "no install receipt" in result.error
    assert read_operation(state) == result
    # Nothing was launched, stopped or started: this branch only reports. The
    # record it left is terminal, so the agent's next tick stands down over it
    # and retires itself.
    assert engine.changed_jobs() == []
    assert engine.starts == 0
    assert (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()
    assert not engine.live_env.exists()


def test_run_apply_refuses_plist_that_runs_another_env(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # A Ciaobot.app installed over a terminal install, or a hand-edited plist:
    # the receipt names one env and the loaded job runs another, so the swap
    # would replace an env the service is not using.
    program = tmp_path / "elsewhere" / "ciaobot" / "bin" / "python"
    _write_server_plist(program)

    result = _run(engine, op, state, receipt_path)

    assert result.phase == "failed"
    assert "not the receipt's environment" in result.error
    # Both sides of the disagreement are named, so the operator knows which
    # interpreter is loaded and which env the receipt is about.
    assert str(program) in result.error
    assert str(engine.live_env) in result.error
    assert read_operation(state) == result
    # Admission is reopened: the foreground half already closed it, and nothing
    # else would.
    assert engine.posts == [f"{BASE}/api/admin/drain/cancel"]
    # Nothing was stopped and nothing was moved — the refusal is the pre-flight's
    # whole answer, so there is nothing to roll back. The only launchctl call is
    # the pre-flight's own read-only question about the loaded job.
    assert engine.changed_jobs() == []
    assert not engine.booted_out(SERVER_LABEL)
    assert engine.starts == 0
    assert _env_version(engine.live_env) == FROM_VERSION
    assert [c for c in engine.run_calls if "tool" in c] == []


def test_run_apply_allows_a_missing_server_plist(
    tmp_path: Path, phases: list[str]
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # A service that has not been loaded yet is not a disagreement: the
    # rollback's own start step is what registers it again.
    assert not _server_plist_path().exists()

    result = _run(engine, op, state, receipt_path)

    assert result.phase == "applied"
    assert read_operation(state) == result
    # The check ran before the stop, so the apply got past it: the first phase
    # `run_apply` itself writes is `stopping`, and the bootout that goes with it
    # happened.
    assert phases[0] == "stopping"
    assert engine.booted_out(SERVER_LABEL)
    assert engine.starts == 1


# ── the durable recovery agent and the loaded-job pre-flight (review round 1) ──
#
# Two things the first round of this issue got wrong, both about *where* a
# recovery runs rather than *what* it does. The window the recovery exists for
# begins when the live env is renamed aside, and at that point
# `com.ciao.server`'s program is a file that does not exist: launchd cannot
# start the engine, so the startup hook that was supposed to finish the swap
# cannot run at all. The net under a swap therefore has to be launchd's own
# job, installed before the engine is ever stopped and re-checked on an
# interval — a `com.ciao.recover` LaunchAgent that runs the same `run-recover`
# from the staged interpreter. And once it is that job, the answers it gives
# while a swap is in flight are its own: standing down, posting nothing, and not
# retiring itself over the one window it exists for.
#
# launchd, the service starter, the engine's HTTP surface, the clock and sleep
# are doubles throughout, and `acquire_lock` in these tests is the real lock —
# no real launchd, no real env and no socket is touched.


def test_a_rolled_back_swap_retires_the_recovery_agent(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    _install_recovery_agent(state, op)

    result = _run(engine, op, state, receipt_path, run=_broken_probe(engine))

    assert result.phase == "rolled_back"
    # The env is whole again and the record says so, so the net has nothing left
    # to guard.
    assert engine.booted_out(RECOVER_LABEL)
    assert not (state / RECOVER_PLIST_NAME).exists()
    assert not _login_recover_plist().exists()


def test_run_recover_rolls_back_a_swap_with_no_live_env(
    tmp_path: Path, phases: list[str]
) -> None:
    # The crash window this whole job exists for: `live_env` is renamed to
    # `previous-env` and `uv` has not recreated it, so the engine's own program
    # is missing and nothing inside the engine could start. Asserted from the
    # recovery command's own entry, as the durable agent runs it.
    op, state, receipt_path, engine = _interrupted(tmp_path, "swapping")
    _install_recovery_agent(state, op)
    assert not engine.live_env.exists()
    posts: list[str] = []

    result = _recover_apply(
        engine, op, state, receipt_path, http_post=_recorder(posts)
    )

    assert result is not None
    assert result.phase == "rolled_back"
    assert "interrupted during recovery" in result.error
    assert read_operation(state) == result
    assert phases == ["rolling_back", "rolled_back"]
    # The install the operator was running is back, and they get a running engine.
    assert _env_version(engine.live_env) == FROM_VERSION
    assert not (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()
    assert engine.starts == 1
    assert engine.up is True
    # It never drained anything, so it cancels nothing: a cancel here would
    # reopen an admission it never closed, while a swap may be draining.
    assert posts == []
    # And it retires itself, so the next login does not load a net for a
    # transaction that is over.
    assert engine.booted_out(RECOVER_LABEL)
    assert not (state / RECOVER_PLIST_NAME).exists()
    assert not _login_recover_plist().exists()


def test_run_recover_stands_down_while_a_swap_is_in_flight(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _interrupted(tmp_path, "swapping")
    _install_recovery_agent(state, op)
    posts: list[str] = []
    # A live swap holds the lock, which is the ordinary state of the world for
    # the first tick after the agent is installed.
    handle = acquire_lock(state)
    try:
        result = _recover_apply(
            engine,
            op,
            state,
            receipt_path,
            launchctl=_running_updater(engine, running=True),
            http_post=_recorder(posts),
        )
    finally:
        release_lock(handle)

    assert result is None
    # Nothing is rolled back over a swap that is still running: that is the race
    # the durable agent exists beside, not inside.
    assert not engine.booted_out(SERVER_LABEL)
    assert engine.starts == 0
    assert engine.up is True
    assert not engine.live_env.exists()
    assert (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()
    # The record belongs to the swap in flight: not read, not written.
    assert read_operation(state) == op
    # No cancel, even though a drain may be open: it is not this job's to close.
    assert posts == []
    # And the net stays loaded, because this tick is the *normal* case and the
    # next one is 30 seconds away. Retiring here would leave no net at all for
    # the crash the agent was installed to catch.
    assert (state / RECOVER_PLIST_NAME).exists()
    assert not engine.booted_out(RECOVER_LABEL)


def test_run_recover_recovers_after_a_killed_updater_job(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _interrupted(tmp_path, "swapping")
    _install_recovery_agent(state, op)
    # The crash the durable agent is installed for: the updater job died, and a
    # one-shot LaunchAgent stays *loaded* in launchd after its process exits. A
    # check that read "loaded" as "running" would stand down here for ever, and
    # the machine would stay exactly as broken as it is now. Its lock went with
    # the process, so recovery owns the record.
    result = _recover_apply(
        engine,
        op,
        state,
        receipt_path,
        launchctl=_running_updater(engine, running=False),
    )

    assert result is not None
    assert result.phase == "rolled_back"
    assert _env_version(engine.live_env) == FROM_VERSION
    assert engine.starts == 1


def test_run_recover_stands_down_for_a_running_updater(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _interrupted(tmp_path, "swapping")
    _install_recovery_agent(state, op)
    # The belt to the lock: `run_apply` holds the lock for its whole swap, so an
    # updater that is *running* while this job holds it means the two are not the
    # process one would assume. Rolling back over a live swap is the one thing
    # this job must never do, so it stands down and tries again in 30 seconds.
    # The double's arguments name `run-apply`: a live swap is what the pid plus
    # that verb together mean, and both are needed — see the next test.
    result = _recover_apply(
        engine,
        op,
        state,
        receipt_path,
        launchctl=_running_updater(engine, running=True),
    )

    assert result is None
    assert read_operation(state) == op
    assert not engine.booted_out(SERVER_LABEL)
    assert engine.starts == 0
    assert not engine.live_env.exists()
    assert (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()
    # Standing down is not standing down for good: the net is still there.
    assert (state / RECOVER_PLIST_NAME).exists()
    assert not engine.booted_out(RECOVER_LABEL)


def test_run_recover_does_not_stand_down_against_itself(
    tmp_path: Path, phases: list[str]
) -> None:
    op, state, receipt_path, engine = _interrupted(tmp_path, "swapping")
    # The whole startup fast path, as launchd runs it. The engine comes back with
    # a stranded swap, bootstraps `com.ciao.updater` in `run-recover` mode, and
    # that job is the process that executes `recover_apply` — under the label the
    # stand-down check reads. `launchctl print` therefore reports *its own* live
    # pid back to it, and a check that asked only "is anything running under
    # com.ciao.updater?" would stand this job down against itself, boot nothing
    # out and restore nothing: the machine stays exactly as broken as it is, on
    # every path where the engine comes back (which is the whole path this
    # feature is for).
    assert _handoff(engine, state) is not None
    plist = plistlib.loads((state / UPDATER_PLIST_NAME).read_bytes())
    assert "run-recover" in plist["ProgramArguments"]

    result = _recover_apply(
        engine,
        op,
        state,
        receipt_path,
        launchctl=_updater_running_its_own_plist(engine, state),
    )

    assert result is not None
    assert result.phase == "rolled_back"
    assert "interrupted during recovery" in result.error
    assert read_operation(state) == result
    assert phases == ["rolling_back", "rolled_back"]
    # The env the operator was running is back, the engine was stopped before it
    # was touched, and they get a running engine.
    assert _env_version(engine.live_env) == FROM_VERSION
    assert not (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()
    assert engine.booted_out(SERVER_LABEL)
    assert engine.starts == 1
    assert engine.up is True


@pytest.mark.parametrize(
    "running,arguments,expected",
    [
        (True, _RUN_APPLY_ARGUMENTS, True),
        # This process, under the same label. A recovery that stands down here
        # strands the machine, so it has to read the verb as well as the pid.
        (True, ("-I", "-m", "ciao.engine_update", "run-recover", "--operation", "x"), False),
        # A one-shot job stays loaded after it dies: no pid, no swap in flight.
        (False, _RUN_APPLY_ARGUMENTS, False),
        # Nothing usable rendered at all. The lock this job already holds is the
        # real guard, and answering True would strand every interrupted swap.
        (True, None, False),
    ],
    ids=["live-swap", "live-recovery", "dead-job", "no-arguments"],
)
def test_swap_in_flight_reads_the_loaded_job_arguments(
    running: bool, arguments: tuple[str, ...] | None, expected: bool
) -> None:
    printed = subprocess.CompletedProcess(
        ["print"], 0, _updater_print(running, arguments), ""
    )

    def launchctl(_args: list[str]) -> subprocess.CompletedProcess[str]:
        return printed

    assert MacUpdateHost(launchctl=launchctl, uid=501).swap_in_flight() is expected


def test_swap_in_flight_is_false_for_a_job_launchd_does_not_have() -> None:
    def launchctl(args: list[str]) -> subprocess.CompletedProcess[str]:
        return subprocess.CompletedProcess(
            args,
            113,
            "",
            f'Could not find service "{UPDATER_LABEL}" in domain for uid: 501',
        )

    # A job launchd has never heard of cannot be running a swap, and answering
    # True here would strand every interrupted swap on a machine whose updater
    # never loaded.
    assert MacUpdateHost(launchctl=launchctl, uid=501).swap_in_flight() is False


@pytest.mark.parametrize("settled", ["applied", "rollback_failed"])
def test_run_recover_stands_down_for_a_settled_record(
    tmp_path: Path, settled: str
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    op.phase = settled
    op.error = "already over"
    write_operation(op, state)
    _install_recovery_agent(state, op)
    posts: list[str] = []

    result = _recover_apply(
        engine, op, state, receipt_path, http_post=_recorder(posts)
    )

    # The transaction settled itself while the agent was starting. A rollback now
    # would undo an outcome the operator already has.
    assert result is None
    assert read_operation(state) == op
    assert posts == []
    assert not engine.booted_out(SERVER_LABEL)
    assert engine.starts == 0
    assert _env_version(engine.live_env) == FROM_VERSION
    # Nothing left to recover, so the net comes down: bootout *and* the plists, or
    # the next login loads a job for a transaction that is over.
    assert engine.changed_jobs() == [["bootout", f"gui/501/{RECOVER_LABEL}"]]
    assert not (state / RECOVER_PLIST_NAME).exists()
    assert not _login_recover_plist().exists()


@pytest.mark.parametrize(
    "wrong_id,stale", [(True, False), (False, True)], ids=["wrong-id", "no-record"]
)
def test_recover_apply_ignores_a_missing_or_wrong_operation(
    tmp_path: Path, wrong_id: bool, stale: bool
) -> None:
    op, state, receipt_path, engine = _interrupted(tmp_path, "swapping")
    _install_recovery_agent(state, op)
    if wrong_id:
        # A newer update has taken the record over, so the record describes a
        # different operation than the plist names. `op` itself is left alone:
        # it is what the recovery command is asked for.
        write_operation(replace(op, id="20260101T000000-9.9.9"), state)
    else:
        (state / OPERATION_NAME).unlink()
    posts: list[str] = []

    result = _recover_apply(
        engine, op, state, receipt_path, http_post=_recorder(posts)
    )

    # A record this job has no business rewriting, and no record at all, are the
    # same answer: there is nothing here to undo. No phase of its own, no
    # exception, and — because it never drained anything — no cancel POST that
    # would reopen an admission belonging to whatever update is in flight.
    assert result is None
    assert posts == []
    assert not engine.booted_out(SERVER_LABEL)
    assert engine.starts == 0
    assert engine.up is True
    assert not engine.live_env.exists()
    assert (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()
    if wrong_id:
        record = read_operation(state)
        assert record is not None
        assert record.id == "20260101T000000-9.9.9"
    else:
        assert read_operation(state) is None
    # Only a plist that is stale in the sense that *nothing* replaced it may
    # retire itself. A stale one-shot whose operation a newer update has taken
    # over would be taking the newer net down with it — the same label, the same
    # two plists, and the only recovery for the update actually in flight.
    if stale:
        # The plist named an operation that is not there, so it is stale. Both
        # copies go: a login-time copy left behind would load a job for a
        # transaction that is over.
        assert engine.changed_jobs() == [["bootout", f"gui/501/{RECOVER_LABEL}"]]
        assert not (state / RECOVER_PLIST_NAME).exists()
        assert not _login_recover_plist().exists()
    else:
        # The net belongs to the update in flight now, so it stays up: the stale
        # job keeps answering for its own retired id until the newer one settles.
        assert engine.changed_jobs() == []
        assert (state / RECOVER_PLIST_NAME).exists()
        assert _login_recover_plist().exists()


@pytest.mark.parametrize("phase", ["swapping", "starting", "verifying_start"])
@pytest.mark.parametrize(
    "new_receipt", [False, True], ids=["old-receipt", "new-receipt"]
)
def test_run_recover_replaces_a_recreated_live_env(
    tmp_path: Path, phase: str, new_receipt: bool
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase=phase)
    previous_receipt = Path(op.previous_receipt).read_bytes()
    # `uv` got as far as recreating the env, which is the crash this is about:
    # the old install is retained under `previous-env` *and* a new live env is on
    # disk, so "is the live env gone?" cannot tell whether the move happened.
    update_host._move_env(engine.live_env, Path(op.stage_dir) / PREVIOUS_ENV_NAME)
    _write_env(engine.live_env, TO_VERSION)
    installed = read_receipt(receipt_path)
    assert installed is not None
    if new_receipt:
        # `run_apply` rewrites the receipt at `starting`, so a crash after that
        # leaves the new version named by both the receipt and the env on disk.
        write_receipt(
            replace(installed, version=TO_VERSION, previous_version=FROM_VERSION),
            receipt_path,
        )

    result = _recover_apply(engine, op, state, receipt_path)

    # The retained previous env is the evidence the move completed, so the
    # half-installed env is replaced rather than left in place beside a receipt
    # that no longer describes it.
    assert result is not None
    assert result.phase == "rolled_back"
    assert _env_version(engine.live_env) == FROM_VERSION
    assert not (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()
    assert receipt_path.read_bytes() == previous_receipt
    assert engine.starts == 1
    assert engine.up is True


def test_recover_interrupted_apply_never_raises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, state, _, engine = _staged(tmp_path, phase="swapping")

    def exploding_reader(state_dir: Path | None = None) -> Operation:
        raise OSError("the state dir is unreadable in a way nobody predicted")

    monkeypatch.setattr(engine_update, "read_operation", exploding_reader)

    # This runs inside the engine's startup, before the server binds. A
    # bookkeeping failure there must not be a reason the engine does not come
    # up, so the answer is "nothing was recovered" rather than an exception.
    assert _handoff(engine, state) is None
    assert engine.launchctl_calls == []
    assert not (state / UPDATER_PLIST_NAME).exists()
    assert not (state / RECOVER_PLIST_NAME).exists()
    assert _env_version(engine.live_env) == FROM_VERSION
    assert engine.starts == 0
    assert engine.up is True


def test_run_apply_refuses_when_the_loaded_job_runs_another_env(tmp_path: Path) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # The plist on disk agrees with the receipt: a reinstall, or an operator who
    # re-pointed the file. launchd loaded the job before that edit, so the
    # service actually running is the stale one, and reading the file would let
    # the swap replace an env nothing is using.
    _write_server_plist(engine.live_env / "bin" / "python")
    program = tmp_path / "elsewhere" / "ciaobot" / "bin" / "python"

    result = _run(
        engine, op, state, receipt_path, launchctl=_loaded_job(engine, program)
    )

    assert result.phase == "failed"
    assert "not the receipt's environment" in result.error
    assert str(program) in result.error
    assert str(engine.live_env) in result.error
    assert read_operation(state) == result
    assert engine.posts == [f"{BASE}/api/admin/drain/cancel"]
    assert engine.changed_jobs() == []
    assert not engine.booted_out(SERVER_LABEL)
    assert engine.starts == 0
    assert _env_version(engine.live_env) == FROM_VERSION
    assert engine.run_calls == []


def test_run_apply_allows_a_loaded_job_that_runs_the_receipt_env(
    tmp_path: Path,
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # The reverse disagreement: the plist on disk is the stale one, and the job
    # launchd is running uses the env the receipt names. That is the service the
    # swap exists for, so refusing would break an install the operator has
    # already put right.
    _write_server_plist(tmp_path / "elsewhere" / "ciaobot" / "bin" / "python")

    result = _run(
        engine,
        op,
        state,
        receipt_path,
        launchctl=_loaded_job(engine, engine.live_env / "bin" / "python"),
    )

    assert result.phase == "applied"
    assert read_operation(state) == result
    assert _env_version(engine.live_env) == TO_VERSION
    assert engine.booted_out(SERVER_LABEL)
    assert engine.starts == 1


def test_run_apply_allows_a_server_plist_that_runs_the_receipt_entry_point(
    tmp_path: Path,
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # The install `install-engine.sh` actually produces, and the one the feature
    # exists for. `uv tool install` puts the interpreter in the tool env
    # (`live_env`) and the entry point in `~/.local/bin` (the receipt's
    # `executable`), then `ciao setup --python "$ciao"` points the LaunchAgent at
    # that entry point — outside the env, and a symlink into it. Accepting only
    # the env directory refused every healthy terminal install: the update never
    # ran at all, and the operator was told the service ran the wrong env.
    entry_point = _entry_point(tmp_path, engine.live_env / "bin" / "ciao")
    assert not entry_point.is_relative_to(engine.live_env)
    assert read_receipt(receipt_path).executable == str(entry_point)
    _write_server_plist(entry_point)

    result = _run(engine, op, state, receipt_path)

    # Through the pre-flight, all the way to the new engine: the swap is the only
    # thing that makes the receipt's own entry point worth re-pointing.
    assert result.phase == "applied"
    assert read_operation(state) == result
    assert _env_version(engine.live_env) == TO_VERSION
    assert engine.booted_out(SERVER_LABEL)
    assert engine.starts == 1
    # The install is put in place, entry points and all: the entry point the
    # loaded job runs is the one the swap had to re-point.
    assert (tmp_path / "bin" / "ciao").resolve() == engine.live_env / "bin" / "ciao"


def test_run_apply_allows_a_loaded_job_that_runs_the_receipt_entry_point(
    tmp_path: Path,
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # The same install, answered by launchd instead of by the plist on disk: the
    # job is loaded, and what it runs is the receipt's entry point. The two
    # answers are the same fact read two ways, so the pre-flight has to agree
    # with itself about both.
    entry_point = _entry_point(tmp_path, engine.live_env / "bin" / "ciao")
    _write_server_plist(tmp_path / "elsewhere" / "ciaobot" / "bin" / "python")

    result = _run(
        engine, op, state, receipt_path, launchctl=_loaded_job(engine, entry_point)
    )

    assert result.phase == "applied"
    assert read_operation(state) == result
    assert _env_version(engine.live_env) == TO_VERSION
    assert engine.starts == 1


def test_run_apply_still_refuses_an_entry_point_the_receipt_does_not_name(
    tmp_path: Path,
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # Accepting the receipt's entry point must not accept any entry point: another
    # install's `bin/ciao`, linking into an env this receipt knows nothing about,
    # is exactly the disagreement the pre-flight is for.
    _entry_point(tmp_path, engine.live_env / "bin" / "ciao")
    other = _entry_point(
        tmp_path / "other", tmp_path / "other" / "ciaobot" / "bin" / "ciao"
    )
    _write_server_plist(other)

    result = _run(engine, op, state, receipt_path)

    assert result.phase == "failed"
    assert "not the receipt's environment" in result.error
    assert str(other) in result.error
    assert engine.changed_jobs() == []
    assert engine.run_calls == []


# ── the hosted loaded job: the native host serving the receipt's install ──
#
# Once the installer selects the native host, `com.ciao.server` runs
# `Ciaobot Server serve --python <interpreter>`. The host executable is not
# part of the receipt's install, so the agreement has to resolve the interpreter
# the host serves; the interpreter is what names the engine install the job runs.


def test_run_apply_allows_a_hosted_job_serving_the_receipt_env(
    tmp_path: Path,
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # The loaded job is the native host serving the env the receipt names. The
    # swap is exactly what this transaction is for, so the pre-flight must agree
    # even though the program the job runs is the host, not the env.
    _write_server_plist(tmp_path / "elsewhere" / "ciaobot" / "bin" / "python")

    result = _run(
        engine,
        op,
        state,
        receipt_path,
        launchctl=_loaded_hosted_job(engine, engine.live_env / "bin" / "python"),
    )

    assert result.phase == "applied", result.error
    assert read_operation(state) == result
    assert _env_version(engine.live_env) == TO_VERSION
    assert engine.booted_out(SERVER_LABEL)
    assert engine.starts == 1


def test_run_apply_refuses_a_hosted_job_serving_a_foreign_env(
    tmp_path: Path,
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # The host is loaded, but it serves an env this receipt knows nothing about:
    # the swap would replace an env nothing is using, which is the disagreement
    # the pre-flight exists for. The host executable itself is never the answer.
    _write_server_plist(engine.live_env / "bin" / "python")
    elsewhere = tmp_path / "elsewhere" / "ciaobot" / "bin" / "python"

    result = _run(
        engine,
        op,
        state,
        receipt_path,
        launchctl=_loaded_hosted_job(engine, elsewhere),
    )

    assert result.phase == "failed"
    assert "not the receipt's environment" in result.error
    # Both the served interpreter and the host it runs under are named, so the
    # operator can tell which installed host is pointing where.
    assert str(elsewhere) in result.error
    assert "Ciaobot Server" in result.error
    assert engine.changed_jobs() == []
    assert not engine.booted_out(SERVER_LABEL)
    assert engine.starts == 0
    assert engine.run_calls == []


def test_a_hosted_command_with_a_non_python_interpreter_refuses(
    tmp_path: Path,
) -> None:
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    # The hosted shape requires `--python` to name a python interpreter; the
    # parser refuses anything else. A host pointed at some other executable is
    # therefore not a shape this pre-flight can agree about, and the refusal is
    # the loaded host not running the receipt's install — never a silent pass.
    def launchctl(args: list[str]) -> subprocess.CompletedProcess[str]:
        if args[0] == "print" and args[-1].endswith(SERVER_LABEL):
            host_path = "/Applications/Ciaobot Server.app/Contents/MacOS/Ciaobot Server"
            return subprocess.CompletedProcess(
                args,
                0,
                f"{SERVER_LABEL} = {{\n"
                "\tstate = running\n"
                f"\tprogram = {host_path}\n"
                "\targuments = {\n"
                f"\t\t{host_path}\n"
                "\t\tserve\n"
                "\t\t--python\n"
                "\t\t/bin/sh\n"
                "\t}\n"
                "}\n",
                "",
            )
        return engine.launchctl(args)

    result = _run(engine, op, state, receipt_path, launchctl=launchctl)

    assert result.phase == "failed"
    assert "not the receipt's environment" in result.error
    assert engine.changed_jobs() == []
    assert engine.starts == 0


def test_a_loaded_revision_one_host_is_refused_without_touching_anything(
    tmp_path: Path,
) -> None:
    # A revision-1 host still loaded under the hosted command serves the
    # receipt's own env, but the executable it runs is the retired name. The
    # parser no longer accepts that name, so the pre-flight must refuse the swap
    # rather than read the job as agreeing, and nothing may be changed.
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    launchctl = _loaded_hosted_job(
        engine, engine.live_env / "bin" / "python", executable="CiaobotServerHost"
    )

    result = _run(engine, op, state, receipt_path, launchctl=launchctl)

    assert result.phase == "failed"
    assert "not the receipt's environment" in result.error
    assert engine.changed_jobs() == []
    assert not engine.booted_out(SERVER_LABEL)
    assert engine.starts == 0
    assert engine.run_calls == []
    assert _env_version(engine.live_env) == FROM_VERSION


def test_an_ordinary_engine_update_leaves_the_host_definition_and_bytes_untouched(
    tmp_path: Path,
) -> None:
    # D2: an ordinary engine update must never rebuild or replace an installed
    # host. The transaction moves the *engine* env; nothing here writes or moves
    # the service definition (the hosted command) or the host bundle.
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    host_bundle = tmp_path / "Applications" / "Ciaobot Server.app"
    executable = host_bundle / "Contents" / "MacOS" / "Ciaobot Server"
    executable.parent.mkdir(parents=True, exist_ok=True)
    executable.write_bytes(b"the installed host bytes")
    definition_plist = _write_server_plist(executable)
    definition_before = definition_plist.read_bytes()
    host_before = executable.read_bytes()
    # The launchctl answers the hosted command serving the receipt's env, so the
    # pre-flight agrees and the swap proceeds.
    launchctl = _loaded_hosted_job(engine, engine.live_env / "bin" / "python")

    result = _run(engine, op, state, receipt_path, launchctl=launchctl)

    assert result.phase == "applied", result.error
    assert _env_version(engine.live_env) == TO_VERSION
    # The hosted definition and the host bundle are exactly as they were: the
    # engine env moved, the host did not.
    assert definition_plist.read_bytes() == definition_before
    assert executable.read_bytes() == host_before


def test_a_failed_hosted_update_rolls_back_to_the_same_hosted_state(
    tmp_path: Path,
) -> None:
    # D2 rollback: nothing about the host changes on the failure path either. The
    # engine env is put back; the hosted definition and host bytes are untouched.
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    host_bundle = tmp_path / "Applications" / "Ciaobot Server.app"
    executable = host_bundle / "Contents" / "MacOS" / "Ciaobot Server"
    executable.parent.mkdir(parents=True, exist_ok=True)
    executable.write_bytes(b"the installed host bytes")
    definition_plist = _write_server_plist(executable)
    definition_before = definition_plist.read_bytes()
    host_before = executable.read_bytes()
    launchctl = _loaded_hosted_job(engine, engine.live_env / "bin" / "python")

    result = _run(
        engine,
        op,
        state,
        receipt_path,
        launchctl=launchctl,
        run=_broken_probe(engine),
    )

    assert result.phase == "rolled_back", result.error
    assert _env_version(engine.live_env) == FROM_VERSION
    assert definition_plist.read_bytes() == definition_before
    assert executable.read_bytes() == host_before


def test_an_ordinary_engine_update_leaves_the_direct_definition_untouched(
    tmp_path: Path,
) -> None:
    # D2 on the direct shape: the service definition runs the engine directly
    # (`<env>/bin/python -m ciao.cli ...`), with no native host. The swap moves
    # the *engine* env and must leave the service definition bytes exactly as
    # they were. A direct-loaded job is recognised through the `server_command`
    # seam.
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    definition_plist = _write_server_plist(engine.live_env / "bin" / "python")
    definition_before = definition_plist.read_bytes()

    result = _run(
        engine,
        op,
        state,
        receipt_path,
        launchctl=_loaded_job(engine, engine.live_env / "bin" / "python"),
    )

    assert result.phase == "applied", result.error
    assert _env_version(engine.live_env) == TO_VERSION
    # The definition that named the engine is not the transaction's to rewrite:
    # the engine env moved underneath it, the definition bytes did not change.
    assert definition_plist.read_bytes() == definition_before


def test_a_failed_direct_update_rolls_back_to_the_same_definition(
    tmp_path: Path,
) -> None:
    # The rollback half of the direct-path D2 property: the engine env is put
    # back, and the direct service definition is left byte-for-byte as it was.
    op, state, receipt_path, engine = _staged(tmp_path, phase="applying")
    definition_plist = _write_server_plist(engine.live_env / "bin" / "python")
    definition_before = definition_plist.read_bytes()

    result = _run(
        engine,
        op,
        state,
        receipt_path,
        launchctl=_loaded_job(engine, engine.live_env / "bin" / "python"),
        run=_broken_probe(engine),
    )

    assert result.phase == "rolled_back", result.error
    assert _env_version(engine.live_env) == FROM_VERSION
    assert definition_plist.read_bytes() == definition_before


def test_service_disagreement_none_stays_evidence_of_nothing() -> None:
    # `None` from the host means it could not tell, which never refuses an
    # update; the rollback's own start step is the answer for a job that is not
    # loaded.
    class _NoCommand:
        def server_command(self) -> tuple[str, ...] | None:
            return None

    host = cast(UpdateHost, _NoCommand())
    assert (
        engine_update._service_disagreement(
            Path("/a/tools/ciaobot"), executable="/a/bin/ciao", host=host
        )
        == ""
    )


def test_service_disagreement_reads_a_direct_program_unchanged() -> None:
    # A direct loaded command still compares its program, not its arguments.
    class _Direct:
        def server_command(self) -> tuple[str, ...] | None:
            return ("/a/tools/ciaobot/bin/python", "-m", "ciao.cli", "run")

    host = cast(UpdateHost, _Direct())
    assert (
        engine_update._service_disagreement(
            Path("/a/tools/ciaobot"), executable="/a/bin/ciao", host=host
        )
        == ""
    )


@pytest.mark.parametrize(
    "printed,expected",
    [
        (
            "com.ciao.server = {\n\tprogram = /a/b/bin/python\n\targuments = {\n\t\t-m\n\t}\n}",
            "/a/b/bin/python",
        ),
        (
            "com.ciao.server = {\n\tprogram = ( /a/b/bin/python -m ciao.main )\n}",
            "/a/b/bin/python",
        ),
        ("com.ciao.server = {\n\tprogram = {\n\t\t/a/b/bin/python\n\t}\n}", "/a/b/bin/python"),
        # A multi-line list keeps a spaced element whole, as the arguments do.
        (
            "com.ciao.server = {\n\tprogram = {\n\t\t/a/my env/bin/python\n\t}\n}",
            "/a/my env/bin/python",
        ),
        # A scalar program keeps its spaces: the native host lives inside
        # `Ciaobot Server.app`, and a token split would truncate it at the bundle
        # name before any agreement could see the interpreter it serves.
        (
            'com.ciao.server = {\n\tprogram = "/Applications/Ciaobot Server.app/Contents/MacOS/Ciaobot Server"\n}',
            "/Applications/Ciaobot Server.app/Contents/MacOS/Ciaobot Server",
        ),
        ("com.ciao.server = {\n\tstate = running\n\tpid = 7\n}", None),
        ("", None),
    ],
)
def test_loaded_program_argument_reads_launchctl_output(
    printed: str, expected: str | None
) -> None:
    # The formats launchd has used for a loaded job's program, and the two answers
    # that must never refuse an update: no program, and no output at all.
    assert update_host._loaded_program_argument(printed) == expected


@pytest.mark.parametrize(
    "printed,expected",
    [
        # launchd's one-argument-per-line block: the layout that preserves a
        # spaced host path and a spaced served-interpreter path.
        (
            "com.ciao.server = {\n\targuments = {\n"
            "\t\t/Applications/Ciaobot Server.app/Contents/MacOS/Ciaobot Server\n"
            "\t\tserve\n\t\t--python\n\t\t/tools/my env/bin/python\n\t}\n}",
            [
                "/Applications/Ciaobot Server.app/Contents/MacOS/Ciaobot Server",
                "serve",
                "--python",
                "/tools/my env/bin/python",
            ],
        ),
        # Older single-line shapes carry no spaces in their tokens and are read
        # as whitespace-separated tokens, exactly as before.
        (
            "com.ciao.server = {\n\targuments = ( -I -m ciao.main )\n}",
            ["-I", "-m", "ciao.main"],
        ),
        # A single-line list is that line only, never the key printed after it.
        (
            "com.ciao.server = {\n\targuments = ( -I -m ciao.main )\n\tpid = 7\n}",
            ["-I", "-m", "ciao.main"],
        ),
        # An element on the line that opens the block is an element, and quotes
        # come off exactly as they do from a scalar program, so the fold in
        # `_loaded_server_command` compares like with like.
        (
            "com.ciao.server = {\n\targuments = ( \"/Applications/Ciaobot Server.app/x\"\n"
            "\t\tserve\n\t\t--python\n\t\t\"/tools/my env/bin/python\"\n\t)\n}",
            ["/Applications/Ciaobot Server.app/x", "serve", "--python", "/tools/my env/bin/python"],
        ),
        # Only the block's own delimiters come off, so an element that ends in a
        # bracket of its own keeps it.
        (
            "com.ciao.server = {\n\targuments = {\n\t\t/tools/env (copy)/bin/python\n"
            "\t\t-m\n\t}\n}",
            ["/tools/env (copy)/bin/python", "-m"],
        ),
        ("com.ciao.server = {\n\tstate = running\n}", []),
    ],
)
def test_loaded_arguments_reads_a_jobs_arguments(
    printed: str, expected: list[str]
) -> None:
    assert macos_service.launchctl_print_list(printed, "arguments") == expected


@pytest.mark.parametrize(
    "printed,expected",
    [
        # launchd's own shape for a loaded job: one argument per line in a block.
        (
            "com.ciao.updater = {\n\targuments = {\n\t\t-I\n\t\t-m\n"
            "\t\tciao.engine_update\n\t\trun-recover\n\t}\n}",
            ["-I", "-m", "ciao.engine_update", "run-recover"],
        ),
        # Other versions: the whole list on the key's own line, braces or parens.
        (
            "com.ciao.updater = {\n\targuments = { -I -m ciao.engine_update run-apply }\n}",
            ["-I", "-m", "ciao.engine_update", "run-apply"],
        ),
        (
            "com.ciao.updater = {\n\targuments = ( -I -m ciao.engine_update run-apply )\n}",
            ["-I", "-m", "ciao.engine_update", "run-apply"],
        ),
        # A key launchd did not render at all answers nothing, so a recovery is
        # never stood down on evidence that was never there.
        ("com.ciao.updater = {\n\tpid = 4242\n}", []),
    ],
)
def test_loaded_tokens_reads_a_jobs_arguments(
    printed: str, expected: list[str]
) -> None:
    assert macos_service.launchctl_print_tokens(printed, "arguments") == expected


def test_the_receipt_entry_point_is_compared_resolved(tmp_path: Path) -> None:
    # `bin/ciao` is a link into the tool env, and the directory holding it is
    # routinely reached through a link of its own — `/var` → `/private/var` under
    # a macOS test, a relocated `$HOME` on a real machine. Comparing the two
    # paths as text would refuse the install the receipt names; comparing what
    # they point at does not.
    env = tmp_path / "tools" / "ciaobot"
    (env / "bin").mkdir(parents=True)
    (env / "bin" / "ciao").write_text("#!/bin/sh\n", encoding="utf-8")
    executable = _entry_point(tmp_path, env / "bin" / "ciao")
    alias = tmp_path / "alias"
    alias.unlink(missing_ok=True)
    alias.symlink_to(tmp_path / "bin")
    spelled_differently = alias / "ciao"
    assert str(spelled_differently) != str(executable)
    assert engine_update._runs_the_receipt_install(spelled_differently, env, executable)
    # The interpreter inside the env agrees too, by the env half of the check.
    assert engine_update._runs_the_receipt_install(
        env / "bin" / "python", env, executable
    )
    # And another install's entry point is still a disagreement, link or not.
    other = _entry_point(
        tmp_path / "other", tmp_path / "other" / "env" / "bin" / "ciao"
    )
    assert engine_update._runs_the_receipt_install(other, env, executable) is False


def test_pick_wheel_ignores_installer_artifacts(tmp_path: Path) -> None:
    # #2483: a manifest that lists the installer scripts still yields exactly one
    # wheel to the updater, because the updater filters by kind.
    wheel_path = tmp_path / "ciaobot-1.2.3-py3-none-any.whl"
    wheel_path.write_bytes(b"w")
    installer = tmp_path / "install.sh"
    installer.write_bytes(b"#!/bin/sh\n")
    wheel = artifact_entry(wheel_path, kind="wheel")
    raw = json.dumps(
        build_manifest(
            "1.2.3",
            [artifact_entry(installer, kind="installer", platform="macos"), wheel],
            created="2026-09-25T10:00:00+00:00",
        )
    ).encode()
    priv, public_key, key_id = _keypair()

    manifest = verify_manifest(raw, _sign(raw, priv, key_id), public_key)

    assert engine_update._pick_wheel(manifest) == wheel
