"""Offline checks for the optional Fluid Speech Pro model installer."""

import hashlib
import importlib.util
from pathlib import Path

import pytest

SCRIPT = Path(__file__).parents[1] / "mac/scripts/install-fluid-speech.py"
spec = importlib.util.spec_from_file_location("fluid_speech", SCRIPT)
assert spec and spec.loader
fluid = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fluid)


@pytest.fixture
def model(tmp_path, monkeypatch):
    files = {"config.json": b"{}", "Encoder.mlmodelc/weights/weight.bin": b"weights"}
    records = [(name, len(data), hashlib.sha256(data).hexdigest()) for name, data in files.items()]
    monkeypatch.setattr(fluid, "FILES", records)
    return tmp_path / "models/FluidSpeechPro", files


def test_install_publishes_only_verified_model_and_reuses_it_offline(model, monkeypatch):
    root, files = model

    def download(base, name, size, target):
        assert not root.exists()
        assert base == fluid.BASE
        target.write_bytes(files[name])

    monkeypatch.setattr(fluid, "download", download)
    fluid.install(root)
    monkeypatch.setattr(fluid, "download", lambda *_: pytest.fail("already installed"))
    fluid.install(root)
    for name, data in files.items():
        assert (root / name).read_bytes() == data
    (root / "config.json").write_bytes(b"[]")
    with pytest.raises(ValueError, match="config.json"):
        fluid.install(root)
    assert (root / "config.json").read_bytes() == b"[]"


def test_bad_weight_never_becomes_visible(model, monkeypatch):
    root, files = model
    monkeypatch.setattr(fluid, "download", lambda base, name, size, target: target.write_bytes(files[name]))
    files["Encoder.mlmodelc/weights/weight.bin"] = b"corrupt"
    with pytest.raises(ValueError, match="weight.bin"):
        fluid.install(root)
    assert not list(root.parent.iterdir())


def test_boosting_uses_separate_model_and_can_be_checked_offline(model, monkeypatch):
    root, files = model
    target = root.parent / "ctc"
    monkeypatch.setattr(fluid, "BOOST_FILES", [("vocab.json", 2, hashlib.sha256(b"{}").hexdigest())])

    def download(base, name, size, path):
        assert "parakeet-ctc-110m-coreml" in base
        path.write_bytes(files["config.json"])

    monkeypatch.setattr(fluid, "download", download)
    with pytest.raises(ValueError, match="vocab.json"):
        fluid.install(target, check_only=True, boosting=True)
    fluid.install(target, boosting=True)
    assert not root.exists()
    monkeypatch.setattr(fluid, "download", lambda *_: pytest.fail("offline"))
    fluid.install(target, check_only=True, boosting=True)
