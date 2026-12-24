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


def test_check_is_offline_and_rejects_linked_model(model, monkeypatch):
    root, files = model
    monkeypatch.setattr(fluid, "download", lambda *_: pytest.fail("offline"))
    with pytest.raises(ValueError, match="Missing"):
        fluid.install(root, check_only=True)
    assert not root.exists()
    for name, data in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    fluid.install(root, check_only=True)
    linked = root.parent / "linked"
    linked.symlink_to(root, target_is_directory=True)
    with pytest.raises(ValueError, match="linked model"):
        fluid.install(linked, check_only=True)


def test_optional_model_not_provisioned_by_build_or_ci():
    assert SCRIPT.name not in SCRIPT.with_name("build-app.sh").read_text()
    workflows = SCRIPT.parents[2] / ".github/workflows"
    for workflow in workflows.glob("*.yml"):
        text = workflow.read_text()
        assert SCRIPT.name not in text
        assert "mac/.build/fluid-speech-" not in text


def test_download_includes_notices_and_matches_attributed_revision():
    assert {"LICENSE", "NOTICE"} <= {name for name, _, _ in fluid.FILES}
    credits = fluid.MANIFEST.with_name("FluidSpeechPro-Attribution.txt").read_text()
    assert fluid.BASE.replace("/resolve/", "/tree/") in credits
