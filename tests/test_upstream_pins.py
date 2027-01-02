"""A new engine or model must be covered by the upkeep check when it lands."""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import upstream_pins as pins_script  # noqa: E402

SHA = "0123456789abcdef0123456789abcdef01234567"


def test_every_pin_is_read_and_every_component_has_a_role():
    pins, unread = pins_script.discover()
    assert {"model", "crate", "git", "release", "maven", "action"} == {pin.kind for pin in pins}
    assert not unread, "Teach scripts/upstream_pins.py to read these pins"
    register = "skills/ciao-upkeep/references/components.md"
    assert not pins_script.unregistered(pins), f"Add a role in {register}"
    assert not pins_script.stale_register(pins), f"Remove from {register}"
    assert all(pin.version[0].isalnum() for pin in pins), "A version variable was not resolved"


@pytest.mark.parametrize(
    ("path", "text", "expected"),
    [
        ("a.kt", f'val rev = "{SHA}"\n"https://huggingface.co/o/m/resolve/$rev/"', ("model", "o/m", SHA)),
        ("a.swift", f'let rev = "{SHA}"\n"https://huggingface.co/o/m/resolve/\\(rev)"', ("model", "o/m", SHA)),
        ("a.py", f'REV = "{SHA}"\nf"https://huggingface.co/o/m/resolve/{{REV}}"', ("model", "o/m", SHA)),
        ("a.sh", f"model o/m {SHA} file", ("model", "o/m", SHA)),
        ("a.sh", "https://github.com/o/r/releases/download/v1.2/r.zip", ("release", "o/r", "v1.2")),
        ("x/Cargo.toml", '[dependencies]\nfast = "=1.2.3"', ("crate", "fast", "1.2.3")),
        ("x/Cargo.toml", f'[dependencies]\nf = {{ git = "https://github.com/o/r.git", rev = "{SHA}" }}', ("git", "o/r", SHA)),
        ("Package.swift", '.package(url: "https://github.com/o/r", exact: "2.0.1")', ("git", "o/r", "2.0.1")),
        ("app/build.gradle.kts", 'implementation("g.h:lib:1.4.0")', ("maven", "g.h:lib", "1.4.0")),
        (".github/workflows/x.yml", "- uses: o/r/sub@v3", ("action", "o/r", "v3")),
    ],
)
def test_pin_formats(path, text, expected):
    found, unread = pins_script.read(path, text)
    assert {(pin.kind, pin.name, pin.version) for pin in found} == {expected}
    assert not unread


def test_unknown_formats_are_reported():
    assert pins_script.read("engine.cfg", f'engine_revision: x\nrevision: "{SHA}"')[1]
    assert pins_script.read("new/Podfile", "pod 'X'")[1]


def test_latest_version_ignores_uploads_and_nightlies(monkeypatch):
    tags = ("models", "nightly", "v1.12.39", "v2.0.4")
    releases = {"nodes": [{"tagName": tag, "isPrerelease": False, "isDraft": False} for tag in tags]}
    answer = {"data": {"r0": {"releases": releases, "refs": {"nodes": []}}}}
    monkeypatch.setattr(pins_script, "_gh", lambda *args: answer)
    latest = pins_script.latest_tags(["o/r"])
    assert pins_script.newer(pins_script.Pin("release", "o/r", "v1.12.39", "f"), latest) == "v2.0.4"
    assert pins_script.newer(pins_script.Pin("release", "o/r", "v2.0.4", "f"), latest) == ""
