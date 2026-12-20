#!/usr/bin/env python3
"""Install Fluid Speech Pro by FluidVoice locally, or check the existing model offline."""

import argparse
import hashlib
import shutil
import subprocess
import tempfile
from pathlib import Path

REVISION = "3b9d38a93d606f84011e5a0a669b7ea146375a22"
BASE = f"https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-coreml/resolve/{REVISION}"
DESTINATION = Path.home() / "Library/Application Support/Ciaobot/FluidSpeechPro/fluid-speech-pro-coreml"
MANIFEST = Path(__file__).parents[1] / "Sources/CiaobotMac/Resources/fluid-speech.sha256"
FILES = [
    (name, int(size), digest)
    for digest, size, name in (line.split() for line in MANIFEST.read_text().splitlines())
]


def download(name: str, size: int, target: Path) -> None:
    print(f"Downloading {name} ({size:,} bytes)", flush=True)
    subprocess.run(
        [
            "/usr/bin/curl", "-q", "--fail", "--silent", "--show-error", "--location",
            "--proto", "=https", "--retry", "2", "--connect-timeout", "20",
            # curl also checks the redirect response, larger than some metadata files.
            "--max-time", "900", "--max-filesize", str(max(size, 16384)), "--output", str(target),
            f"{BASE}/{name}",
        ],
        check=True,
    )


def verify(path: Path, size: int, digest: str) -> None:
    if not path.is_file() or path.is_symlink() or path.stat().st_size != size:
        raise ValueError(f"Missing or incorrect model file: {path}")
    actual = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            actual.update(chunk)
    if actual.hexdigest() != digest:
        raise ValueError(f"Checksum mismatch: {path}")


def install(destination: Path, check_only: bool = False, source: Path | None = None) -> None:
    if destination.is_symlink():
        raise ValueError(f"Refusing linked model: {destination}")
    if check_only or destination.exists():
        for name, size, digest in FILES:
            for parent in Path(name).parents:
                if (destination / parent).is_symlink():
                    raise ValueError(f"Refusing linked model directory: {destination / parent}")
            verify(destination / name, size, digest)
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    # A running host must never discover a partially downloaded model.
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        stage = Path(temp) / destination.name
        for name, size, digest in FILES:
            path = stage / name
            path.parent.mkdir(parents=True, exist_ok=True)
            if source is None:
                download(name, size, path)
            else:
                shutil.copyfile(source / name, path)
            verify(path, size, digest)
        stage.rename(destination)


def embed(destination: Path, local: Path, cache: Path) -> None:
    """Copy only manifest entries; never package arbitrary local files."""
    if destination.exists() or destination.is_symlink():
        raise ValueError(f"Expected a fresh staging directory: {destination}")
    try:
        install(local, check_only=True)
        source = local
    except (OSError, ValueError):
        install(cache)
        source = cache
    install(destination, source=source)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="verify without downloading")
    mode.add_argument("--embed", type=Path, metavar="DESTINATION", help="stage a fresh app resource")
    args = parser.parse_args()
    try:
        if args.embed:
            cache = Path(__file__).parents[1] / ".build" / f"fluid-speech-{REVISION}"
            embed(args.embed, DESTINATION, cache)
        else:
            install(DESTINATION, args.check)
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error)) from error
    print(f"Verified Fluid Speech Pro by FluidVoice: {args.embed or DESTINATION}")
