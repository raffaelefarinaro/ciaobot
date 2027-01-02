"""Extract the Kotlin API and only the two native libraries used by it."""
import hashlib
from pathlib import Path
import subprocess
import sys
import zipfile

root = Path(sys.argv[1])
root.mkdir(parents=True, exist_ok=True)
archive = root.parent / "sherpa-2.0.4.aar"
digest = "1a0408dd0b315e20c2f7a340476c56e5581e923f44e0dc38e9f7750640905efc"
if not archive.exists() or hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
    subprocess.run(["curl", "-fsSL", "--retry", "3", "-o", str(archive),
                    "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-2.0.4.aar"], check=True)
if hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
    sys.exit("Invalid sherpa-onnx archive")
with zipfile.ZipFile(archive) as aar:
    aar.extract("classes.jar", root)
    for abi in ("arm64-v8a", "x86_64"):
        for lib in ("onnxruntime", "sherpa-onnx-jni"):
            aar.extract(f"jni/{abi}/lib{lib}.so", root)
