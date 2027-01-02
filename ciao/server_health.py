"""Bounded, privacy-safe server health snapshot for Settings and opt-in alerts.

Metrics and check details are fixed values or numbers. Diagnostic events keep
only a timestamp, a severity and a fixed category summary; raw log, job-label
and error text is never copied into a response. Provider and backup status are
cached so repeated Settings polls do not run expensive probes.
"""

from __future__ import annotations

import asyncio
import copy
import inspect
import json
import logging
import os
import re
import shutil
import stat
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, TypeVar

from ciao import __version__
from ciao.error_log import ERROR_LOG_NAME
from ciao.package_version import running_from_app_bundle

logger = logging.getLogger(__name__)
T = TypeVar("T")
D = TypeVar("D")

# Metric thresholds for stable alert codes.
CPU_HIGH_PERCENT = 90.0
MEMORY_HIGH_PERCENT = 90.0
DISK_HIGH_PERCENT = 90.0

# Stable alert codes. ServerAlerts maps the prefix before "_" to push copy.
ALERT_CPU_HIGH = "cpu_high"
ALERT_MEMORY_HIGH = "memory_high"
ALERT_DISK_LOW = "disk_low"
ALERT_SERVICE_UNHEALTHY = "service_unhealthy"
ALERT_REVERSE_PROXY_UNHEALTHY = "reverse_proxy_unhealthy"
ALERT_UPDATE_FAILED = "update_failed"
ALERT_UPDATE_ROLLED_BACK = "update_rolled_back"
ALERT_BACKUP_OFFLINE = "backup_offline"
ALERT_BACKUP_NEEDS_ATTENTION = "backup_needs_attention"
ALERT_PROVIDER_SIGNED_OUT = "provider_signed_out"

ALERT_ORDER: tuple[str, ...] = (
    ALERT_CPU_HIGH,
    ALERT_MEMORY_HIGH,
    ALERT_DISK_LOW,
    ALERT_SERVICE_UNHEALTHY,
    ALERT_REVERSE_PROXY_UNHEALTHY,
    ALERT_UPDATE_FAILED,
    ALERT_UPDATE_ROLLED_BACK,
    ALERT_BACKUP_OFFLINE,
    ALERT_BACKUP_NEEDS_ATTENTION,
    ALERT_PROVIDER_SIGNED_OUT,
)

MAX_EVENTS = 30
MAX_ERROR_EVENTS = 15
MAX_JOB_EVENTS = 15
MAX_ERROR_LOG_READ_BYTES = 64 * 1024
MAX_JOB_LOG_READ_BYTES = 128 * 1024
SUBPROCESS_TIMEOUT_S = 3.0
BACKUP_STATUS_TIMEOUT_S = 5.0
PROVIDER_STATUS_TTL_S = 600.0
BACKUP_STATUS_TTL_S = 300.0
UPDATE_ALERT_WINDOW_S = 7 * 24 * 3600
SYSTEMD_UNIT = "ciaobot.service"
LAUNCHD_LABEL = "com.ciao.server"

_STATE_VALUE_RE = re.compile(r"^[A-Za-z0-9_.-]{0,64}$")
_LAUNCHCTL_STATE_RE = re.compile(r"(?m)^\s*state = ([A-Za-z ]{1,32})\s*$")
_PAGE_SIZE_RE = re.compile(r"page size of (\d+) bytes")
_ERROR_LINE_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:[,.]\d+)?\s+"
    r"(ERROR|CRITICAL|WARNING|WARN)\b"
)

# Only local, read-only status probes. agy's probe calls `agy models` against
# the provider, so it is not polled from server health.
_LOCAL_PROVIDER_PROBES = ("claude", "opencode", "codex")
_PROVIDER_NAMES = {
    "claude": "Claude Code",
    "opencode": "OpenCode",
    "codex": "Codex",
    "agy": "Antigravity",
}
_CONNECTED_AUTH = frozenset({"oauth", "signed_in"})
_SIGNED_OUT_AUTH = frozenset({"logged_out", "signed_out", "auth_required", "missing", "free"})
_RECENT_FAILED_JOBS = {"branch_backup": "Memory backup"}

_INFLIGHT_ATTR = "_server_health_inflight"
_CACHE_ATTR = "_server_health_cache"
_linux_cpu_lock = threading.Lock()
_linux_cpu_previous: tuple[int, int] | None = None


def _clock() -> float:
    return time.monotonic()


def platform_name() -> str:
    if sys.platform == "darwin":
        return "macos"
    if sys.platform.startswith("linux"):
        return "linux"
    return "other"


def _check(check_id: str, status: str, label: str, detail: str) -> dict[str, str]:
    return {"id": check_id, "status": status, "label": label, "detail": detail}


def _safe_call(fn: Callable[[], T], default: D) -> T | D:
    try:
        return fn()
    except Exception:  # noqa: BLE001 — one failed probe must not break the snapshot
        logger.debug("Server health probe failed", exc_info=True)
        return default


# ── command seam (fixed argv only, never a shell) ────────────────────────────


def _run_command(
    argv: list[str], *, timeout: float = SUBPROCESS_TIMEOUT_S
) -> subprocess.CompletedProcess[str] | None:
    try:
        return subprocess.run(
            argv,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None


def _systemctl_command() -> str:
    for candidate in ("/usr/bin/systemctl", "/bin/systemctl"):
        if Path(candidate).is_file():
            return candidate
    return "systemctl"


def _ps_command() -> str:
    return "/bin/ps" if Path("/bin/ps").is_file() else "ps"


# ── metrics ─────────────────────────────────────────────────────────────────


def parse_proc_stat_cpu(text: str) -> tuple[int, int] | None:
    """``(total_ticks, idle_ticks)`` from the aggregate ``cpu`` line."""
    for line in text.splitlines():
        parts = line.split()
        if parts and parts[0] == "cpu":
            try:
                values = [int(part) for part in parts[1:]]
            except ValueError:
                return None
            if len(values) < 4:
                return None
            values = values[:8]  # guest/guest_nice are already in user/nice
            idle = values[3] + (values[4] if len(values) > 4 else 0)
            return sum(values), idle
    return None


def cpu_percent_between(first: tuple[int, int], second: tuple[int, int]) -> float | None:
    total_delta = second[0] - first[0]
    idle_delta = second[1] - first[1]
    if total_delta <= 0 or idle_delta < 0:
        return None
    busy = total_delta - idle_delta
    return round(max(0.0, min(100.0, busy * 100.0 / total_delta)), 1)


def _read_proc_stat_cpu() -> tuple[int, int] | None:
    try:
        return parse_proc_stat_cpu(Path("/proc/stat").read_text(encoding="utf-8", errors="replace"))
    except OSError:
        return None


def _linux_cpu_percent() -> float | None:
    global _linux_cpu_previous
    current = _read_proc_stat_cpu()
    if current is None:
        return None
    with _linux_cpu_lock:
        previous = _linux_cpu_previous
    if previous is not None and current[0] > previous[0]:
        first, second = previous, current
    else:
        time.sleep(0.05)
        sampled = _read_proc_stat_cpu()
        if sampled is None:
            return None
        first, second = current, sampled
    with _linux_cpu_lock:
        _linux_cpu_previous = second
    return cpu_percent_between(first, second)


def _macos_cpu_percent() -> float | None:
    completed = _run_command([_ps_command(), "-A", "-o", "%cpu="], timeout=SUBPROCESS_TIMEOUT_S)
    if completed is None or completed.returncode != 0:
        return None
    total = 0.0
    seen = 0
    for token in completed.stdout.split():
        try:
            value = float(token)
        except ValueError:
            continue
        if value >= 0:
            total += value
            seen += 1
    if not seen:
        return None
    cores = max(1, os.cpu_count() or 1)
    return round(max(0.0, min(100.0, total / cores)), 1)


def cpu_percent(platform: str) -> float | None:
    if platform == "linux":
        return _linux_cpu_percent()
    if platform == "macos":
        return _macos_cpu_percent()
    return None


def parse_meminfo(text: str) -> dict[str, int] | None:
    values: dict[str, int] = {}
    for line in text.splitlines():
        key, sep, rest = line.partition(":")
        if not sep:
            continue
        match = re.match(r"\s*(\d+)", rest)
        if match is not None:
            values[key.strip()] = int(match.group(1)) * 1024
    total = values.get("MemTotal")
    if not total or total <= 0:
        return None
    available = values.get("MemAvailable")
    if available is None:
        available = (
            values.get("MemFree", 0)
            + values.get("Buffers", 0)
            + values.get("Cached", 0)
            + values.get("SReclaimable", 0)
            - values.get("Shmem", 0)
        )
    used = max(0, min(total, total - max(0, available)))
    return {"used": int(used), "total": int(total)}


def parse_vm_stat(text: str, total: int) -> dict[str, int] | None:
    if total <= 0:
        return None
    match = _PAGE_SIZE_RE.search(text)
    page_size = int(match.group(1)) if match is not None else 4096
    pages: dict[str, int] = {}
    wanted = {"Pages free", "Pages inactive", "Pages speculative"}
    for line in text.splitlines():
        key, sep, rest = line.partition(":")
        if sep and key.strip() in wanted:
            count = re.match(r"\s*(\d+)", rest)
            if count is not None:
                pages[key.strip()] = int(count.group(1))
    if "Pages free" not in pages:
        return None
    available = sum(pages.get(name, 0) for name in wanted) * page_size
    used = max(0, min(total, total - available))
    return {"used": int(used), "total": int(total)}


def _linux_memory() -> dict[str, int] | None:
    try:
        return parse_meminfo(Path("/proc/meminfo").read_text(encoding="utf-8", errors="replace"))
    except OSError:
        return None


def _macos_memory() -> dict[str, int] | None:
    completed = _run_command(["/usr/sbin/sysctl", "-n", "hw.memsize"], timeout=SUBPROCESS_TIMEOUT_S)
    if completed is None or completed.returncode != 0:
        return None
    try:
        total = int(completed.stdout.strip())
    except ValueError:
        return None
    if total <= 0:
        return None
    stats = _run_command(["/usr/bin/vm_stat"], timeout=SUBPROCESS_TIMEOUT_S)
    if stats is None or stats.returncode != 0:
        return None
    return parse_vm_stat(stats.stdout, total)


def memory_usage(platform: str) -> dict[str, int] | None:
    if platform == "linux":
        return _linux_memory()
    if platform == "macos":
        return _macos_memory()
    return None


def disk_usage_for(path: Path | None) -> dict[str, int] | None:
    candidates: list[Path] = []
    if path is not None:
        candidates.append(path)
    try:
        candidates.append(Path.home())
    except RuntimeError:
        pass
    for target in candidates:
        try:
            usage = shutil.disk_usage(str(target))
        except OSError:
            continue
        if usage.total > 0:
            used = max(0, min(int(usage.total), int(usage.total - usage.free)))
            return {"used": used, "total": int(usage.total)}
    return None


def _uptime_seconds(state: Any) -> int:
    started = getattr(state, "engine_started_monotonic", None)
    if isinstance(started, (int, float)) and not isinstance(started, bool):
        delta = time.monotonic() - float(started)
        if delta >= 0:
            return int(delta)
    return 0


# ── systemd / launchd checks ─────────────────────────────────────────────────


def parse_systemctl_properties(text: str, keys: tuple[str, ...]) -> dict[str, str] | None:
    allowed = set(keys)
    props: dict[str, str] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        key, sep, value = line.partition("=")
        if not sep or key not in allowed or key in props:
            return None
        value = value.strip()
        if not _STATE_VALUE_RE.fullmatch(value):
            return None
        props[key] = value
    if set(props) != allowed:
        return None
    return props


_SYSTEMD_KEYS = ("LoadState", "ActiveState", "SubState", "UnitFileState")


def _unit_properties(unit: str) -> dict[str, str] | None:
    completed = _run_command(
        [_systemctl_command(), "show", "--all", f"--property={','.join(_SYSTEMD_KEYS)}", unit],
        timeout=SUBPROCESS_TIMEOUT_S,
    )
    if completed is None or completed.returncode != 0:
        return None
    return parse_systemctl_properties(completed.stdout, _SYSTEMD_KEYS)


def _linux_service_check() -> dict[str, str]:
    props = _unit_properties(SYSTEMD_UNIT)
    if props is None:
        return _check("service", "unknown", "Systemd service", "Could not read the systemd service status.")
    if props["LoadState"] != "loaded":
        return _check("service", "unknown", "Systemd service", "The Ciaobot systemd unit is not loaded.")
    active, sub = props["ActiveState"], props["SubState"]
    if active == "active" and sub == "running":
        if props["UnitFileState"] in {"disabled", "masked"}:
            return _check(
                "service",
                "warning",
                "Systemd service",
                "Ciaobot is running but its systemd unit is not enabled at boot.",
            )
        return _check("service", "ok", "Systemd service", "Ciaobot systemd service is active.")
    if active == "failed":
        return _check("service", "warning", "Systemd service", "Ciaobot systemd service has failed.")
    if active == "inactive":
        return _check("service", "warning", "Systemd service", "Ciaobot systemd service is inactive.")
    if active in {"activating", "reloading", "deactivating"}:
        return _check("service", "warning", "Systemd service", "Ciaobot systemd service is transitioning.")
    return _check("service", "unknown", "Systemd service", "Ciaobot systemd service state is unknown.")


def _macos_service_check() -> dict[str, str]:
    getuid = getattr(os, "getuid", None)
    if not callable(getuid):
        return _check("service", "unknown", "Background service", "LaunchAgent status is unavailable.")
    completed = _run_command(
        ["/bin/launchctl", "print", f"gui/{getuid()}/{LAUNCHD_LABEL}"],
        timeout=SUBPROCESS_TIMEOUT_S,
    )
    if completed is None:
        return _check("service", "unknown", "Background service", "Could not query launchd.")
    if completed.returncode != 0:
        return _check("service", "unknown", "Background service", "The Ciaobot LaunchAgent is not loaded.")
    match = _LAUNCHCTL_STATE_RE.search(completed.stdout)
    if match is None:
        return _check("service", "unknown", "Background service", "Could not read the LaunchAgent state.")
    if match.group(1).strip() == "running":
        return _check("service", "ok", "Background service", "The Ciaobot LaunchAgent is running.")
    return _check("service", "warning", "Background service", "The Ciaobot LaunchAgent is not running.")


def service_check(platform: str) -> dict[str, str] | None:
    """Return the service check, or ``None`` when no service runs this engine."""
    if platform == "linux":
        return _linux_service_check()
    if platform == "macos":
        # Ciaobot for Mac runs the engine as its own child, without a LaunchAgent.
        if running_from_app_bundle():
            return None
        return _macos_service_check()
    return _check("service", "unknown", "Background service", "Service status is not supported here.")


# ── reverse proxy check (local evidence only, never a guessed OK) ────────────


def _tailscale_serve_configured(port: int) -> bool:
    if port <= 0:
        return False
    try:
        from ciao.network_addresses import tailscale_serve_urls

        return bool(tailscale_serve_urls(port))
    except Exception:  # noqa: BLE001 — absence of the CLI is not a failure
        return False


def _linux_reverse_proxy_check(port: int) -> dict[str, str]:
    active: list[str] = []
    inactive: list[str] = []
    for unit, label in (("caddy.service", "Caddy"), ("nginx.service", "nginx")):
        props = _unit_properties(unit)
        if props is None or props["LoadState"] != "loaded":
            continue
        if props["ActiveState"] == "active" and props["SubState"] == "running":
            active.append(label)
        else:
            inactive.append(label)
    if _tailscale_serve_configured(port):
        return _check("reverse_proxy", "ok", "Reverse proxy", "Tailscale Serve publishes this engine.")
    if inactive and not active:
        return _check(
            "reverse_proxy",
            "warning",
            "Reverse proxy",
            f"Installed reverse proxy is not active: {', '.join(inactive)}.",
        )
    if active:
        return _check(
            "reverse_proxy",
            "unknown",
            "Reverse proxy",
            f"{', '.join(active)} is active; routing to Ciaobot is not verified.",
        )
    return _check(
        "reverse_proxy",
        "unknown",
        "Reverse proxy",
        "No verified local reverse proxy route was detected.",
    )


def reverse_proxy_check(platform: str, port: int) -> dict[str, str] | None:
    """Return the proxy check, or ``None`` off Linux, where nothing is probed."""
    if platform != "linux":
        return None
    return _linux_reverse_proxy_check(port)


# ── events: fixed summaries only, safely bounded regular files ───────────────


def _read_tail(path: Path, max_bytes: int) -> bytes | None:
    """Read the last ``max_bytes`` of a regular file; reject symlinks and special files."""
    try:
        info = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISREG(info.st_mode):
        return None
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        descriptor = os.open(path, flags)
    except OSError:
        return None
    try:
        opened = os.fstat(descriptor)
        if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino) != (
            info.st_dev,
            info.st_ino,
        ):
            return None
        remaining = min(max_bytes, opened.st_size)
        start = max(0, opened.st_size - max_bytes)
        if start:
            os.lseek(descriptor, start, os.SEEK_SET)
        chunks: list[bytes] = []
        while remaining > 0:
            chunk = os.read(descriptor, min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)
    except OSError:
        return None
    finally:
        os.close(descriptor)


def _tail_text(path: Path, max_bytes: int) -> str:
    data = _read_tail(path, max_bytes)
    if not data:
        return ""
    if len(data) == max_bytes:
        # Drop the possibly partial first line created by tailing.
        data = data.partition(b"\n")[2]
    return data.decode("utf-8", errors="replace")


def _parse_log_time(date_part: str, time_part: str) -> str | None:
    try:
        stamp = datetime.strptime(f"{date_part} {time_part}", "%Y-%m-%d %H:%M:%S")
    except ValueError:
        return None
    return stamp.astimezone(UTC).isoformat(timespec="seconds")


def _error_events(workspace_root: Path | None) -> list[dict[str, str]]:
    if workspace_root is None:
        return []
    text = _tail_text(workspace_root / ".runtime" / ERROR_LOG_NAME, MAX_ERROR_LOG_READ_BYTES)
    events: list[dict[str, str]] = []
    for line in text.splitlines():
        match = _ERROR_LINE_RE.match(line)
        if match is None:
            continue
        stamp = _parse_log_time(match.group(1), match.group(2))
        if stamp is None:
            continue
        error = match.group(3) in {"ERROR", "CRITICAL"}
        events.append({
            "time": stamp,
            "level": "error" if error else "warning",
            "message": "Engine error recorded" if error else "Engine warning recorded",
        })
    return events[-MAX_ERROR_EVENTS:]


def _job_events(runtime_dir: Path | None) -> list[dict[str, str]]:
    if runtime_dir is None:
        return []
    text = _tail_text(runtime_dir / "job_runs.jsonl", MAX_JOB_LOG_READ_BYTES)
    events: list[dict[str, str]] = []
    for line in text.splitlines():
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if not isinstance(record, dict) or record.get("status") != "error":
            continue
        raw_time = record.get("ended_at") or record.get("started_at")
        if not isinstance(raw_time, str) or not raw_time:
            continue
        try:
            stamp = datetime.fromisoformat(raw_time)
        except ValueError:
            continue
        if stamp.tzinfo is None:
            stamp = stamp.replace(tzinfo=UTC)
        job_id = record.get("job")
        component = _RECENT_FAILED_JOBS.get(job_id, "Background job") if isinstance(job_id, str) else "Background job"
        events.append({
            "time": stamp.astimezone(UTC).isoformat(timespec="seconds"),
            "level": "error",
            "message": f"{component} failed",
        })
    return events[-MAX_JOB_EVENTS:]


def diagnostic_events(workspace_root: Path | None, runtime_dir: Path | None) -> list[dict[str, str]]:
    events = _error_events(workspace_root) + _job_events(runtime_dir)
    events.sort(key=lambda event: event["time"], reverse=True)
    return events[:MAX_EVENTS]


# ── update / backup / provider alerts ────────────────────────────────────────


def _recent_update_phase(state: Any, platform: str) -> str:
    if platform != "linux":
        return ""
    updates = getattr(state, "linux_updates", None)
    status_fn = getattr(updates, "status", None)
    if not callable(status_fn):
        return ""
    try:
        status = status_fn()
    except Exception:  # noqa: BLE001
        return ""
    if not isinstance(status, dict):
        return ""
    phase = status.get("phase")
    if phase not in {"failed", "rolled_back"}:
        return ""
    root = getattr(updates, "root", None)
    if isinstance(root, (str, os.PathLike)):
        try:
            mtime = (Path(root) / "result.json").stat().st_mtime
        except OSError:
            mtime = None
        if mtime is not None and abs(time.time() - mtime) > UPDATE_ALERT_WINDOW_S:
            return ""
    return str(phase)


def _update_alerts(state: Any, platform: str) -> list[str]:
    phase = _recent_update_phase(state, platform)
    if phase == "failed":
        return [ALERT_UPDATE_FAILED]
    if phase == "rolled_back":
        return [ALERT_UPDATE_ROLLED_BACK]
    return []


def _health_cache(state: Any) -> dict[str, Any]:
    cache = getattr(state, _CACHE_ATTR, None)
    if not isinstance(cache, dict):
        cache = {}
        try:
            setattr(state, _CACHE_ATTR, cache)
        except Exception:  # noqa: BLE001 — state may not accept attributes
            pass
    return cache


async def _backup_status_safe(state: Any) -> dict[str, Any] | None:
    service = getattr(state, "backup_service", None)
    status_fn = getattr(service, "status", None) if service is not None else None
    if not callable(status_fn):
        return None
    try:
        result = status_fn()
        if inspect.isawaitable(result):
            result = await asyncio.wait_for(result, timeout=BACKUP_STATUS_TIMEOUT_S)
    except Exception:  # noqa: BLE001 — a failed status read is unknown, not fatal
        logger.debug("Backup status probe failed", exc_info=True)
        return None
    if isinstance(result, dict):
        return result
    as_dict = getattr(result, "as_dict", None)
    if callable(as_dict):
        try:
            data = as_dict()
        except Exception:  # noqa: BLE001
            return None
        return data if isinstance(data, dict) else None
    backup_state = getattr(result, "state", None)
    return {"state": backup_state} if isinstance(backup_state, str) else None


async def _cached_backup_status(state: Any, cache: dict[str, Any]) -> dict[str, Any] | None:
    now = _clock()
    entry = cache.get("backup")
    if isinstance(entry, dict) and float(entry.get("expires", 0.0)) > now:
        status = entry.get("status")
        return status if isinstance(status, dict) else None
    status = await _backup_status_safe(state)
    cache["backup"] = {"expires": now + BACKUP_STATUS_TTL_S, "status": status}
    return status


def _backup_check(status: dict[str, Any] | None) -> dict[str, str]:
    if status is None:
        return _check("backup", "unknown", "Memory backup", "Memory backup status is unavailable.")
    state = str(status.get("state") or "").strip().lower()
    if state == "ready":
        return _check("backup", "ok", "Memory backup", "Memory backup is configured and ready.")
    if state == "running":
        return _check("backup", "ok", "Memory backup", "Memory backup is running.")
    if state == "pending":
        return _check("backup", "ok", "Memory backup", "Memory backup has local changes waiting to sync.")
    if state in {"not_configured", "paused", "deferred"}:
        return _check("backup", "unknown", "Memory backup", "Memory backup is not currently active.")
    if state == "offline":
        return _check("backup", "warning", "Memory backup", "Memory backup cannot reach its remote right now.")
    if state == "needs_attention":
        return _check("backup", "warning", "Memory backup", "Memory backup needs attention.")
    return _check("backup", "unknown", "Memory backup", "Memory backup state is unknown.")


def _backup_alerts(status: dict[str, Any] | None) -> list[str]:
    if status is None:
        return []
    state = str(status.get("state") or "").strip().lower()
    if state == "offline":
        return [ALERT_BACKUP_OFFLINE]
    if state == "needs_attention":
        return [ALERT_BACKUP_NEEDS_ATTENTION]
    return []


def _provider_cli_present(provider: str) -> bool:
    try:
        if provider == "claude":
            from ciao.setup_status import claude_cli_path

            return bool(claude_cli_path())
        if provider == "opencode":
            from ciao.opencode_cli import resolve_opencode_binary

            return bool(resolve_opencode_binary())
        if provider == "codex":
            from ciao.providers.acp.agents import codex_binary

            return bool(codex_binary())
    except Exception:  # noqa: BLE001
        return False
    return False


def _installed_providers(config: Any) -> list[str]:
    from ciao import provider_registry

    providers: list[str] = []
    for descriptor in provider_registry.descriptors():
        provider = descriptor.id
        if provider not in _LOCAL_PROVIDER_PROBES:
            continue
        if not provider_registry.is_enabled(config, provider):
            continue
        if _provider_cli_present(provider):
            providers.append(provider)
    return providers


def _probe_providers(state: Any, config: Any, providers: list[str]) -> dict[str, dict[str, Any]]:
    from ciao import provider_registry
    from ciao.setup_status import provider_connection_status

    workspace_root = _workspace_root(state)
    env = os.environ
    rows: dict[str, dict[str, Any]] = {}
    for provider in providers:
        descriptor = provider_registry.require(provider)
        try:
            row = provider_connection_status(
                descriptor,
                config,
                env,
                workspace_root=workspace_root,
                config_path=None,
            )
        except Exception:  # noqa: BLE001 — one provider probe failing is unknown
            logger.debug("Provider health probe failed for %s", provider, exc_info=True)
            continue
        if isinstance(row, dict):
            rows[provider] = row
    return rows


def _refresh_provider_health(state: Any, config: Any, cache: dict[str, Any]) -> dict[str, Any]:
    providers = _installed_providers(config) if config is not None else []
    raw_prior = cache.get("provider_prior_connected")
    prior = set(raw_prior) if isinstance(raw_prior, set) else set()
    if not providers:
        cache["provider_prior_connected"] = set()
        return {"checked": False, "lost": [], "signed_out": False}
    rows = _probe_providers(state, config, providers)
    installed = set(providers)
    prior &= installed
    signed_out = False
    lost: list[str] = []
    checked = False
    for provider in providers:
        row = rows.get(provider)
        if row is None:
            continue
        auth = str(row.get("auth") or "").strip().lower()
        if auth in _CONNECTED_AUTH:
            prior.add(provider)
            checked = True
        elif auth in _SIGNED_OUT_AUTH:
            checked = True
            signed_out = True
            if provider in prior:
                lost.append(provider)
        elif auth == "not_installed":
            prior.discard(provider)
        # unknown/broken keeps any prior connected evidence and does not alert
    cache["provider_prior_connected"] = prior
    lost.sort(key=lambda provider: _PROVIDER_NAMES.get(provider, provider))
    return {"checked": checked, "lost": lost, "signed_out": signed_out}


async def _cached_provider_health(
    state: Any, config: Any, cache: dict[str, Any]
) -> dict[str, Any]:
    now = _clock()
    entry = cache.get("providers")
    if isinstance(entry, dict) and float(entry.get("expires", 0.0)) > now:
        cached = entry.get("result")
        if isinstance(cached, dict):
            return cached
    result: dict[str, Any] = await asyncio.to_thread(
        _refresh_provider_health, state, config, cache
    )
    cache["providers"] = {"expires": now + PROVIDER_STATUS_TTL_S, "result": result}
    return result


def _provider_check_and_alerts(
    provider_health: dict[str, Any],
) -> tuple[dict[str, str], list[str]]:
    lost = provider_health.get("lost")
    names = [
        _PROVIDER_NAMES.get(provider, provider)
        for provider in (lost if isinstance(lost, list) else [])
        if isinstance(provider, str)
    ]
    names = [name for name in names if name in _PROVIDER_NAMES.values()]
    if names:
        return (
            _check(
                "providers",
                "warning",
                "Provider sign-in",
                f"Signed out after being connected: {', '.join(names)}.",
            ),
            [ALERT_PROVIDER_SIGNED_OUT],
        )
    if not provider_health.get("checked"):
        return (
            _check(
                "providers",
                "unknown",
                "Provider sign-in",
                "No installed enabled provider could be checked.",
            ),
            [],
        )
    if provider_health.get("signed_out"):
        return (
            _check(
                "providers",
                "unknown",
                "Provider sign-in",
                "A provider is not signed in; no prior connection was recorded.",
            ),
            [],
        )
    return (
        _check("providers", "ok", "Provider sign-in", "Provider sign-in status is OK."),
        [],
    )


# ── snapshot ─────────────────────────────────────────────────────────────────


def _workspace_root(state: Any) -> Path | None:
    config = getattr(state, "config", None)
    root = getattr(config, "workspace_root", None) if config is not None else None
    if isinstance(root, (str, os.PathLike)):
        return Path(root)
    return None


def _runtime_dir(state: Any, workspace_root: Path | None) -> Path | None:
    config = getattr(state, "config", None)
    state_path = getattr(config, "state_path", None) if config is not None else None
    if isinstance(state_path, (str, os.PathLike)):
        return Path(state_path).parent
    if workspace_root is not None:
        return workspace_root / ".runtime"
    return None


def _pwa_port(state: Any) -> int:
    config = getattr(state, "config", None)
    port = getattr(config, "pwa_port", 8443) if config is not None else 8443
    if isinstance(port, bool) or not isinstance(port, int) or not 0 < port < 65536:
        return 8443
    return port


def _metric_alerts(
    cpu: float | None, memory: dict[str, int] | None, disk: dict[str, int] | None
) -> list[str]:
    alerts: list[str] = []
    if cpu is not None and cpu >= CPU_HIGH_PERCENT:
        alerts.append(ALERT_CPU_HIGH)
    if memory is not None and memory["total"] > 0:
        if memory["used"] * 100.0 / memory["total"] >= MEMORY_HIGH_PERCENT:
            alerts.append(ALERT_MEMORY_HIGH)
    if disk is not None and disk["total"] > 0:
        if disk["used"] * 100.0 / disk["total"] >= DISK_HIGH_PERCENT:
            alerts.append(ALERT_DISK_LOW)
    return alerts


def _build_base_snapshot(state: Any) -> dict[str, Any]:
    platform = platform_name()
    workspace_root = _workspace_root(state)
    runtime_dir = _runtime_dir(state, workspace_root)
    port = _pwa_port(state)

    cpu = _safe_call(lambda: cpu_percent(platform), None)
    memory = _safe_call(lambda: memory_usage(platform), None)
    disk = _safe_call(lambda: disk_usage_for(workspace_root), None)
    service = _safe_call(
        lambda: service_check(platform),
        _check("service", "unknown", "Service", "Service status could not be read."),
    )
    reverse_proxy = _safe_call(
        lambda: reverse_proxy_check(platform, port),
        _check("reverse_proxy", "unknown", "Reverse proxy", "Reverse proxy status could not be read."),
    )
    events: list[dict[str, str]] = _safe_call(
        lambda: diagnostic_events(workspace_root, runtime_dir), []
    )
    update_alerts: list[str] = _safe_call(lambda: _update_alerts(state, platform), [])

    alerts = _metric_alerts(cpu, memory, disk)
    if service is not None and service["status"] == "warning":
        alerts.append(ALERT_SERVICE_UNHEALTHY)
    if reverse_proxy is not None and reverse_proxy["status"] == "warning":
        alerts.append(ALERT_REVERSE_PROXY_UNHEALTHY)
    alerts.extend(update_alerts)

    return {
        "platform": platform,
        "cpu_percent": cpu,
        "memory": memory,
        "disk": disk,
        "uptime_seconds": _uptime_seconds(state),
        "version": str(__version__),
        "checks": [check for check in (service, reverse_proxy) if check is not None],
        "events": events,
        "alerts": alerts,
    }


def _assemble_snapshot(
    base: dict[str, Any],
    backup_status: dict[str, Any] | None,
    provider_health: dict[str, Any],
) -> dict[str, Any]:
    provider_check, provider_alerts = _provider_check_and_alerts(provider_health)
    checks = list(base["checks"])
    checks.append(_backup_check(backup_status))
    checks.append(provider_check)
    alerts = list(base["alerts"])
    alerts.extend(_backup_alerts(backup_status))
    alerts.extend(provider_alerts)
    present = set(alerts)
    return {
        "platform": base["platform"],
        "cpu_percent": base["cpu_percent"],
        "memory": base["memory"],
        "disk": base["disk"],
        "uptime_seconds": base["uptime_seconds"],
        "version": base["version"],
        "checks": checks,
        "events": base["events"],
        "alerts": [code for code in ALERT_ORDER if code in present],
    }


async def _collect_snapshot(state: Any) -> tuple[dict[str, Any], dict[str, float]]:
    cache = _health_cache(state)
    config = getattr(state, "config", None)
    base_task = asyncio.create_task(asyncio.to_thread(_build_base_snapshot, state))
    backup_status, provider_health = await asyncio.gather(
        _cached_backup_status(state, cache),
        _cached_provider_health(state, config, cache),
    )
    # Each probe has its own expiry, so the expiry tells two probes apart.
    backup_probe, provider_probe = cache["backup"]["expires"], cache["providers"]["expires"]
    probes = {
        ALERT_BACKUP_OFFLINE: backup_probe,
        ALERT_BACKUP_NEEDS_ATTENTION: backup_probe,
        ALERT_PROVIDER_SIGNED_OUT: provider_probe,
    }
    base = await base_task
    return _assemble_snapshot(base, backup_status, provider_health), probes


async def snapshot(state: Any) -> dict[str, Any]:
    """Return the health snapshot served to Settings."""
    return (await sample(state))[0]


async def sample(state: Any) -> tuple[dict[str, Any], dict[str, float]]:
    """Return the snapshot and, per cached alert code, which probe it came from.

    Concurrent callers share one in-flight probe.
    """
    loop = asyncio.get_running_loop()
    inflight = getattr(state, _INFLIGHT_ATTR, None)
    task: asyncio.Task[tuple[dict[str, Any], dict[str, float]]] | None = None
    if (
        isinstance(inflight, tuple)
        and len(inflight) == 2
        and inflight[0] is loop
        and isinstance(inflight[1], asyncio.Task)
        and not inflight[1].done()
    ):
        task = inflight[1]
    if task is None:
        task = asyncio.create_task(_collect_snapshot(state))
        try:
            setattr(state, _INFLIGHT_ATTR, (loop, task))
        except Exception:  # noqa: BLE001 — state may not accept attributes
            pass
    try:
        result = await asyncio.shield(task)
    finally:
        current = getattr(state, _INFLIGHT_ATTR, None)
        if (
            isinstance(current, tuple)
            and len(current) == 2
            and current[1] is task
            and task.done()
        ):
            try:
                setattr(state, _INFLIGHT_ATTR, None)
            except Exception:  # noqa: BLE001
                pass
    return copy.deepcopy(result)
