import hashlib
import json
from pathlib import Path
import subprocess
import sys

import httpx
import pytest

import ciao
from ciao import linux_release as release


VERSION = "2.10.0"
WHEEL = b"release bytes"
NAME = f"ciaobot-{VERSION}-py3-none-any.whl"
STAMP = f"CIAOBOT_VERSION={VERSION}\nWHEEL_SHA256={hashlib.sha256(WHEEL).hexdigest()}\n".encode()


@pytest.fixture(autouse=True)
def running(monkeypatch):
    monkeypatch.setattr(ciao, "__version__", "2.9.9")


@pytest.mark.parametrize("value", [
    "2.9.9", "2.9.8", "1.11.0", "2.10.0rc1", "3.0.0-beta", "3.0.0+local",
    "v3.0.0", "03.0.0", "3.0.0\n", "../3.0.0", "3.0.０", "9" * 5000 + ".0.0",
])
def test_reject_before_io(value, tmp_path):
    assert not release.validate_target(value)
    with pytest.raises(ValueError):
        release.stage(tmp_path, value)
    assert not list(tmp_path.iterdir())


@pytest.fixture
def assets(monkeypatch):
    files = {"install.sh": STAMP + b"exit 42\n", NAME: WHEEL}
    calls = []
    monkeypatch.setenv("UV_INDEX", "https://invalid.example")

    def handle(request):
        name = Path(request.url.path).name
        assert str(request.url) == f"https://github.com/raffaelefarinaro/ciaobot/releases/download/v{VERSION}/{name}"
        calls.append(("GET", name))
        return httpx.Response(200, stream=httpx.ByteStream(files[name]))

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(handle), **kw))

    def run(args, *, cwd, timeout, check, env, **kwargs):
        assert 0 < timeout <= 600 and check
        assert set(env) == {"HOME", "PATH"}
        calls.append(args)
        if args[:2] == ("uv", "venv"):
            assert "--relocatable" in args and "--no-config" in args
            (Path(args[-1]) / "bin").mkdir(parents=True)
            (Path(args[-1]) / "bin/python").touch()
        elif args[:3] == ("uv", "pip", "install"):
            assert args[args.index("--python") + 1] == str(cwd / "venv/bin/python")
            assert "--no-config" in args and Path(args[-1]).read_bytes() == WHEEL
        else:
            assert args[:3] == (str(cwd / "venv/bin/python"), "-I", "-B")

    monkeypatch.setattr(subprocess, "run", run)
    return files, calls


@pytest.mark.parametrize("scheme", ["https", "http"])
def test_release_redirects_stay_on_https(tmp_path, monkeypatch, scheme):
    urls = []

    def handle(request):
        urls.append(str(request.url))
        if len(urls) == 1:
            return httpx.Response(302, headers={"Location": f"{scheme}://assets.example/file"})
        return httpx.Response(200, stream=httpx.ByteStream(WHEEL))

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(handle), **kw))
    if scheme == "http":
        with pytest.raises(RuntimeError, match="Insecure"):
            release._download(tmp_path, VERSION, NAME, 100)
        assert len(urls) == 1
    else:
        assert release._download(tmp_path, VERSION, NAME, 100).read_bytes() == WHEEL
        assert urls[1:] == ["https://assets.example/file"]


def test_stages_and_retries_away_from_active(tmp_path, assets):
    _, calls = assets
    active = tmp_path / "releases/2.9.9"
    active.mkdir(parents=True)
    (tmp_path / "active.json").write_text(json.dumps({"version": active.name}))
    target = active.parent / VERSION
    release.stage(tmp_path, VERSION)
    assert (target / "bin/python").is_file()
    assert len(calls) == 6
    assert calls[4][3] == "-c" and calls[4][-1] == VERSION
    assert calls[5][3:] == ("-m", "ciao.release_manifest", "check-static")
    (target / "stale").touch()
    release.stage(tmp_path, VERSION)
    assert not (target / "stale").exists()
    assert json.loads((tmp_path / "active.json").read_text()) == {"version": active.name}
    assert set(active.parent.iterdir()) == {active, target}


@pytest.mark.parametrize("stamp", [
    b"", STAMP * 2, STAMP.replace(b"2.10", b"2.11"), STAMP + b"WHEEL_SHA256=bad\n",
    STAMP.rstrip() + b"; echo bad\n", b"x" * (256 * 1024 + 1),
])
def test_bad_stamp_stops_before_wheel(tmp_path, assets, stamp):
    files, calls = assets
    files["install.sh"] = stamp
    with pytest.raises(RuntimeError):
        release.stage(tmp_path, VERSION)
    assert len(calls) == 1
    assert not list((tmp_path / "releases").iterdir())


def test_bad_digest_stops_before_uv(tmp_path, assets):
    files, calls = assets
    files[NAME] += b"tamper"
    with pytest.raises(RuntimeError, match="SHA256"):
        release.stage(tmp_path, VERSION)
    assert len(calls) == 2


@pytest.mark.parametrize("module, metadata, expected", [
    (VERSION, VERSION, 0), ("2.9.9", VERSION, 1), (VERSION, "2.9.9", 1),
])
def test_preflight_checks_import_and_distribution(tmp_path, module, metadata, expected):
    (tmp_path / "ciao.py").write_text(f"__version__ = {module!r}")
    dist = tmp_path / f"ciaobot-{metadata}.dist-info"
    dist.mkdir()
    (dist / "METADATA").write_text(f"Name: ciaobot\nVersion: {metadata}\n")
    script = f"import sys; sys.path.insert(0, {str(tmp_path)!r}); " + release._VERSION_CHECK
    result = subprocess.run([sys.executable, "-I", "-S", "-c", script, VERSION], timeout=10)
    assert result.returncode == expected


@pytest.mark.parametrize("kind", [
    "active.json", "pending.json", "request.json", "running", "link", "parent", "unmanaged",
])
def test_never_replaces_protected_release(tmp_path, assets, monkeypatch, kind):
    _, calls = assets
    target = tmp_path / "releases" / VERSION
    if kind == "parent":
        (tmp_path / "other").mkdir()
        target.parent.symlink_to(tmp_path / "other")
    if kind == "link":
        target.parent.mkdir()
        target.symlink_to(tmp_path)
    else:
        target.mkdir(parents=True)
    if kind != "unmanaged":
        (target / release._MARKER).touch()
    if kind.endswith(".json"):
        (tmp_path / kind).write_text(json.dumps({"version": VERSION}))
    elif kind == "running":
        monkeypatch.setattr(sys, "prefix", str(target))
    (target / "keep").touch()
    with pytest.raises(RuntimeError):
        release.stage(tmp_path, VERSION)
    assert (target / "keep").exists() and not calls


def test_preflight_timeout_preserves_previous_stage(tmp_path, assets, monkeypatch):
    release.stage(tmp_path, VERSION)
    target = tmp_path / "releases" / VERSION
    (target / "keep").touch()
    run = subprocess.run

    def timeout(args, **kwargs):
        if "-c" in args:
            raise subprocess.TimeoutExpired(args, kwargs["timeout"])
        return run(args, **kwargs)

    monkeypatch.setattr(subprocess, "run", timeout)
    with pytest.raises(RuntimeError, match="python"):
        release.stage(tmp_path, VERSION)
    assert (target / "keep").exists()
    assert list(target.parent.iterdir()) == [target]
