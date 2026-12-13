#!/usr/bin/env python3
"""Install Fluid Speech Pro by FluidVoice locally, or check the existing model offline."""

import argparse
import hashlib
import subprocess
import tempfile
from pathlib import Path

REVISION = "3b9d38a93d606f84011e5a0a669b7ea146375a22"
BASE = f"https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-coreml/resolve/{REVISION}"
DESTINATION = Path.home() / "Library/Application Support/Ciaobot/FluidSpeechPro/fluid-speech-pro-coreml"
BOOST_REVISION = "accdafd8cf8a2ff1cabe3c11e54416b405d409aa"
BOOST_BASE = f"https://huggingface.co/FluidInference/parakeet-ctc-110m-coreml/resolve/{BOOST_REVISION}"
BOOST_DESTINATION = Path.home() / "Library/Application Support/FluidAudio/Models/parakeet-ctc-110m-coreml"


def manifest(filename: str) -> list[tuple[str, int, str]]:
    lines = Path(__file__).with_name(filename).read_text().splitlines()
    return [(name, int(size), digest) for digest, size, name in (line.split() for line in lines)]


FILES = manifest("fluid-speech.sha256")
BOOST_FILES = manifest("voice-boosting.sha256")


def download(base: str, name: str, size: int, target: Path) -> None:
    print(f"Downloading {name} ({size:,} bytes)", flush=True)
    subprocess.run(
        [
            "/usr/bin/curl", "-q", "--fail", "--silent", "--show-error", "--location",
            "--proto", "=https", "--retry", "2", "--connect-timeout", "20",
            # curl also checks the redirect response, larger than some metadata files.
            "--max-time", "900", "--max-filesize", str(max(size, 16384)), "--output", str(target),
            f"{base}/{name}",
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


def install(destination: Path, check_only: bool = False, *, boosting: bool = False) -> None:
    files = BOOST_FILES if boosting else FILES
    if check_only or destination.exists():
        for name, size, digest in files:
            verify(destination / name, size, digest)
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    # A running host must never discover a partially downloaded model.
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        stage = Path(temp) / destination.name
        for name, size, digest in files:
            path = stage / name
            path.parent.mkdir(parents=True, exist_ok=True)
            download(BOOST_BASE if boosting else BASE, name, size, path)
            verify(path, size, digest)
        stage.rename(destination)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="verify without downloading")
    parser.add_argument("--boosting", action="store_true", help="also provision the Parakeet CTC 110M vocabulary model")
    args = parser.parse_args()
    try:
        install(DESTINATION, args.check)
        if args.boosting:
            install(BOOST_DESTINATION, args.check, boosting=True)
            print(f"Verified Parakeet CTC 110M: {BOOST_DESTINATION}")
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error)) from error
    print(f"Verified Fluid Speech Pro by FluidVoice: {DESTINATION}")
