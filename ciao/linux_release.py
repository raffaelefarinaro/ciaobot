"""Stage an official Linux wheel. The service serializes staging through activation."""

import asyncio
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory

import httpx

import ciao

_RELEASES = "https://github.com/raffaelefarinaro/ciaobot/releases/download"
_STABLE = re.compile(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}")
_MARKER = ".ciaobot-staged"
_VERSION_CHECK = (
    "import ciao, sys; from importlib.metadata import version; "
    "sys.exit(0 if ciao.__version__ == version('ciaobot') == sys.argv[1] else 1)"
)


def validate_target(version: str) -> bool:
    """Accept only canonical, strictly newer stable release numbers."""
    current = ciao.__version__
    if not all(isinstance(v, str) and len(v) <= 64 and _STABLE.fullmatch(v)
               for v in (version, current)):
        return False
    return tuple(map(int, version.split("."))) > tuple(map(int, current.split(".")))


def _run(work: Path, timeout: int, *args: str) -> None:
    # No workspace .env, PYTHONPATH, UV_* overrides, credentials or local project.
    home = Path.home()
    env = {"HOME": str(home), "PATH": f"{home}/.local/bin:/usr/local/bin:/usr/bin:/bin"}
    try:
        subprocess.run(
            args, cwd=work, env=env, timeout=timeout, check=True,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeError(f"Linux release staging failed running {Path(args[0]).name} {args[1]}") from exc


async def _fetch(url: str, dest: Path, limit: int) -> None:
    # Follow GitHub's asset redirects explicitly so no hop can downgrade TLS.
    async with asyncio.timeout(120), httpx.AsyncClient(trust_env=False, timeout=15) as client:
        for _ in range(6):
            async with client.stream("GET", url, headers={"Accept-Encoding": "identity"}) as response:
                if response.next_request is not None:
                    redirect = response.next_request.url
                    if redirect.scheme != "https":
                        raise RuntimeError("Insecure Linux release redirect")
                    url = str(redirect)
                    continue
                response.raise_for_status()
                with dest.open("xb") as stream:
                    async for chunk in response.aiter_raw():
                        if stream.tell() + len(chunk) > limit:
                            raise RuntimeError(f"Release asset too large: {dest.name}")
                        stream.write(chunk)
                return
        raise RuntimeError("Too many Linux release redirects")


def _download(work: Path, version: str, name: str, limit: int) -> Path:
    dest = work / name
    try:
        asyncio.run(_fetch(f"{_RELEASES}/v{version}/{name}", dest, limit))
    except (TimeoutError, httpx.HTTPError) as exc:
        raise RuntimeError(f"Linux release download failed: {name}") from exc
    if not dest.stat().st_size:
        raise RuntimeError(f"Invalid release asset size: {name}")
    return dest


def _verified_wheel(work: Path, version: str) -> Path:
    # publish.yml stamps these two assignments. Never execute or source the installer.
    installer = _download(work, version, "install.sh", 256 * 1024).read_bytes()
    versions = re.findall(rb"^CIAOBOT_VERSION=(.*)$", installer, re.MULTILINE)
    hashes = re.findall(rb"^WHEEL_SHA256=(.*)$", installer, re.MULTILINE)
    if versions != [version.encode()] or len(hashes) != 1 or not re.fullmatch(rb"[0-9a-f]{64}", hashes[0]):
        raise RuntimeError("Invalid Linux installer release stamp")
    wheel = _download(work, version, f"ciaobot-{version}-py3-none-any.whl", 128 * 1024 * 1024)
    with wheel.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest().encode() != hashes[0]:
            raise RuntimeError("Linux release wheel SHA256 mismatch")
    return wheel


def _check_destination(root: Path, target: Path) -> None:
    if target.is_symlink() or target.parent.is_symlink():
        raise RuntimeError("Unexpected symlink in release destination")
    if Path(sys.prefix).resolve().is_relative_to(target):
        raise RuntimeError("Refusing to replace the running Linux release")
    for name in ("active.json", "pending.json", "request.json"):
        try:
            record = json.loads((root / name).read_text(encoding="utf-8"))
        except FileNotFoundError:
            continue
        if not isinstance(record, dict) or record.get("version") == target.name:
            raise RuntimeError(f"Unsafe release destination: check {name}")
    if target.exists() and not (target / _MARKER).is_file():
        raise RuntimeError("Refusing to replace an unmanaged release directory")


def stage(root: Path, version: str) -> None:
    """Build and verify a fresh environment without changing the current pointer."""
    if not validate_target(version):
        raise ValueError("Expected a newer stable Linux release")
    root = root.resolve()
    target = root / "releases" / version
    _check_destination(root, target)
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with TemporaryDirectory(dir=target.parent, prefix=".stage-") as directory:
        work = Path(directory)
        wheel = _verified_wheel(work, version)
        candidate = work / "venv"
        python = str(candidate / "bin/python")
        _run(work, 180, "uv", "venv", "--no-config", "--relocatable", "--python", "3.13", str(candidate))
        _run(work, 600, "uv", "pip", "install", "--no-config", "--python", python, str(wheel))
        _run(work, 30, python, "-I", "-B", "-c", _VERSION_CHECK, version)
        _run(work, 30, python, "-I", "-B", "-m", "ciao.release_manifest", "check-static")
        (candidate / _MARKER).touch()
        _check_destination(root, target)
        # A previous successful stage may remain after a rollback. Keep it
        # intact until the replacement passes every check.
        if target.exists():
            target.rename(work / "previous")
        candidate.rename(target)
