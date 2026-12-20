"""Offline checks for Fluid Speech Pro provisioning and app packaging."""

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

    def download(name, size, target):
        assert not root.exists()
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
    monkeypatch.setattr(fluid, "download", lambda name, size, target: target.write_bytes(files[name]))
    files["Encoder.mlmodelc/weights/weight.bin"] = b"corrupt"
    with pytest.raises(ValueError, match="weight.bin"):
        fluid.install(root)
    assert not list(root.parent.iterdir())


def test_embed_reuses_only_pinned_files_and_never_links_the_cache(model, monkeypatch):
    root, files = model
    for name, data in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    (root / "private.txt").write_text("local only")
    monkeypatch.setattr(fluid, "download", lambda *_: pytest.fail("offline"))
    bundled = root.parent / "Resources/FluidSpeechPro"
    fluid.embed(bundled, root, root.parent / "cache")
    assert not (bundled / "private.txt").exists()
    (root / "config.json").write_bytes(b"[]")
    fluid.install(bundled, check_only=True)


def test_embed_cold_then_warm_cache_and_reject_linked_model(model, monkeypatch):
    root, files = model
    cache = root.parent / "cache"
    monkeypatch.setattr(fluid, "download", lambda name, size, target: target.write_bytes(files[name]))
    fluid.embed(root.parent / "first", root, cache)
    monkeypatch.setattr(fluid, "download", lambda *_: pytest.fail("offline"))
    fluid.embed(root.parent / "second", root, cache)
    root.symlink_to(cache, target_is_directory=True)
    with pytest.raises(ValueError):
        fluid.install(root, check_only=True)
