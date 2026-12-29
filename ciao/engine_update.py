"""The receiving half of an engine update transaction (#562, #3130 P6).

2.0 keeps only what a 1.x install needs to hop onto 2.x: the detached
``run-apply`` and ``run-recover`` jobs the 1.x updater launches from the staged
environment, the operation record they read and write, the lock, and startup
recovery of an interrupted swap. Staging and applying an update are no longer
done here: on macOS the app updates the engine itself, and on Linux the
installer does.

The transaction is one state machine with two halves, split by who can
survive what. :func:`run_apply` owns the downtime once the swap has begun: a
*detached* updater job running from the staged env, outside the engine's own
supervisor job and outside the env it replaces, so the swap, the readiness
check and the rollback all survive the engine being stopped.

Which job owns the swap, how the engine is stopped and what a staged
environment looks like are not this transaction's business: they are answered
by an :class:`~ciao.update_host.UpdateHost`, so the state machine below is the
same on every platform and names no supervisor of its own (#856).
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import http.client
import json
import logging
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import IO, Any, Callable, Protocol

from ciao import install_receipt, macos_service
from ciao.os_support.locks import lock_exclusive, unlock
from ciao.os_support.private import make_private, mkstemp_private
from ciao.server_host import ServerHostError, parse_service_command
from ciao.update_host import (
    RECOVER_LABEL,
    UPDATER_LABEL,
    Launchctl,
    UpdateHost,
    current_update_host,
    default_update_host,
)

logger = logging.getLogger(__name__)

# `verifying` is the manifest/digest check of the staging half, so the
# post-start readiness check gets its own name: an operator reading the record
# must be able to tell "we have not confirmed the download" from "the new
# engine is up and answering".
PHASES = (
    "resolving",
    "downloading",
    "verifying",
    "staging",
    "staged",
    "draining",
    "applying",
    "stopping",
    "swapping",
    "starting",
    "verifying_start",
    "applied",
    "rolling_back",
    "rolled_back",
    "rollback_failed",
    "failed",
)
PREVIOUS_RECEIPT_NAME = "previous-receipt.json"
OPERATION_NAME = "operation.json"
LOCK_NAME = "update.lock"
# The two job names this transaction hands work to — the one-shot that owns the
# swap and the durable recovery net — belong to the update host, which is what
# owns those jobs; they are imported here because this module names them when it
# tells an operator that a recovery is deferring to a swap still running.
#
# `SERVER_LABEL` is the label the installer registered for the engine's own
# service. Imported, not re-spelled: a second literal here would drift silently
# from the one the receipt and the installer both use. It is the default for a
# refusal message only: a host that knows its install's label names that one
# (#2240), so the message names the job the operator's machine actually runs.
SERVER_LABEL = macos_service.SERVER_LABEL
# The live env renamed aside, kept until the next update succeeds, so exactly
# one rollback generation is retained.
PREVIOUS_ENV_NAME = "previous-env"
_CHUNK = 1 << 20
# For the GET probes only (`_get_json`): they go to a local service answering
# from a warm page cache, and no answer within this time means "not up", which
# is itself the answer the caller wants.
_HTTP_TIMEOUT = 5.0
# The drain and cancel POSTs reach an engine that is busy by definition while
# it drains. The handler only does in-memory work, so 30s tolerates an event
# loop stall without hiding a dead engine. It matches `_STOP_TIMEOUT` and
# `_LOCK_TIMEOUT`.
_DRAIN_REQUEST_TIMEOUT = 30.0
_POLL_INTERVAL = 1.0
_STOP_TIMEOUT = 30.0
_READY_TIMEOUT = 120.0
_LOCK_TIMEOUT = 30.0
# Every loopback probe in this module is to the engine on *this* machine, so
# none of them may be routed through the system HTTP proxy: urllib honours the
# macOS proxy settings, and a Mac configured with one (a PAC URL, a corporate
# VPN) can turn a healthy engine into a probe that never answers — which, from
# a rollback, means `rollback_failed`. An empty `ProxyHandler` disables the
# lookup for this opener alone and changes nothing else about the process.
_LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

Runner = Callable[..., subprocess.CompletedProcess[str]]


class PostJson(Protocol):
    """POST one drain-handshake request to the engine and return its JSON answer.

    ``body`` is the JSON request body; every drain request names its owner.
    """

    def __call__(self, url: str, body: dict[str, Any] | None = None) -> dict[str, Any]: ...


GetJson = Callable[[str], "dict[str, Any] | None"]
Sleep = Callable[[float], None]
Clock = Callable[[], float]
# `ServiceResult` in production, a stub with the same `.ok` in tests: the only
# field this module reads is `ok`.
ServiceStarter = Callable[[], Any]
Opener = Callable[..., Any]



class UpdateError(RuntimeError):
    """An update could not be staged. The reason is safe to show an operator."""


class UpdateInProgress(UpdateError):
    """Another staging run holds the lock, so this one must not start."""


def default_state_dir() -> Path:
    """Where update state lives: beside the receipt, outside every env.

    The receipt's directory is already the one place on disk that survives a
    runtime swap and is not owned by any workspace, so the update state joins
    it rather than inventing a second root.
    """
    from ciao.install_receipt import default_receipt_path

    return default_receipt_path().parent / "updates"


@dataclass
class Operation:
    """The durable record of one staging run, rewritten at every phase.

    ``env_freeze`` is what the staged environment was resolved to, recorded
    while it is still only a directory nobody runs. The apply moves that very
    env rather than resolving anything, so it is audit-only; a record written
    before the field existed reads as ``""``.
    """

    id: str
    phase: str
    from_version: str
    to_version: str
    started_at: str
    updated_at: str
    error: str = ""
    stage_dir: str = ""
    wheel: str = ""
    wheel_sha256: str = ""
    env_python: str = ""
    env_freeze: str = ""
    previous_receipt: str = ""


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


def _operation_path(state_dir: Path) -> Path:
    return state_dir / OPERATION_NAME


def read_operation(state_dir: Path | None = None) -> Operation | None:
    """Return the current operation record, or None when there is none.

    Fail-safe like the receipt: a missing, unreadable or non-object file means
    "no record" rather than an exception, because the UI reads this on its own
    schedule and must not break on a half-written document.
    """
    path = _operation_path(state_dir or default_state_dir())
    try:
        raw = path.read_text(encoding="utf-8")
    except (OSError, ValueError):
        return None
    try:
        parsed: Any = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(parsed, dict):
        return None
    data: dict[str, Any] = parsed
    fields = {name: str(data.get(name, "")) for name in Operation.__dataclass_fields__}
    if not fields["id"] or fields["phase"] not in PHASES:
        return None
    return Operation(**fields)


def write_operation(op: Operation, state_dir: Path | None = None) -> None:
    """Persist ``op`` atomically at 0600, so a reader never sees half a record.

    A unique temp name (``mkstemp``) because the UI may read the record while a
    run rewrites it, and a fixed name would let two writers collide on it.
    """
    target = _operation_path(state_dir or default_state_dir())
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = mkstemp_private(dir=target.parent, prefix=f".{target.name}.", suffix=".tmp")
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(json.dumps(asdict(op), indent=2, sort_keys=True) + "\n")
        make_private(tmp)
        os.replace(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)


# The 1.x stager named each env `stage-<operation id>` directly under the updates
# state dir (the v1.10.0 record pinned in tests/test_engine_update_hop_contract.py).
STAGE_DIR_PREFIX = "stage-"


def _contained_stage_dir(raw: str, state_dir: Path) -> Path | None:
    """Return the recorded env path only when it is a plain ``stage-*`` child of ``state_dir``.

    Nothing is resolved, so nothing can be redirected: the path must be absolute,
    its parent must be the state dir exactly as written (which rules out ``..``,
    the state dir itself, its parents, nested directories and any intermediate
    symlink), its name must carry the stage prefix, and it must not be a symlink.
    """
    if not raw:
        return None
    candidate = Path(raw)
    if not candidate.is_absolute() or candidate.parent != state_dir:
        return None
    name = candidate.name
    if not name.startswith(STAGE_DIR_PREFIX) or name == STAGE_DIR_PREFIX:
        return None
    if candidate.is_symlink():
        return None
    return candidate


def retire_staged(state_dir: Path | None = None) -> bool:
    """Discard a ``staged`` record that nothing will ever apply, and its env.

    The 1.x updater staged a 2.0 env and wrote a ``staged`` record, then was
    removed; nothing else retires that record. Only the ``staged`` phase is
    touched: a record that reached ``draining`` or later is in flight or
    half-applied and belongs to :func:`recover_interrupted_apply`. The directory
    must be a direct ``stage-*`` child of the state dir (see
    :func:`_contained_stage_dir`), and the record is removed after it, so an
    interrupted run is simply retried. Returns True when a record was removed;
    False when there was nothing to do, the record was refused, another update
    holds the lock, or the filesystem refused an operation.

    Never raises: ``status`` is read by the 0.5.x app and the startup path must
    not fail on a stale record, so an ``OSError`` is logged at INFO and answered
    False.
    """
    root = state_dir or default_state_dir()
    try:
        return _retire_staged(root)
    except OSError as exc:
        logger.info("Could not discard the staged engine update: %s", exc)
        return False


def _retire_staged(root: Path) -> bool:
    if root.is_symlink():
        logger.info("Update state dir is a symlink; leaving staged updates alone")
        return False
    first = read_operation(root)
    if first is None or first.phase != "staged":
        return False
    try:
        handle = acquire_lock(root)
    except UpdateInProgress:
        return False
    try:
        op = read_operation(root)
        if op is None or op.phase != "staged":
            return False
        target = _contained_stage_dir(op.stage_dir, root)
        # INFO, not WARNING: `status` is polled by the 0.5.x app, which reads
        # stderr as part of its answer, and a refused record is still printed.
        if target is None:
            logger.info(
                "Staged update %s does not name a stage dir in the update state dir; leaving it",
                op.id,
            )
            return False
        if target.exists() and not target.is_dir():
            logger.info("Staged update %s is not a directory; leaving it", op.id)
            return False
        if target.is_dir():
            shutil.rmtree(target)
        _operation_path(root).unlink(missing_ok=True)
        logger.info("Discarded staged update %s that was never applied", op.id)
        return True
    finally:
        release_lock(handle)


def acquire_lock(state_dir: Path | None = None) -> IO[str]:
    """Take the exclusive update lock, or raise ``UpdateInProgress``.

    ``LOCK_EX | LOCK_NB``: a second run must fail fast rather than queue behind
    the first one, because the second one would then stage over a staging area
    the first still owns. The handle is returned open and unlocked-on-close by
    the kernel; callers pass it to :func:`release_lock`.
    """
    root = state_dir or default_state_dir()
    root.mkdir(parents=True, exist_ok=True)
    handle = open(root / LOCK_NAME, "a+", encoding="utf-8", newline="")
    try:
        lock_exclusive(handle.fileno(), blocking=False)
    except OSError as exc:
        handle.close()
        raise UpdateInProgress(
            "another engine update is already in progress"
        ) from exc
    return handle


def release_lock(handle: IO[str]) -> None:
    """Drop the update lock and close its handle. Safe to call once."""
    try:
        unlock(handle.fileno())
    except OSError:
        pass
    handle.close()


def _sha256(path: Path) -> tuple[str, int]:
    """Streamed digest and size, so a large wheel is never held in memory."""
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(_CHUNK), b""):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def _pick_wheel(manifest: dict[str, Any]) -> dict[str, Any]:
    """The single ``kind == "wheel"`` artifact in a verified manifest."""
    artifacts: list[Any] = manifest["artifacts"]
    wheels = [a for a in artifacts if a.get("kind") == "wheel"]
    if len(wheels) != 1:
        raise UpdateError(
            f"expected exactly one wheel in the release manifest, found {len(wheels)}"
        )
    wheel: dict[str, Any] = wheels[0]
    return wheel


def _reason(exc: BaseException) -> str:
    """The operator-facing explanation of ``exc``, subprocess output included.

    ``run(..., check=True)`` reports only "returned non-zero exit status 1";
    uv's own reason is in the captured output, and dropping it is what makes a
    failed update unexplainable from the record. ``BaseException`` because an
    interrupted drain (Ctrl-C, or one of the signals the update host turns into
    one) is recorded through this too.
    """
    message = str(exc)
    if isinstance(exc, subprocess.CalledProcessError):
        detail = (exc.stderr or exc.stdout or "").strip()
        if detail:
            message = f"{message}: {detail[-2000:]}"
    return message


def _decode_body(raw: bytes) -> dict[str, Any]:
    parsed: Any = json.loads(raw.decode("utf-8"))
    return parsed if isinstance(parsed, dict) else {}


def _post_json(
    url: str,
    body: dict[str, Any] | None = None,
    *,
    opener: Opener = _LOCAL_OPENER.open,
) -> dict[str, Any]:
    """POST ``body`` (or an empty body) to ``url`` and return the JSON object answer.

    ``opener`` is a parameter so the failure-injection tests never open a
    socket. The timeout is ``_DRAIN_REQUEST_TIMEOUT`` because the callers are
    talking to an engine that is busy draining, so a slow answer is not yet a
    dead one.
    """
    data = b"" if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(url, method="POST", data=data)
    with opener(request, timeout=_DRAIN_REQUEST_TIMEOUT) as response:
        return _decode_body(response.read())


def _get_json(
    url: str, *, opener: Opener = _LOCAL_OPENER.open
) -> dict[str, Any] | None:
    """GET ``url`` and decode a JSON object, or None for any failure at all.

    None rather than an exception, because "the engine is not answering" is a
    normal state in this module and not an error: it is how the updater learns
    the server is gone, and how a drain poll survives the engine dying while it
    waits.
    """
    try:
        with opener(url, timeout=_HTTP_TIMEOUT) as response:
            return _decode_body(response.read())
    except Exception:  # noqa: BLE001 — unreachability is an answer here
        return None


def _no_answer(step: str) -> str:
    return (
        f"the running engine did not answer the {step} within "
        f"{int(_DRAIN_REQUEST_TIMEOUT)}s (it may be busy); nothing was stopped or swapped"
    )


def _http_error_detail(exc: urllib.error.HTTPError) -> str:
    """``": <error>"`` from a JSON error body, or ``""`` when there is none."""
    try:
        error = _decode_body(exc.read()).get("error")
    except (OSError, ValueError):
        return ""
    return f": {error}" if isinstance(error, str) else ""


def _drain_request(
    post: PostJson, url: str, step: str, owner: str
) -> dict[str, Any]:
    """POST one drain-handshake request, failing with a reason that names ``step``.

    ``owner`` names the operation claiming the drain; the engine refuses a
    request without one.
    """
    try:
        return post(url, {"owner": owner})
    except urllib.error.HTTPError as exc:
        raise UpdateError(
            f"the running engine refused the {step} (HTTP {exc.code}{_http_error_detail(exc)})"
        ) from exc
    except TimeoutError as exc:
        raise UpdateError(_no_answer(step)) from exc
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, TimeoutError):
            raise UpdateError(_no_answer(step)) from exc
        raise UpdateError(
            f"could not reach the running engine for the {step}: {exc.reason}"
        ) from exc
    except (OSError, http.client.HTTPException, ValueError) as exc:
        raise UpdateError(
            f"the running engine gave no usable answer to the {step}: {exc}"
        ) from exc


def drain_owner_for(operation_id: str, explicit: str = "") -> str:
    """The owner an update's drain carries: the coordinator's, else its own id.

    The coordinator (automatic update) claims with the operation id, so the
    default is that same id and the detached job agrees with it.
    """
    return explicit or operation_id


def _reopen_admission(post: PostJson, base: str, owner: str) -> str:
    """Undo a drain and return why it failed, or ``""`` when it landed.

    ``owner`` is the operation the drain belongs to. The engine refuses a
    cancel from any other owner, which is the point: a stale child must not
    reopen admission under work a newer claim is waiting on.

    The engine is either unreachable — in which case it is refusing nothing —
    or wedged, in which case the cancel is exactly what a retry needs. Neither
    is worth masking the real failure for, so this never raises; the caller
    appends the returned text to the reason it records.
    """
    try:
        _drain_request(post, f"{base}/api/admin/drain/cancel", "drain cancel", owner)
    except Exception as exc:  # noqa: BLE001 — best effort by definition
        return str(exc)
    return ""


def _advance_ignoring_failure(advance: Callable[[str], None], phase: str) -> None:
    """Advance the record, swallowing a write that cannot land.

    A record write fails on a full disk, on a read-only state directory, on a
    vanished parent — and the most likely way to get there is the same full
    disk that broke the swap in the first place. A phase write is bookkeeping,
    so losing one must never cost the operator the thing the phase describes:
    a rollback that never runs, or an update that is rolled back after it has
    already passed readiness. The caller keeps its own outcome either way.
    """
    try:
        advance(phase)
    except Exception:  # noqa: BLE001 — bookkeeping must not escalate
        pass


def _start_best_effort(start: ServiceStarter) -> None:
    """Start the engine without caring whether it worked.

    Only used where nothing was ever swapped: the engine was never taken down
    for good, so a start that fails is its own state to report, and must not
    escalate into a rollback of files that never moved.
    """
    try:
        start()
    except Exception:  # noqa: BLE001 — the recorded reason is the real one
        pass


def _require_started(result: Any) -> None:
    """Raise unless the service starter reported success."""
    if not bool(result.ok):
        detail = str(getattr(result, "message", "") or "").strip()
        raise UpdateError(detail or "the engine service did not start")


def _wait_until_unreachable(
    get: GetJson, url: str, timeout: float, sleep: Sleep, clock: Clock
) -> bool:
    """Wait for the engine to stop answering. False when it is still up."""
    deadline = clock() + timeout
    while True:
        if get(url) is None:
            return True
        if clock() >= deadline:
            return False
        sleep(_POLL_INTERVAL)


def _wait_until_ready(
    get: GetJson,
    url: str,
    version: str,
    timeout: float,
    sleep: Sleep,
    clock: Clock,
    *,
    subject: str,
) -> None:
    """Wait for the engine to report ``version`` *and* be ready, or raise.

    Both conditions, because each alone lies: the right version answering
    ``/api/startup-status`` can still be mid-import, and a ready engine is the
    only evidence the swap produced a working install.
    """
    deadline = clock() + timeout
    while True:
        body = get(url) or {}
        if body.get("version") == version and body.get("overall_ready") is True:
            return
        if clock() >= deadline:
            raise UpdateError(
                f"{subject} did not report {version} and ready within {int(timeout)}s"
            )
        sleep(_POLL_INTERVAL)


def _prune_previous_envs(root: Path, op: Operation) -> None:
    """Drop the ``previous-env`` of every *other* staged update.

    This update's own copy stays: it is the one generation a rollback can use,
    and it is not superseded until a later update succeeds. Removing it here
    would leave a successful update with nothing to fall back to.
    """
    keep = os.path.abspath(op.stage_dir)
    try:
        children = list(root.iterdir())
    except OSError:
        return
    for child in children:
        if not child.is_dir() or os.path.abspath(child) == keep:
            continue
        shutil.rmtree(child / PREVIOUS_ENV_NAME, ignore_errors=True)


def _previous_receipt(op: Operation) -> install_receipt.InstallReceipt | None:
    """The install ``previous-receipt.json`` describes, if it still reads."""
    path = (
        Path(op.previous_receipt)
        if op.previous_receipt
        else Path(op.stage_dir) / PREVIOUS_RECEIPT_NAME
    )
    return install_receipt.read_receipt(path)


def _acquire_lock_waiting(root: Path, sleep: Sleep, clock: Clock) -> IO[str]:
    """Take the lock the foreground half is still holding, or give up.

    The foreground step releases the lock just before it returns, so the updater
    routinely finds it held: that is the handoff, not contention, and it is why
    this waits. A genuinely concurrent second update still times out rather
    than queueing behind a swap that may roll back under it.
    """
    deadline = clock() + _LOCK_TIMEOUT
    while True:
        try:
            return acquire_lock(root)
        except UpdateInProgress:
            if clock() >= deadline:
                raise
            sleep(_POLL_INTERVAL)


def _rollback(
    op: Operation,
    *,
    receipt: install_receipt.InstallReceipt,
    receipt_path: Path | None,
    live_env: Path,
    previous_env: Path,
    env_moved: bool,
    bin_dir: Path,
    wheel: Path,
    status_url: str,
    host: UpdateHost,
    get: GetJson,
    start: ServiceStarter,
    sleep: Sleep,
    clock: Clock,
) -> list[str]:
    """Put the previous env, receipt and engine back; return what could not be.

    Every step runs even after an earlier one failed. A rollback that stops at
    the first problem leaves an engine that is neither the old version nor the
    new one, which is the outcome rollback exists to prevent, so the service is
    started last and unconditionally: the operator gets a running engine even
    when the environment behind it could not be restored.

    The env is only touched when it was actually moved. A move that failed
    half-way is the one case where the live env is still the install the
    operator is running, and "restoring" it would mean deleting the only
    working copy — so in that case the rollback restarts the engine and
    verifies it, and does nothing else.
    """
    errors: list[str] = []

    def step(name: str, action: Callable[[], Any]) -> None:
        try:
            action()
        except Exception as exc:  # noqa: BLE001 — recorded, never raised
            errors.append(f"{name}: {exc}")

    stopped = False
    try:
        stopped = bool(host.stop_engine())
    except Exception as exc:  # noqa: BLE001 — recorded, never raised
        errors.append(f"stop the engine: {exc}")
    # Stopping the engine returns before its supervisor has finished with the
    # job, and the forward path already waits for the engine to stop before
    # touching a file. Starting it again in that window is the race
    # retired app installer also had to handle: a service start that lands
    # while the old process is still there comes back with a stale environment.
    # The answer is ignored — an engine that is still up is started anyway below —
    # but waiting costs one probe.
    step(
        "wait for the engine to stop",
        lambda: _wait_until_unreachable(get, status_url, _STOP_TIMEOUT, sleep, clock),
    )
    if env_moved and not stopped:
        # A host that could not confirm the stop must not have its env deleted
        # or renamed from under it. Nothing is touched, the receipt included,
        # and the record says so; `previous-env` is still on disk, so the
        # recovery task retries the whole rollback on its next tick (see
        # `_restore_pending`).
        errors.append(
            "the engine did not stop, so the environment and receipt were left in "
            "place for the recovery task to retry"
        )
    elif env_moved:
        step(
            "remove the half-installed env",
            lambda: shutil.rmtree(live_env, ignore_errors=True),
        )
        step("restore the previous env", lambda: host.move_env(previous_env, live_env))
        # The env is back in the place the forward path took it from, so
        # whatever named the *new* env there has to be named the old one again.
        # On macOS that is a rename and a rename breaks nothing; a host that
        # rebuilds the env rather than renaming it has launchers to re-place.
        step(
            "re-point the entry points",
            lambda: host.after_env_restored(live_env, bin_dir=bin_dir, wheel=wheel),
        )
    if stopped or not env_moved:
        step(
            "restore the receipt",
            lambda: install_receipt.write_receipt(
                _previous_receipt(op) or receipt, receipt_path
            ),
        )
    step("start the engine", lambda: _require_started(start()))
    step(
        "verify the restored engine",
        lambda: _wait_until_ready(
            get,
            status_url,
            op.from_version,
            _READY_TIMEOUT,
            sleep,
            clock,
            subject="the restored engine",
        ),
    )
    return errors


def _runs_the_receipt_install(
    program: Path, live_env: Path, executable: str | Path | None
) -> bool:
    """Whether ``program`` is part of the install the receipt names.

    Two shapes, and the README install has both. `uv tool install` puts the
    interpreter inside the tool env (`live_env`) and the `ciao` entry point
    *beside* it in `~/.local/bin`; the retired installer then ran
    `ciao setup --python "$ciao"`, so the LaunchAgent's `ProgramArguments[0]` is
    that bin entry point — the receipt's own `executable`, and outside the env.
    Both belong to the one install: `run_apply` re-points the entry-point links
    in that entry point's directory on every swap. Accepting only the env would
    refuse every healthy terminal install, which is the install the feature
    exists for.

    The executable is compared resolved, because that entry point is a symlink
    into the tool env on a real install and comparing the link would refuse the
    install it names.
    """
    if program.is_relative_to(live_env):
        return True
    if not executable:
        return False
    return program.resolve() == Path(executable).resolve()


def _service_disagreement(
    live_env: Path,
    *,
    executable: str | Path | None = None,
    host: UpdateHost,
) -> str:
    """Why the loaded service does not run ``live_env``, or ``""``.

    The swap replaces the env the receipt names, so it only means anything if
    that is the env the service is actually running: a Ciaobot.app installed
    over a terminal install, or a hand-edited service definition, leaves the
    receipt and the loaded job disagreeing, and the swap would then replace an
    env nothing is using. Checked before anything moves, so the refusal costs
    the operator a re-apply and not their install.

    ``host.server_command()`` is the platform's own answer to "what is it
    actually running", which is the one question that matters: a supervisor
    loads a job once, so a definition rewritten afterwards describes the next
    boot while the running service still executes the old one. ``None`` means
    the host could not tell, which is evidence of nothing.

    The loaded command has two shapes, and agreement is about the engine install
    each actually runs (see :func:`_runs_the_receipt_install`):

    * a **direct** command — ``python -m ciao.cli run|supervise`` or ``ciao
      run|supervise`` — runs the engine out of its own program, so the program
      is the install to compare;
    * a **hosted** command — ``Ciaobot Server serve --python <interpreter>``
      — runs the native host, which is *not* part of the receipt's install and
      must never be mistaken for it. The engine install it runs is the
      interpreter it serves, so `parse_service_command` resolves that and the
      agreement is the served interpreter, not the host executable.

    Nothing the host reports is treated as a disagreement but an install
    outside the receipt's: a service that is not loaded yet is restored by the
    rollback's own start step.
    """
    command = host.server_command()
    if command is None:
        return ""
    # The install's own job, not the default label: an isolated install runs
    # beside the operator's engine and the refusal has to name the job it saw.
    label: str = getattr(host, "label", SERVER_LABEL)
    try:
        parsed = parse_service_command(command)
    except ServerHostError:
        # Not a shape the parser knows. That is the direct case below with the
        # program at argv[0]; a malformed *hosted* command still falls through
        # to the same refusal, because the host executable is not the receipt's
        # install.
        parsed = None
    if parsed is not None and parsed.mode == "hosted":
        served = parsed.python
        if _runs_the_receipt_install(Path(served), live_env, executable):
            return ""
        return (
            f"the loaded {label} runs {parsed.program} serving {served}, "
            f"not the receipt's environment {live_env}; point the host at the "
            "install the receipt names, or reinstall, then apply again"
        )
    program = command[0]
    if _runs_the_receipt_install(Path(program), live_env, executable):
        return ""
    return (
        f"the loaded {label} runs {program}, not the receipt's "
        f"environment {live_env}; point the LaunchAgent at the install the "
        "receipt names, or reinstall, then apply again"
    )


def run_apply(
    operation_id: str,
    *,
    drain_owner: str = "",
    state_dir: Path | None = None,
    port: int | None = None,
    http_post: PostJson | None = None,
    http_get: GetJson | None = None,
    launchctl: Launchctl | None = None,
    run: Runner = subprocess.run,
    start_service: ServiceStarter | None = None,
    uid: int | None = None,
    sleep: Sleep = time.sleep,
    clock: Clock = time.monotonic,
    receipt_path: Path | None = None,
    host: UpdateHost | None = None,
) -> Operation:
    """Stop, swap, start, verify — or roll back. Runs in the updater job.

    The detached half of the apply, launched by the 1.x apply through the
    update host's supervisor. It stops the engine before touching a file, because
    the engine's own 60-second file watcher would otherwise restart a half-swapped
    environment, then renames the live env aside, re-points the durable recovery
    agent at the env it just set aside, moves the staged env into its place,
    rewrites the receipt, starts the service and waits for the target version to
    answer.

    Nothing here resolves a dependency: the environment the swap installs is the
    one the 1.x staging built and verified, moved rather than rebuilt
    (#611). That is what makes an apply work with no network at all, and what
    makes "apply what was verified" true rather than nearly true.

    Nothing here raises once the engine is down: every failure is answered by a
    rollback and a persisted phase, because the process that has to survive this
    one dying is the operator's terminal, not the job. Everything that refuses
    *before* the engine is stopped reopens admission on the way out, because
    the foreground half has already closed it and nothing else would.
    """
    drain_owner = drain_owner_for(operation_id, drain_owner)
    root = state_dir or default_state_dir()
    root.mkdir(parents=True, exist_ok=True)
    post = http_post or _post_json
    get = http_get or _get_json
    platform = host or default_update_host(launchctl=launchctl, uid=uid, sleep=sleep)
    start = start_service or platform.start_engine
    base = f"http://localhost:{platform.engine_port() if port is None else port}"
    status_url = f"{base}/api/startup-status"

    try:
        handle = _acquire_lock_waiting(root, sleep, clock)
    except UpdateInProgress:
        # The handoff lost to a second update. The engine is still running and
        # still drained, and this job is the only thing that knows it, so the
        # cancel goes out before the failure propagates.
        _reopen_admission(post, base, drain_owner)
        raise
    try:
        op = read_operation(root)
        if op is None or op.id != operation_id:
            # A record describing a different update is not this job's to
            # rewrite, so this is the one failure with no phase of its own.
            # The engine is still up and still drained: reopen admission
            # before it propagates.
            _reopen_admission(post, base, drain_owner)
            raise UpdateError(f"no staged update with id {operation_id!r}")
        if op.phase != "applying":
            _reopen_admission(post, base, drain_owner)
            raise UpdateError(f"update {operation_id} is {op.phase}, not applying")

        def advance(phase: str) -> None:
            op.phase = phase
            op.updated_at = _now()
            write_operation(op, root)

        def record(message: str) -> Operation:
            op.phase = "failed"
            op.error = message
            op.updated_at = _now()
            try:
                write_operation(op, root)
            except OSError:
                # A record write fails on a full disk, which is one of the
                # things that brings a run here in the first place. The
                # refusal is still real, so it is returned either way.
                pass
            # Every pre-flight refusal lands here with the engine still up and
            # still drained by the foreground half, and nothing else reopens
            # it. Past the stop there is nothing left to reopen: the cancel is a
            # no-op against a dead engine, which is started again either way.
            _reopen_admission(post, base, drain_owner)
            return op

        # Pre-flight, while the engine is still serving: every one of these
        # refuses before anything has moved, so a `failed` record is the whole
        # answer and there is nothing to roll back.
        receipt = install_receipt.read_receipt(receipt_path)
        if receipt is None:
            return record("no install receipt; there is no installed env to replace")
        if not op.wheel or not Path(op.wheel).is_file():
            return record("the staged wheel is gone; nothing to install")
        if _sha256(Path(op.wheel))[0] != op.wheel_sha256:
            # Re-checked here, while the engine still serves, because a host
            # that rebuilds the env installs from this file: what it installs
            # must be what staging verified against the signed manifest.
            return record(
                "the staged wheel no longer matches the digest recorded when it "
                "was staged; stage the update again"
            )
        if not op.env_python or not Path(op.env_python).exists():
            return record("the staged environment is gone; nothing to install")
        if receipt.version != op.from_version:
            # The install is not the one this update was staged against — the
            # user reinstalled in between. Applying would silently downgrade
            # the new install, and rolling back would restore a receipt that
            # no longer describes what is on disk.
            return record(
                f"the installed engine is {receipt.version}, but this update was "
                f"staged from {op.from_version}; stage the update again"
            )

        live_env = Path(receipt.python).parent.parent
        bin_dir = Path(receipt.executable).parent
        wheel = Path(op.wheel)
        # Before anything moves: the swap is only meaningful against the env the
        # service actually runs, and a receipt that disagrees with the loaded
        # job means the receipt is the thing that is wrong. Refusing here is the
        # same "nothing is touched" class as the pre-flight checks above. The
        # receipt's entry point is passed in with its env: the retired installer
        # pointed the LaunchAgent at `~/.local/bin/ciao`, which is outside the
        # tool env and is re-pointed by this very swap.
        disagreement = _service_disagreement(
            live_env,
            executable=receipt.executable,
            host=platform,
        )
        if disagreement:
            return record(disagreement)
        previous_env = Path(op.stage_dir) / PREVIOUS_ENV_NAME
        env_moved = False

        def stand_down() -> None:
            """Retire the durable recovery agent: this transaction is over.

            A settled record is something the agent has nothing left to do
            about, and a job left loaded would re-read that record every 30
            seconds for as long as its supervisor keeps it.
            """
            platform.retire_recovery_agent(root)

        # The engine has to be out before a single file moves: its install
        # watcher restarts it the moment `ciao/__init__.py` disappears, and
        # relaunching into a half-installed env is worse than not updating. A
        # failure here has touched nothing, so it is a plain `failed` and the
        # (still running, or just stopped) engine is started again, which is
        # idempotent either way.
        stopped = False
        ok = False
        try:
            advance("stopping")
            stopped = platform.stop_engine(
                wait=lambda: _wait_until_unreachable(
                    get, status_url, _STOP_TIMEOUT, sleep, clock
                )
            )
        except Exception as exc:
            message = _reason(exc)
            _start_best_effort(start)
            return record(message)
        if not stopped:
            _start_best_effort(start)
            return record(
                "the engine did not stop (launchd still held its job, or its port still "
                "answered); nothing was touched"
            )

        try:
            advance("swapping")
            # One generation of rollback is kept: the old env is renamed, not
            # deleted, and stays until the next update succeeds. From here on
            # a failure has something to undo, which is what `env_moved` says.
            platform.move_env(live_env, previous_env)
            env_moved = True
            # The net is re-pointed at the env the swap just set aside, and before
            # the staged env is moved into the live env's place: the 1.x apply
            # installed the recovery agent from the staged interpreter, and that
            # directory is about to become the live one, so the agent's program
            # would be a dangling path from the rename onwards — the one window in
            # which nothing can still bring the engine back, and so the one window
            # where the supervisor has to be able to run `run-recover` on its own.
            # The `previous-env` exists from this instant, is a complete old
            # installation, and is only moved again by the rollback.
            #
            # Best effort with a loud log, as the 1.x apply does: a net that could
            # not be re-pointed still leaves `recover_interrupted_apply` covering
            # the paths where the engine does come back, and failing a swap that
            # is otherwise fine over a missing net costs the operator the update.
            try:
                platform.install_recovery_agent(
                    op, str(platform.env_python(previous_env)), root
                )
            except Exception as exc:  # noqa: BLE001 — a missing net is not a failed swap
                logger.warning(
                    "could not re-point the %s agent at %s, so a swap interrupted "
                    "from here is only recoverable when the engine starts: %s",
                    RECOVER_LABEL,
                    platform.env_python(previous_env),
                    exc,
                )
            # What was verified is what gets installed (#611). On macOS the
            # staged env is a real uv tool env, so installing it is a rename plus
            # the two absolute paths a move breaks: no resolver runs here, so the
            # apply needs no network and a dependency released since staging
            # cannot change what is installed.
            platform.install_env(
                op,
                Path(op.env_python).parent.parent,
                live_env,
                bin_dir=bin_dir,
                wheel=wheel,
            )
            reported = run(
                [
                    str(platform.env_python(live_env)),
                    "-I",
                    "-c",
                    "import ciao; print(ciao.__version__)",
                ],
                check=True,
                capture_output=True,
                text=True, encoding="utf-8",
            ).stdout.strip()
            if reported != op.to_version:
                raise UpdateError(
                    f"installed env reports version {reported!r}, not {op.to_version}"
                )

            advance("starting")
            install_receipt.write_receipt(
                replace(
                    receipt,
                    version=op.to_version,
                    installed_at=_now(),
                    previous_version=op.from_version,
                    previous_executable=receipt.executable,
                ),
                receipt_path,
            )
            _require_started(start())

            advance("verifying_start")
            _wait_until_ready(
                get,
                status_url,
                op.to_version,
                _READY_TIMEOUT,
                sleep,
                clock,
                subject="the new engine",
            )
            # Past readiness the update is a fact about the machine, not a
            # claim to be withdrawn: the new engine is installed, the receipt
            # names it and it answered for itself. Recorded as such, past the
            # try below, so a record write that fails cannot roll back an
            # install that is already serving.
            ok = True
        except Exception as exc:
            original = _reason(exc)
            # Every phase write from here on is best-effort. A record write can
            # fail on a full disk — usually the same full disk that broke the
            # swap — and a phase write is bookkeeping: losing it must not stop
            # the rollback that restores the operator's engine, nor override
            # the outcome the rollback already decided.
            _advance_ignoring_failure(advance, "rolling_back")
            errors = _rollback(
                op,
                receipt=receipt,
                receipt_path=receipt_path,
                live_env=live_env,
                previous_env=previous_env,
                env_moved=env_moved,
                bin_dir=bin_dir,
                wheel=wheel,
                status_url=status_url,
                host=platform,
                get=get,
                start=start,
                sleep=sleep,
                clock=clock,
            )
            if errors:
                op.error = f"{original}; rollback failed: {'; '.join(errors)}"
                _advance_ignoring_failure(advance, "rollback_failed")
            else:
                op.error = f"{original}; rolled back to {op.from_version}"
                _advance_ignoring_failure(advance, "rolled_back")
            # The env is whole again and the record says so, so the net has
            # nothing left to guard: retiring it here is what stops the next
            # 30-second tick from finding a terminal record to stand down over.
            # A restore that did not land is the exception: the net stays, and
            # its next tick retries the rollback.
            if not _restore_pending(op):
                stand_down()
            return op
        if ok:
            _advance_ignoring_failure(advance, "applied")
            _prune_previous_envs(root, op)
            # Past readiness the update is a fact about the machine, not a
            # transaction to be recovered, and a job that kept re-reading an
            # `applied` record is an operator wondering what it is for.
            stand_down()
        return op
    finally:
        release_lock(handle)


# The phases an interrupted swap can leave behind, and the only ones recovery
# acts on. `stopping` is deliberately absent: nothing has moved yet, and a
# rollback that deleted the only copy of a live env over it would be the very
# damage recovery exists to prevent. Every other phase is a decision the
# transaction already made and an operator should not have to re-make.
_POST_MOVE_PHASES = ("swapping", "starting", "verifying_start", "rolling_back")
# Every phase in which a process is, or should be, working on the record: the
# foreground drain, the handoff, the stop and the post-move phases.
_IN_FLIGHT_PHASES = ("draining", "applying", "stopping", *_POST_MOVE_PHASES)


def _restore_pending(op: Operation) -> bool:
    """Whether a settled rollback still has the previous env to put back.

    ``rollback_failed`` with ``previous-env`` still on disk is a restore that
    did not happen (a rename refused by a transient lock, or a stop that could
    not be confirmed), with an intact copy of the operator's install sitting
    beside a broken one. That is not an outcome to stand down over: the
    recovery net keeps retrying the rollback on every tick until the restore
    lands, and only then retires.
    """
    return op.phase == "rollback_failed" and (Path(op.stage_dir) / PREVIOUS_ENV_NAME).exists()


def _update_pending(op: Operation) -> bool:
    """Whether ``op`` still has work, or a recovery, outstanding."""
    return op.phase in _IN_FLIGHT_PHASES or _restore_pending(op)


def recover_interrupted_apply(
    *,
    state_dir: Path | None = None,
    launchctl: Launchctl | None = None,
    uid: int | None = None,
    updater_loaded: Callable[[], bool] | None = None,
    host: UpdateHost | None = None,
) -> Operation | None:
    """Hand a swap an earlier boot interrupted to a detached recovery job.

    :func:`run_apply` moves the live env aside from a *sibling* job, so
    the engine being up says nothing at all about whether the apply is still
    running: a machine that reboots mid-swap comes back with the record in one
    of the post-move phases, the env renamed to `previous-env`, and the engine
    service's own `KeepAlive` perfectly willing to start the
    half-installed engine. Called once from `ciao/main.py` at startup, on the
    machine that owns the state dir, this recognises that record and starts the
    updater job in `run-recover` mode, which is what actually rolls back
    (:func:`recover_apply`).

    Nothing is moved, stopped or waited on in this process, and that is the
    whole design: the engine cannot roll back the environment it is running out
    of, the stop that has to come first would take it down before it
    finished, and `/api/startup-status` has nothing to answer until the server
    binds. The recovery job is outside all of that by construction, which is the
    same reason the 1.x apply hands its half to a job rather than doing it
    inline.

    Fail-safe at every step, because a recovery that guesses is worse than one
    that does nothing:

    * A record that is not in a post-move phase is left alone, terminal phases
      included: it is an outcome, not an interrupted transaction. `stopping` is
      in that set because nothing has moved yet, and a rollback that deleted the
      only copy of a live env over it would be the damage this exists to
      prevent.
    * An updater job that is *running* means another process owns the
      swap, so the record comes back untouched. The engine being up is not
      evidence that the updater died, and two rollbacks over one env is the race
      this function exists to prevent. A job that is only still *loaded* — which
      is what a killed updater leaves behind — is not a running swap and does
      not defer, or nothing would ever recover the crash it left. This asks only
      whether *anything* is running that label, which is the safe direction
      here: a deferral costs one boot, while standing down in the job it just
      started would cost the rollback entirely (see
      :meth:`~ciao.update_host.MacUpdateHost.swap_in_flight`).
    * A recovery job that will not load leaves the phase alone and writes the
      reason onto the record, so the next boot tries again and the operator can
      read why it did not.
    * Nothing raises. A startup path must not die on bookkeeping, so any
      unexpected failure is logged and reported as "nothing was recovered".
    """
    root = state_dir or default_state_dir()
    op: Operation | None = None
    try:
        op = read_operation(root)
        if op is None or op.phase not in _POST_MOVE_PHASES:
            return None
        # A local alias, not a closure over `op`: this is the record recovery
        # is about, and it has to be writable from inside `advance`.
        record: Operation = op
        interrupted_at = record.phase

        platform = host or default_update_host(launchctl=launchctl, uid=uid)
        running = (
            updater_loaded()
            if updater_loaded is not None
            else platform.updater_running()
        )
        if running:
            logger.warning(
                "engine update %s is %s and %s is still running; leaving it to the updater",
                record.id,
                interrupted_at,
                UPDATER_LABEL,
            )
            return record

        def advance(phase: str) -> None:
            record.phase = phase
            record.updated_at = _now()
            write_operation(record, root)

        try:
            platform.spawn_updater(
                record,
                platform.recovery_python(
                    record, Path(record.stage_dir) / PREVIOUS_ENV_NAME
                ),
                verb="run-recover",
            )
        except UpdateError as exc:
            # The phase stays where it was: this is still an interrupted swap, so
            # the next boot tries again. The reason goes on the record, because a
            # record that says nothing is what leaves an operator guessing.
            logger.error("could not start the recovery job for %s: %s", record.id, exc)
            record.error = (
                f"interrupted during {interrupted_at}; recovery job did not start: {exc}"
            )
            _advance_ignoring_failure(advance, interrupted_at)
            return record
        logger.warning(
            "engine update %s was interrupted during %s; recovery job started",
            record.id,
            interrupted_at,
        )
        return record
    except Exception:  # noqa: BLE001 — a startup path must not die on recovery
        logger.exception("Engine update recovery failed")
        return op


def recover_apply(
    operation_id: str,
    *,
    state_dir: Path | None = None,
    port: int | None = None,
    http_post: PostJson | None = None,
    http_get: GetJson | None = None,
    launchctl: Launchctl | None = None,
    start_service: ServiceStarter | None = None,
    uid: int | None = None,
    sleep: Sleep = time.sleep,
    clock: Clock = time.monotonic,
    receipt_path: Path | None = None,
    host: UpdateHost | None = None,
) -> Operation | None:
    """Stop the engine and run the same ``_rollback`` for an interrupted swap.

    The program of the durable recovery agent, and of the one-shot updater job
    :func:`recover_interrupted_apply` starts when the engine does come back. Both
    are *siblings* of the engine for the same reason: it cannot restore the env
    it is running out of, and the stop that has to come first would kill a child
    of the job doing the restoring. So this is ``run_apply``'s post-preflight
    sequence with a rollback in place of a swap — lock, read the record, stop the
    engine, then the same total ``_rollback`` — and it settles the record the
    same way.

    The lock is taken without waiting, and it is the first thing taken, because
    for the first tick of its life this job runs *beside* the apply that
    installed it: the live env has not been renamed away yet, and rolling back
    over a swap in flight is the race the durable agent must not join. The
    agent's whole job is to answer "is there still a stranded swap?" on its own
    interval, so standing down for one tick costs nothing, and retiring the job
    there would leave the machine with no net in the very window it exists for.
    Nothing is posted and nothing is written when it stands down: the swap in
    flight owns the record, and it owns the drain.

    That stand-down is asked with ``host.swap_in_flight()`` rather than "is the
    updater running", because the one-shot job this function also runs under
    carries the *same* label: reading the bare pid made the recovery stand down
    against its own process and restore nothing, which is the acceptance
    criterion for the whole feature.

    Once the lock is held, this is the only process working on the record, so
    every other answer here is final for this operation: no record, a different
    operation, or a phase that has already been settled all mean there is
    nothing to undo, and the agent retires its own job rather than re-reading
    that same answer on its next tick. None of those is a failure, and none of
    them touches the engine, the env or the record — a recovery that never owned
    the drain must not reopen admission that someone else closed. A *newer*
    update's net is the exception to the retiring: it is installed under this
    same label, so a stale one-shot that pulls it down would take away the only
    recovery for the update that is actually in flight.

    Nothing here raises once the engine is down, and nothing before the stop
    touches a file: the record is the outcome, and the operator's engine is
    started again either way.
    """
    root = state_dir or default_state_dir()
    root.mkdir(parents=True, exist_ok=True)
    # Accepted and deliberately never used: this job owns no drain, so it has
    # no admission to reopen — `_reopen_admission` belongs to the foreground
    # half, the process that actually closed admission. It stays in the
    # signature so a caller can hand in a recorder and assert that the recovery
    # path makes no HTTP request at all.
    del http_post
    get = http_get or _get_json
    platform = host or default_update_host(launchctl=launchctl, uid=uid, sleep=sleep)
    start = start_service or platform.start_engine
    base = f"http://localhost:{platform.engine_port() if port is None else port}"
    status_url = f"{base}/api/startup-status"

    try:
        handle = acquire_lock(root)
    except UpdateInProgress:
        # Someone else is working on the record right now, which is the normal
        # state of the world for every tick that lands while a swap is in
        # flight. Nothing is posted and nothing is written — the swap holding
        # the lock owns both — and the agent stays loaded for its next tick.
        logger.info(
            "another process owns the update state dir; standing down for this tick"
        )
        return None
    try:
        op = read_operation(root)
        if op is None:
            # No record at all: the transaction this job was installed for is
            # gone, so the net has nothing left to guard and retires itself.
            platform.retire_recovery_agent(root)
            return None
        if op.id != operation_id:
            # A newer update has taken the record over, and there is nothing
            # here to undo: the operation in flight is not this job's to
            # rewrite, and the engine is untouched and still serving. This net
            # *is* stale. While the newer update is in flight, the net in front
            # of the operator is the new update's, installed under this same
            # label, so retiring from here would pull down the only recovery for
            # the swap that is actually in flight. Once the newer record is
            # settled (only staged, say), nothing will ever retire this one but
            # itself: the host retires it, after deleting whatever a
            # best-effort delete left behind. The record is not touched.
            if not _update_pending(op):
                platform.retire_recovery_agent(root)
                return None
            logger.info(
                "A different engine update is in flight; leaving its recovery agent in place"
            )
            return None
        if op.phase == "stopping":
            # The updater died after it began stopping the engine and before it
            # moved anything (this process holds the lock, so it is not still
            # running). Nothing is undone because nothing moved; the engine is
            # started again, since a supervisor that saw it stopped on purpose
            # will not, and the record says what happened.
            logger.warning(
                "engine update %s was interrupted while stopping the engine; "
                "nothing was moved, starting the engine again",
                op.id,
            )
            _start_best_effort(start)
            op.phase = "failed"
            op.error = (
                "interrupted while stopping the engine; nothing was touched and "
                "the engine was started again"
            )
            op.updated_at = _now()
            with contextlib.suppress(OSError):
                write_operation(op, root)
            platform.retire_recovery_agent(root)
            return op
        if op.phase not in _POST_MOVE_PHASES and not _restore_pending(op):
            # The transaction finished while this job was starting. It settled
            # the record itself, and a rollback over a settled phase would undo
            # an outcome the operator already has.
            platform.retire_recovery_agent(root)
            return None
        if platform.swap_in_flight():
            # Belt to the lock above: an apply that holds the record and is
            # still running must not be second-guessed by a second rollback over
            # one env, whatever the lock is doing about it. A live job of this
            # same label running `run-recover` is *this* process — see
            # :meth:`~ciao.update_host.MacUpdateHost.swap_in_flight` — and the
            # check has to let it through.
            logger.warning(
                "engine update %s is %s and a %s run-apply is still running; "
                "standing down",
                op.id,
                op.phase,
                UPDATER_LABEL,
            )
            return None

        def advance(phase: str) -> None:
            op.phase = phase
            op.updated_at = _now()
            write_operation(op, root)

        def record_failure(message: str) -> Operation:
            """Settle the record as an unrecovered swap, touching no file."""
            op.error = message
            _advance_ignoring_failure(advance, "rollback_failed")
            return op

        receipt = install_receipt.read_receipt(receipt_path)
        if receipt is None:
            # The rollback is built from the receipt: without one there is no
            # live env to put back, and the engine is still up and serving. The
            # record is now terminal, so the agent's next tick stands down over
            # it and retires itself — this branch is the one place that reports
            # rather than repairs, and it launches nothing.
            return record_failure(
                "no install receipt, so the interrupted swap cannot be rolled back"
            )

        live_env = Path(receipt.python).parent.parent
        previous_env = Path(op.stage_dir) / PREVIOUS_ENV_NAME
        # The retained previous env *is* the evidence that the move happened, and
        # its presence is the only thing that says so: a swap interrupted before
        # its rename leaves nothing under this name, and one interrupted after
        # it leaves the operator's install here whether or not the new env has
        # since been recreated at `live_env`. Asking for the live env to be
        # *absent* as well mistook a successfully recreated new env for a swap
        # that never moved anything — so a crash in `starting` or
        # `verifying_start` restored the old receipt over the new engine and
        # reported `rollback_failed` over a restore that had not happened.
        # `env_moved` therefore means "there is something to put back", and
        # `_rollback` replaces the half-installed env with it rather than
        # leaving the new one in place beside an old receipt.
        env_moved = previous_env.exists()

        logger.warning(
            "recovering engine update %s interrupted during %s", op.id, op.phase
        )
        _advance_ignoring_failure(advance, "rolling_back")
        errors = _rollback(
            op,
            receipt=receipt,
            receipt_path=receipt_path,
            live_env=live_env,
            previous_env=previous_env,
            env_moved=env_moved,
            bin_dir=Path(receipt.executable).parent,
            wheel=Path(op.wheel),
            status_url=status_url,
            host=platform,
            get=get,
            start=start,
            sleep=sleep,
            clock=clock,
        )
        if errors:
            op.error = (
                f"interrupted during recovery; rollback failed: {'; '.join(errors)}"
            )
            _advance_ignoring_failure(advance, "rollback_failed")
        else:
            op.error = (
                f"interrupted during recovery; rolled back to {op.from_version}"
            )
            _advance_ignoring_failure(advance, "rolled_back")
        # The record is settled, so the net has nothing left to guard. Retiring
        # it here is also what stops the next tick from re-reading a terminal
        # phase to reach the same conclusion. It stops this very process when
        # this *is* the agent, which is why the record is already written, the
        # env is already back and the engine has already been started. A restore
        # that still did not land keeps the net for the next tick.
        if not _restore_pending(op):
            platform.retire_recovery_agent(root)
        return op
    finally:
        release_lock(handle)


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``ciao update``.

    Only the receiving half of the 1.x -> 2.x hop is left: ``status`` and the
    two hidden verbs an updater job runs. Staging and applying an update are
    the Ciaobot for Mac app's job on macOS and the installer's on Linux, so
    ``stage`` and ``apply`` are gone and argparse refuses them.
    """
    parser = argparse.ArgumentParser(prog="ciao update", description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    status_parser = sub.add_parser("status", help="Print the current update record")
    status_parser.add_argument("--json", action="store_true", help="print the operation record")

    # Hidden: this is what the one-shot updater job runs, not something an
    # operator types. It exits 0 whatever happens, because the record is the
    # outcome and a non-zero exit would make launchd report a rolled-back
    # update as a failed job.
    detached = sub.add_parser("run-apply", help=argparse.SUPPRESS)
    detached.add_argument("--operation", required=True, help="staged operation id")

    # Hidden, and the same job in its recovery role: `recover_interrupted_apply`
    # starts this when it finds a swap an earlier boot interrupted, and it
    # exits 0 for the same reason `run-apply` does.
    recovery = sub.add_parser("run-recover", help=argparse.SUPPRESS)
    recovery.add_argument("--operation", required=True, help="interrupted operation id")

    args = parser.parse_args(argv)

    if args.command == "status":
        if sys.platform == "linux":
            from ciao.linux_updates import LinuxUpdates, service_root

            status = LinuxUpdates(None, service_root()).status()
            if status["phase"] != "idle":
                print(json.dumps(status) if args.json else f"{status['version']}: {status['phase']}")
                return 0
        retire_staged()
        op = read_operation()
        if op is None:
            print("no update staged")
            return 0
        print(_format(op, args.json))
        return 0

    if args.command == "run-apply":
        # The two hidden verbs only ever run inside an updater job, which only
        # exists on a platform that has an update host, so they ask for the host
        # outright. And a detached helper on some platforms has no stderr to
        # write to: the plist gives this one its own log, but the host has to be
        # asked whether it needs one opened.
        job_host = current_update_host()
        job_host.redirect_detached_stdio(default_state_dir())
        try:
            run_apply(args.operation, host=job_host)
        except Exception as exc:  # noqa: BLE001 — the record is the outcome
            print(f"Error: {exc}", file=sys.stderr)
        return 0

    job_host = current_update_host()
    job_host.redirect_detached_stdio(default_state_dir())
    try:
        recover_apply(args.operation, host=job_host)
    except Exception as exc:  # noqa: BLE001 — the record is the outcome
        print(f"Error: {exc}", file=sys.stderr)
    return 0


def _format(op: Operation, as_json: bool) -> str:
    if as_json:
        return json.dumps(asdict(op), indent=2, sort_keys=True)
    # The record's own phase, not a fixed word: a `failed` or still-running
    # operation printed as "staged" tells an operator the update is ready when
    # it is not.
    line = f"{op.phase} {op.to_version} in {op.stage_dir}"
    if op.error:
        line = f"{line}: {op.error}"
    return line


if __name__ == "__main__":
    raise SystemExit(main())
