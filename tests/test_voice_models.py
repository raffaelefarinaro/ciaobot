from __future__ import annotations

import asyncio
import hashlib
import os
import re
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest
from starlette.testclient import TestClient

from ciao.web import routes_voice_models as hub
from ciao.web.app import create_app
from ciao.web.auth import SESSION_COOKIE

BASE = "/api/voice-models"
VOICE = "phonon-40m-de"
FLUID = "fluid-speech-pro"
NANO = "cohere-nano"
CONFIG = b"{}"
WEIGHTS = bytes(range(256)) * 2050
URL = f"{BASE}/{VOICE}/files"


def test_packaged_manifest_matches_swift_file_order_and_pins():
    mac = Path(__file__).resolve().parents[1] / "mac/Sources/CiaobotMac"
    expected = {model: tuple(
        hub.Asset(path, int(size), digest)
        for digest, size, path in (line.split() for line in (mac / f"Resources/{name}.sha256").read_text().splitlines())
    ) for model, name in ((FLUID, "fluid-speech"), (NANO, "cohere-nano"))}
    assets_swift = (mac / "FluidSpeechAssets.swift").read_text()
    for model, folder in hub._DICTATION.items():
        parent, name = folder.split("/")
        assert f'= "{model}"' in assets_swift and f'("{parent}", "{name}")' in assets_swift
    swift = (mac / "VoiceModel.swift").read_text()
    assert 'static let bundled = "phonon-31m-en"' in swift
    catalog = swift.split("static let catalog:", 1)[1]
    for row in catalog.split(".init(id: ")[1:]:
        model = row.split('"')[1]
        if model == "phonon-31m-en":
            continue
        assets = re.findall(r'\.init\("([^"]+)", (\d+), "([a-f0-9]+)"\)', row)
        assert assets and len(assets) == row.count(".init(")
        assert model not in expected
        expected[model] = tuple(hub.Asset(path, int(size), digest) for path, size, digest in assets)
    assert hub._CATALOG == expected
    for model, assets in expected.items():
        assert re.fullmatch(r"[a-z0-9][a-z0-9.-]*", model)
        for asset in assets:
            assert not Path(asset.name).is_absolute() and ".." not in Path(asset.name).parts
            assert asset.size > 0 and len(asset.digest) in {40, 64}


@pytest.fixture
def root(tmp_path, monkeypatch):
    monkeypatch.setattr(hub, "_STAMPS", OrderedDict())
    root = tmp_path.resolve() / "Library/Application Support/Ciaobot"
    voice = root / "VoiceModels" / VOICE
    voice.mkdir(parents=True)
    (voice / "config.json").write_bytes(CONFIG)
    (voice / "model.q8.gguf").write_bytes(WEIGHTS)
    fluid = root / "FluidSpeechPro/fluid-speech-pro-coreml/Encoder.mlmodelc/weights"
    fluid.mkdir(parents=True)
    (fluid / "weight.bin").write_bytes(WEIGHTS)
    sha256 = hashlib.sha256(WEIGHTS).hexdigest()
    blob = hashlib.sha1(b"blob 2\0{}", usedforsecurity=False).hexdigest()
    monkeypatch.setattr(hub, "_root", lambda: root)
    monkeypatch.setattr(hub, "_CATALOG", {
        FLUID: (hub.Asset("Encoder.mlmodelc/weights/weight.bin", len(WEIGHTS), sha256),),
        VOICE: (hub.Asset("config.json", 2, blob), hub.Asset("model.q8.gguf", len(WEIGHTS), sha256)),
    })
    return root


@pytest.fixture
def client(root):
    app = create_app(SimpleNamespace(pwa_auth_token="test"))
    client = TestClient(app, base_url="https://mac.example")
    client.cookies.set(SESSION_COOKIE, app.state.serializer.dumps({"user": "owner"}))
    return client


def test_session_required_before_filesystem_access(client, monkeypatch):
    monkeypatch.setattr(hub, "_root", lambda: pytest.fail("unauthenticated disk access"))
    client.cookies.clear()
    for path in (BASE, f"{URL}/0"):
        assert client.get(path).status_code == 401
        assert client.get(path, headers={"Cookie": f"{SESSION_COOKIE}=bogus"}).status_code == 401


def test_discovery_and_binary_transfer(client, monkeypatch):
    result = client.get(BASE)
    assert result.json() == {"models": [FLUID, VOICE]}
    assert "no-store" in result.headers["cache-control"]
    original = hub._chunks
    sizes = []

    def checked(*args):
        with pytest.raises(RuntimeError):
            asyncio.get_running_loop()
        for chunk in original(*args):
            sizes.append(len(chunk))
            yield chunk

    monkeypatch.setattr(hub, "_chunks", checked)
    for path, data in ((f"{URL}/0", CONFIG), (f"{URL}/1", WEIGHTS), (f"{BASE}/{FLUID}/files/0", WEIGHTS)):
        response = client.get(path, headers={"Accept-Encoding": "gzip", "Range": "bytes=0-1"})
        assert response.status_code == 200
        assert response.content == data
        assert response.headers["content-length"] == str(len(data))
        assert response.headers["content-type"] == "application/octet-stream"
        assert "content-encoding" not in response.headers
        assert "no-store" in response.headers["cache-control"]
    assert max(sizes) <= hub._CHUNK < len(WEIGHTS)


def test_repeated_and_concurrent_reads_hash_only_changed_files(client, root, monkeypatch):
    checked = []
    original = hub._check_digest

    def record(file, asset, stamp):
        checked.append(asset.name)
        original(file, asset, stamp)

    monkeypatch.setattr(hub, "_check_digest", record)
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert list(pool.map(lambda _: hub._installed(), range(8))) == [[FLUID, VOICE]] * 8
    for _ in range(2):
        assert client.get(f"{URL}/0").content == CONFIG
        assert client.get(f"{URL}/1").content == WEIGHTS
        assert client.get(f"{BASE}/{FLUID}/files/0").content == WEIGHTS
    assert checked == ["Encoder.mlmodelc/weights/weight.bin", "config.json", "model.q8.gguf"]

    weights = root / "VoiceModels" / VOICE / "model.q8.gguf"
    before = weights.stat()
    replacement = root / "replacement"
    replacement.write_bytes(b"x" * len(WEIGHTS))
    os.utime(replacement, ns=(before.st_atime_ns, before.st_mtime_ns))
    replacement.replace(weights)
    checked.clear()
    assert client.get(f"{URL}/0").status_code == 404
    assert client.get(f"{URL}/1").status_code == 404
    assert checked == ["model.q8.gguf"] * 2  # Failed hashes are never cached.
    weights.write_bytes(WEIGHTS)
    assert client.get(f"{URL}/1").content == WEIGHTS
    assert client.get(f"{URL}/0").content == CONFIG
    assert checked == ["model.q8.gguf"] * 3


def test_stamp_cache_is_bounded_and_tracks_expected_digest(client, monkeypatch):
    monkeypatch.setattr(hub, "_MAX_STAMPS", 2)
    assert client.get(BASE).json() == {"models": [FLUID, VOICE]}
    assert len(hub._STAMPS) == 2
    config, weights = hub._CATALOG[VOICE]
    monkeypatch.setitem(hub._CATALOG, VOICE, (config, weights._replace(digest="0" * 64)))
    assert client.get(f"{URL}/1").status_code == 404


def test_non_mac(client, monkeypatch):
    monkeypatch.setattr(hub, "_root", lambda: None)
    assert client.get(BASE).json() == {"models": []}
    assert client.get(f"{URL}/0").status_code == 404


def test_only_catalog_ids_and_canonical_indices(client):
    for model in ("phonon-31m-en", "apple", "private", "%2E%2E"):
        assert client.get(f"{BASE}/{model}/files/0").status_code == 404
    for index in ("-1", "+1", "00", "2", "config.json", "9" * 5000):
        assert client.get(f"{URL}/{index}").status_code == 404
    assert client.post(f"{URL}/1").status_code == 405


@pytest.mark.parametrize("damage", [
    "missing", "size", "git", "sha256", "link", "hardlink", "fifo", "directory", "ancestor", "extra",
])
def test_entire_install_required_even_for_direct_get(client, root, damage):
    assert client.get(BASE).json() == {"models": [FLUID, VOICE]}
    folder = root / "VoiceModels" / VOICE
    config = folder / "config.json"
    other = root / "other"
    if damage == "missing":
        config.unlink()
    elif damage == "size":
        config.write_bytes(CONFIG + b" ")
    elif damage == "git":
        config.write_bytes(b"[]")
    elif damage == "sha256":
        (folder / "model.q8.gguf").write_bytes(b"x" * len(WEIGHTS))
    elif damage == "link":
        config.rename(other)
        config.symlink_to(other)
    elif damage == "hardlink":
        os.link(config, other)
    elif damage == "fifo":
        config.unlink()
        os.mkfifo(config)
    elif damage == "directory":
        config.unlink()
        config.mkdir()
    elif damage == "ancestor":
        folder.parent.rename(other)
        folder.parent.symlink_to(other)
    elif damage == "extra":
        (folder / "private").write_bytes(b"secret")
    assert client.get(BASE).json() == {"models": [FLUID]}
    for index in (0, 1):
        response = client.get(f"{URL}/{index}")
        assert response.status_code == 404 and not response.content


def test_nested_fluid_symlink(client, root):
    assert client.get(BASE).json() == {"models": [FLUID, VOICE]}
    folder = root / "FluidSpeechPro/fluid-speech-pro-coreml/Encoder.mlmodelc/weights"
    target = root / "real"
    folder.rename(target)
    folder.symlink_to(target)
    assert client.get(BASE).json() == {"models": [VOICE]}
    assert client.get(f"{BASE}/{FLUID}/files/0").status_code == 404


@pytest.mark.asyncio
async def test_midstream_change_aborts_and_closes_verified_descriptor(root):
    response = await asyncio.to_thread(hub._verified, root, VOICE, 1)
    assert response is not None
    sent = bytearray()

    async def send(message):
        if message["type"] == "http.response.body":
            sent.extend(message["body"])
            (root / "VoiceModels" / VOICE / "model.q8.gguf").write_bytes(b"changed")

    async def receive():
        pytest.fail("unexpected receive")

    # ASGI 2.4 translates stream I/O errors into ClientDisconnect.
    from starlette.requests import ClientDisconnect
    with pytest.raises(ClientDisconnect):
        await response({"type": "http", "asgi": {"spec_version": "2.4"}}, receive, send)
    assert sent == WEIGHTS[:hub._CHUNK]
    assert response.file.closed


def test_cohere_nano_is_served_from_its_own_folder(client, root, monkeypatch):
    weights = root / hub._DICTATION[NANO] / "CohereEncoder1.mlmodelc/weights"
    weights.mkdir(parents=True)
    (weights / "weight.bin").write_bytes(WEIGHTS)
    asset = hub.Asset("CohereEncoder1.mlmodelc/weights/weight.bin", len(WEIGHTS), hashlib.sha256(WEIGHTS).hexdigest())
    monkeypatch.setattr(hub, "_CATALOG", {**hub._CATALOG, NANO: (asset,)})
    assert NANO in client.get(BASE).json()["models"]
    assert client.get(f"{BASE}/{NANO}/files/0").content == WEIGHTS
