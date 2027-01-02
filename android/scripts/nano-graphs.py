# /// script
# requires-python = ">=3.10"
# dependencies = ["onnx==1.20.0"]
# ///
"""Rebuild the Cohere Nano graphs in app/src/main/assets/nano.

Run `uv run --no-config scripts/nano-graphs.py` from android/. ONNX Runtime
crashes on ARM64 when it packs this model's 4-bit weights for accuracy level 4
(int8). Level 1 (float32) avoids that kernel. The weights are not changed.
"""
import hashlib
from pathlib import Path
import urllib.request

import onnx

BASE = ("https://huggingface.co/Sporer/sherpa-onnx-cohere-transcribe-2.0-nano-int4/resolve/3091c248d38d4a3f4b139c8d08e51c542cc09525/")
GRAPHS = {
    "encoder.onnx": "fe9533c8ca1751a387f953dee23630b93af3a4200753e8c9adc024fb8d13f8c2",
    "decoder.onnx": "f0db3d94f839be3df57a68ae9141d5581b9ce3925abc3af9a5ff1d7cdffaa8ba",
}


def lower(graph: onnx.GraphProto) -> int:
    changed = 0
    for node in graph.node:
        for attribute in node.attribute:
            if node.op_type == "MatMulNBits" and attribute.name == "accuracy_level":
                attribute.i = 1
                changed += 1
            changed += lower(attribute.g)
    return changed


out = Path(__file__).resolve().parents[1] / "app/src/main/assets/nano"
out.mkdir(parents=True, exist_ok=True)
for name, digest in GRAPHS.items():
    with urllib.request.urlopen(BASE + name) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != digest:
        raise SystemExit(f"Invalid {name}")
    model = onnx.load_model_from_string(data)  # leaves the .data references alone
    changed = lower(model.graph)
    if not changed:
        raise SystemExit(f"No 4-bit nodes in {name}")
    data = model.SerializeToString(deterministic=True)
    (out / name).write_bytes(data)
    print(name, changed, "nodes,", len(data), "bytes,", hashlib.sha256(data).hexdigest())
