"""Installed package version and update-check helpers."""

from __future__ import annotations

import functools
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from contextlib import AbstractContextManager
from typing import TYPE_CHECKING, Any, cast

if TYPE_CHECKING:
    from pathlib import Path

from ciao import __version__, install_receipt
from ciao.os_support.processes import isolated_probe_flags


DEFAULT_GITHUB_REPO = "raffaelefarinaro/ciaobot"


def latest_release_redirect_url(repo: str | None = None) -> str:
    """Return the public github.com URL that redirects to the latest release.

    Unlike the REST API, this is served by the github.com web host and is not
    subject to the unauthenticated 60 req/hr per-IP rate limit that surfaced as
    "Update check failed: HTTP Error 403: rate limit exceeded" on shared/NAT
    egress IPs. Following the redirect lands on ``/releases/tag/<tag>``, and it
    resolves the latest *stable* (non-prerelease) release, matching the REST
    endpoint's semantics. No token is required.
    """
    repo = (repo or DEFAULT_GITHUB_REPO).strip("/")
    return f"https://github.com/{repo}/releases/latest"


# The newest stable release page, where the 2.0 Mac app DMG is attached (#3205).
# Releases attach Ciaobot-<version>.dmg (the name carries the version), so a
# direct download URL cannot be stable; the page always resolves.
MAC_APP_DOWNLOAD_URL = f"https://github.com/{DEFAULT_GITHUB_REPO}/releases/latest"


def _release_page_request(url: str) -> urllib.request.Request:
    return urllib.request.Request(
        url, headers={"User-Agent": "ciaobot-package-updater"}
    )


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Decline redirects so /releases/latest answers with its 302 and Location header."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _open_without_redirects(request: urllib.request.Request, *, timeout: float) -> Any:
    # Built per call: building it at import cost every CLI start an SSL context
    # and a macOS proxy lookup for an hourly update check.
    return urllib.request.build_opener(_NoRedirectHandler()).open(request, timeout=timeout)


def _tag_from_url(url: str) -> str:
    """Extract the release version from a ``/releases/tag/<tag>`` URL."""
    match = re.search(r"/releases/tag/([^/?#]+)", url or "")
    if match:
        return match.group(1).strip().removeprefix("v")
    return ""


def _github_request(url: str) -> urllib.request.Request:
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "ciaobot-package-updater",
    }
    return urllib.request.Request(url, headers=headers)


def _version_key(value: str) -> tuple:
    parts: list[tuple[int, object]] = []
    for part in re.findall(r"\d+|[A-Za-z]+", value):
        if part.isdigit():
            parts.append((1, int(part)))
        else:
            parts.append((0, part.lower()))
    return tuple(parts)


def package_status(
    *,
    current_version: str = __version__,
    repo: str | None = None,
    opener: Callable[..., AbstractContextManager[Any]] = _open_without_redirects,
    timeout: float = 2.5,
) -> dict[str, object]:
    """Return installed and latest (GitHub release) package versions.

    Resolves the latest version from the public ``/releases/latest`` redirect on
    github.com rather than calling the REST API, so the recurring update check is
    not subject to the API's unauthenticated rate limit. The redirect is read,
    not followed: the 302 ``Location`` already names the release tag, so the
    release page is never downloaded.
    """
    source = latest_release_redirect_url(repo)
    latest = ""
    error = ""
    try:
        with opener(_release_page_request(source), timeout=timeout) as response:
            # A 200 (no redirect followed) still carries the final URL.
            if hasattr(response, "geturl"):
                final_url = response.geturl()
            else:
                final_url = getattr(response, "url", "") or source
        latest = _tag_from_url(final_url)
        if not latest:
            error = "Could not determine the latest release."
    except urllib.error.HTTPError as exc:
        if exc.code in (301, 302, 303, 307, 308):
            # The declined redirect: the tag is in its Location header.
            location = exc.headers.get("Location", "") if exc.headers else ""
            latest = _tag_from_url(location)
            if not latest:
                error = "Could not determine the latest release."
        # GitHub returns 403 (and sometimes 429) with a "rate limit exceeded"
        # reason under heavy load. Report it as a transient condition rather
        # than a raw HTTP error.
        elif exc.code in (403, 429):
            error = "GitHub rate limit reached; the update check will retry later."
        else:
            error = f"HTTP {exc.code}: {exc.reason}"
    except (OSError, urllib.error.URLError, ValueError, json.JSONDecodeError) as exc:
        error = str(exc)

    update_available = bool(
        latest and _version_key(latest) > _version_key(current_version)
    )
    return {
        "current_version": current_version,
        "latest_version": latest,
        "update_available": update_available,
        "mode": detect_install_mode(),
        "source": source,
        "error": error,
    }


def make_cached_package_status(
    *,
    fetch: Callable[[], dict[str, object]] = package_status,
    ttl_ok: float = 6 * 3600.0,
    ttl_error: float = 300.0,
    clock: Callable[[], float] | None = None,
) -> Callable[[], dict[str, object]]:
    """Return a zero-arg callable that caches ``fetch`` results in-process.

    Successful lookups are cached for ``ttl_ok`` seconds so the update check
    contacts GitHub only a few times a day instead of on every Settings open —
    the main reason the shared-IP rate limit gets hit at all. When a refresh
    fails (e.g. a transient ``403 rate limit exceeded``), the last known-good
    result is served instead and a fresh attempt is retried after
    ``ttl_error`` seconds, so an intermittent rate limit never surfaces as an
    "Update check failed" banner once a good version has been seen.

    Expiry is measured on the wall clock (``time.time``, looked up on each
    call), not ``time.monotonic``: on macOS the monotonic clock stops while the
    machine sleeps, so a mostly-asleep Mac would serve its first answer for
    days. An entry also counts as expired when the clock has gone backwards
    past its fetch time, so a backwards jump cannot freeze the cache.
    """
    state: dict[str, Any] = {
        "value": None,
        "good": None,
        "expires": 0.0,
        "fetched_at": 0.0,
    }

    def cached() -> dict[str, object]:
        now = (clock or time.time)()
        current = state["value"]
        if current is not None and state["fetched_at"] <= now < state["expires"]:
            return cast("dict[str, object]", current)

        result = fetch()
        if result.get("error") and state["good"] is not None:
            # Serve the last successful answer; retry again soon.
            state["value"] = state["good"]
            state["expires"] = now + ttl_error
            state["fetched_at"] = now
            return cast("dict[str, object]", state["good"])

        state["value"] = result
        state["expires"] = now + (ttl_ok if not result.get("error") else ttl_error)
        state["fetched_at"] = now
        if not result.get("error"):
            state["good"] = result
        return result

    return cached


def package_changelog(
    *,
    current_version: str = __version__,
    latest_version: str = "",
    repo: str | None = None,
    opener: Callable[..., AbstractContextManager[Any]] = urllib.request.urlopen,
    timeout: float = 4.0,
) -> dict[str, object]:
    """Return the commit subjects between the installed and latest release tags.

    Uses the GitHub compare API (``v{current}...v{latest}``). Commits are
    returned newest-first. Any failure is reported via ``error`` and yields an
    empty commit list so the caller can still offer the update.
    """
    repo = (repo or DEFAULT_GITHUB_REPO).strip("/")
    commits: list[dict[str, str]] = []
    error = ""
    compare_url = ""

    if not latest_version:
        return {
            "commits": commits,
            "compare_url": compare_url,
            "repo": repo,
            "error": "No newer version is available.",
        }

    base = f"v{current_version}"
    head = f"v{latest_version}"
    compare_url = f"https://github.com/{repo}/compare/{base}...{head}"
    api_url = f"https://api.github.com/repos/{repo}/compare/{base}...{head}"
    request = _github_request(api_url)
    try:
        with opener(request, timeout=timeout) as response:
            raw = response.read()
        payload = json.loads(raw.decode("utf-8"))
        raw_commits = payload.get("commits") if isinstance(payload, dict) else None
        if isinstance(raw_commits, list):
            for entry in raw_commits:
                if not isinstance(entry, dict):
                    continue
                commit = entry.get("commit")
                message = ""
                if isinstance(commit, dict) and isinstance(commit.get("message"), str):
                    message = commit["message"]
                lines = [line for line in message.strip().splitlines() if line.strip()]
                subject = lines[0].strip() if lines else ""
                raw_sha = entry.get("sha")
                sha = raw_sha if isinstance(raw_sha, str) else ""
                if subject:
                    commits.append({"sha": sha[:7], "subject": subject})
    except (OSError, urllib.error.URLError, ValueError, json.JSONDecodeError) as exc:
        error = str(exc)

    commits.reverse()  # GitHub returns oldest-first; show newest changes first.
    return {
        "commits": commits,
        "compare_url": compare_url,
        "repo": repo,
        "error": error,
    }


# The Mac app is always built as Ciaobot.app (mac/scripts/build-app.sh).
_APP_ENGINE_MARKER = re.compile(r"Ciaobot\.app/Contents/Resources/engine/")


def _inside_app_bundle(path: str | os.PathLike[str] | None) -> bool:
    """Whether ``path`` lies under ``Ciaobot.app/Contents/Resources/engine/``."""
    if not path:
        return False
    from pathlib import Path

    try:
        resolved = Path(path).resolve().as_posix()
    except (OSError, RuntimeError, ValueError):
        resolved = Path(path).as_posix()
    return bool(
        _APP_ENGINE_MARKER.search(resolved)
        or _APP_ENGINE_MARKER.search(Path(path).as_posix())
    )


def app_engine_root() -> Path | None:
    """The bundled engine directory (``.../Contents/Resources/engine``), or None.

    Derived from ``sys.executable`` (``<root>/bin/python3.12``); the root must
    hold ``bin/ciao``.
    """
    if not running_from_app_bundle():
        return None
    from pathlib import Path

    exe = Path(sys.executable)
    for candidate in (exe, exe.resolve()):
        root = candidate.parent.parent
        if _inside_app_bundle(root / "bin") and (root / "bin" / "ciao").is_file():
            return root.resolve()
    return None


def ciao_shim_path() -> Path:
    """Where the engine publishes its ``ciao`` shim (the S2 engine state dir)."""
    from pathlib import Path

    return Path.home() / "Library" / "Application Support" / "Ciaobot" / "engine" / "bin" / "ciao"


def ensure_ciao_shim(engine_root: Path) -> Path:
    """Write the ``ciao`` shim for ``engine_root`` and return its directory.

    Only ``ciao`` is exposed to agent shells; putting the engine's whole ``bin``
    on PATH would also make ``python3`` resolve to its pip-less CPython. The
    file is replaced atomically (0755) and left alone when already current, so
    it is regenerated at every start, including after the app moved.
    """
    import shlex
    import tempfile
    from pathlib import Path

    shim = ciao_shim_path()
    content = f'#!/bin/sh\nexec {shlex.quote(str(engine_root / "bin" / "ciao"))} "$@"\n'
    try:
        if shim.read_text(encoding="utf-8") == content and shim.stat().st_mode & 0o777 == 0o755:
            return shim.parent
    except OSError:
        pass
    shim.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=shim.parent, prefix=".ciao-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(content)
        os.chmod(tmp, 0o755)
        os.replace(tmp, shim)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise
    return shim.parent


def _imported_ciao_file() -> str | None:
    ciao_module = sys.modules.get("ciao")
    file = getattr(ciao_module, "__file__", None)
    return file if isinstance(file, str) and file else None


def _in_source_checkout(ciao_file: str | None) -> bool:
    """Whether ``ciao_file`` is the package of a git source checkout."""
    if not ciao_file:
        return False
    from pathlib import Path

    try:
        project_root = Path(ciao_file).resolve().parent.parent
        git_marker = project_root / ".git"
        return (project_root / "pyproject.toml").is_file() and (
            git_marker.is_dir() or git_marker.is_file()
        )
    except (OSError, RuntimeError, ValueError):
        return False


def running_from_app_bundle() -> bool:
    """Whether this process is the engine embedded in Ciaobot.app.

    Decided from where the ``ciao`` package and the interpreter actually live.
    The imported package wins over the interpreter: ``ciao dev`` run from an
    app shell can reuse the bundled interpreter while importing ``ciao`` from
    the checkout it was started in, and that server is a source checkout.
    """
    ciao_file = _imported_ciao_file()
    if _inside_app_bundle(ciao_file):
        return True
    if _in_source_checkout(ciao_file):
        return False
    return _inside_app_bundle(sys.executable)


def detect_install_mode() -> str:
    """Return the runtime distribution mode: bundled_app, editable, installer or unknown."""
    # Bundle location is authoritative when the package itself lives inside
    # the app bundle. A package imported from a git checkout is `editable`
    # even on the bundled interpreter (see ``running_from_app_bundle``).
    try:
        if running_from_app_bundle():
            return "bundled_app"
    except Exception:
        pass

    try:
        import ciao

        if _in_source_checkout(ciao.__file__):
            return "editable"
    except Exception:
        pass

    try:
        if install_receipt.running_receipt() is not None:
            return "installer"
    except Exception:
        pass

    # The Linux one-line installer runs `uv tool install`, which writes
    # uv-receipt.toml into the tool env root, the interpreter's prefix. Checked
    # after the editable test, so a source checkout on Linux stays `editable`.
    from pathlib import Path

    if sys.platform.startswith("linux") and (Path(sys.prefix) / "uv-receipt.toml").is_file():
        return "uv_tool"

    return "unknown"


@functools.cache
def _host_is_apple_silicon() -> bool:
    """Apple silicon, including a Python running under Rosetta."""
    import platform as host
    import subprocess

    if host.machine() == "arm64":
        return True
    try:
        probe = subprocess.run(
            ["/usr/sbin/sysctl", "-n", "hw.optional.arm64"],
            capture_output=True, text=True, encoding="utf-8", timeout=2, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return probe.stdout.strip() == "1"


def needs_mac_app_switch(
    *,
    host_platform: str = sys.platform,
    install_mode: str | None = None,
    apple_silicon: bool | None = None,
) -> bool:
    """Whether this engine is a 1.x-installer Mac install that should move into Ciaobot for Mac.

    Only installer-managed engines on Apple silicon qualify: the bundled engine
    is the app already, a checkout is a developer's on purpose, and the app
    runs no local engine on Intel (#3129).
    """
    if host_platform != "darwin":
        return False
    mode = install_mode if install_mode is not None else detect_install_mode()
    if mode != "installer":
        return False
    return apple_silicon if apple_silicon is not None else _host_is_apple_silicon()


_VERSION_OUTPUT_RE = re.compile(r"[0-9][0-9A-Za-z.\-+]*")


def installed_version(timeout_s: float = 10.0) -> str | None:
    """Version of the package currently on disk, probed in a fresh process.

    The running process pins ``ciao.__version__`` at import time; a fresh
    interpreter is the only reliable way to observe a development install that
    changed on disk. Returns ``None`` whenever the probe cannot answer.
    """
    import subprocess

    try:
        result = subprocess.run(
            [sys.executable, *isolated_probe_flags(), "-c", "import ciao; print(ciao.__version__)"],
            capture_output=True,
            text=True, encoding="utf-8",
            timeout=timeout_s,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    out = result.stdout.strip()
    return out if _VERSION_OUTPUT_RE.fullmatch(out) else None


class InstallWatcher:
    """Decide when a running server should restart onto a newer install.

    Two independent signals, checked by the caller on its own schedule:

    - :meth:`check_files` — the package directory this process imported from
      no longer exists. Definitive; restart immediately.
    - :meth:`check_version` — an optional development probe reports a
      different version on **two consecutive readings**.

    Both return a human-readable restart reason, or ``None``.
    """

    def __init__(
        self,
        running_version: str = __version__,
        *,
        probe: Callable[[], str | None] | None = None,
        present: Callable[[], bool] | None = None,
    ) -> None:
        self._running = running_version
        self._probe = probe or installed_version
        self._present = present or running_install_present
        self._pending: str | None = None

    def check_files(self) -> str | None:
        if not self._present():
            return "Package files vanished (install swapped by an upgrade)"
        return None

    def check_version(self) -> str | None:
        probed = self._probe()
        if not probed or probed == self._running:
            self._pending = None
            return None
        if probed == self._pending:
            return f"Installed package is now {probed} (running {self._running})"
        self._pending = probed
        return None


def running_install_present() -> bool:
    """False when the running install's files were swapped out from under it.

    A missing ``ciao/__init__.py`` at the imported path means a development
    checkout or runtime was removed while the server was running. The guard is
    intentionally conservative and fails open if the import location cannot be
    inspected.
    """
    from pathlib import Path

    try:
        import ciao

        return Path(ciao.__file__).exists()
    except Exception:
        return True


def update_package(
    *,
    opener: Callable[..., AbstractContextManager[Any]] = urllib.request.urlopen,
    timeout: float = 10.0,
) -> dict[str, Any]:
    """Explain how the current distribution is updated.

    Production installs are updated atomically by re-running the signed one-line
    installer. There is no package-manager branch here anymore.
    """
    import sys

    mode = detect_install_mode()
    if mode == "installer":
        # Before the Linux branch on purpose. Ownership, not platform, decides
        # the answer: a Linux `systemd-user` engine installed by the shell
        # installer is a managed install, and answering with the generic
        # administrator workflow was the #567 review finding — the platform
        # check ran first and swallowed this branch. The engine no longer
        # updates itself: on macOS the app does, and on Linux the administrator
        # reinstalls from docs/LINUX.md.
        if sys.platform == "darwin":
            installer_error = (
                "This engine was installed by the Ciaobot installer and no longer "
                "updates itself. Ciaobot for Mac updates it."
            )
            return {"ok": False, "mode": mode, "error": installer_error, "command": ""}
        return {
            "ok": False,
            "mode": mode,
            "error": (
                "This engine was installed by the Ciaobot installer and no longer "
                "updates itself. Run `ciao update` as the account that owns it; "
                "see docs/LINUX.md."
            ),
            "command": "ciao update",
        }
    if mode == "uv_tool":
        # The Linux one-line install. `ciao update` re-runs the latest installer,
        # so the answer names the command rather than a manual reinstall.
        return {
            "ok": False,
            "mode": mode,
            "error": "Update by running `ciao update` as this account; it re-runs the latest installer.",
            "command": "ciao update",
        }
    if sys.platform.startswith("linux"):
        # The documented Linux install is `pip install -e`, which
        # detect_install_mode() classifies as `editable`. A generic
        # `git pull` answer would omit the PWA rebuild and service
        # restart the administrator workflow requires.
        return {
            "ok": False,
            "mode": mode,
            "error": "Linux servers are updated by the administrator: install the chosen source release, rebuild the PWA, and restart the service. See docs/LINUX.md.",
            "command": "",
        }
    if mode == "editable":
        return {
            "ok": False,
            "mode": mode,
            "error": "Editable checkouts must be updated manually via 'git pull'.",
            "command": "git pull",
        }
    if mode == "bundled_app":
        return {
            "ok": False,
            "already_current": True,
            "mode": mode,
            "error": "The bundled app and engine update together through Ciaobot.app.",
            "command": "curl -fsSL https://github.com/raffaelefarinaro/ciaobot/releases/latest/download/install.sh | sh",
        }
    return {
        "ok": False,
        "mode": mode,
        "error": "This checkout is not a supported production installation.",
        "command": "curl -fsSL https://github.com/raffaelefarinaro/ciaobot/releases/latest/download/install.sh | sh",
    }
