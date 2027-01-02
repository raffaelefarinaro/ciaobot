"""Read-only transfers of pinned optional Mac voice assets to signed-in clients."""

from __future__ import annotations

import hashlib
import json
import os
import stat
import sys
from collections import OrderedDict
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from importlib.resources import files
from pathlib import Path
from threading import Lock
from typing import BinaryIO, NamedTuple

from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.types import Receive, Scope, Send


class Asset(NamedTuple):
    name: str
    size: int
    digest: str


class _Stamp(NamedTuple):
    dev: int
    inode: int
    ctime_ns: int
    mtime_ns: int
    size: int
    digest: str


_CATALOG = {
    key: tuple(Asset(*row) for row in rows)
    for key, rows in json.loads(files("ciao.stock").joinpath("voice-models.json").read_text(encoding="utf-8")).items()
}
# The Mac app's folders for dictation models (FluidSpeechAssets.Model.folder). The rest are playback voices.
_DICTATION = {
    "fluid-speech-pro": "FluidSpeechPro/fluid-speech-pro-coreml",
    "cohere-nano": "CohereNano/cohere-transcribe-2.0-nano-coreml-8bit",
}
_CHUNK = 256 * 1024
_HEADERS = {"Cache-Control": "no-store, no-transform"}
# One catalog's worth of stamps. Stripe verification so concurrent requests
# for the same weights hash once without holding the LRU lock during I/O.
_MAX_STAMPS = sum(map(len, _CATALOG.values()))
_STAMPS: OrderedDict[_Stamp, None] = OrderedDict()
_STAMP_LOCK = Lock()
_VERIFY_LOCKS = tuple(Lock() for _ in range(32))


def _root() -> Path | None:
    if sys.platform != "darwin":
        return None
    return Path.home() / "Library/Application Support/Ciaobot"


@contextmanager
def _directory(path: Path, parent: int | None = None) -> Iterator[int]:
    # Walk even the ancestors of Application Support without following a link.
    with ExitStack() as stack:
        for part in path.parts:
            parent = os.open(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=parent)
            stack.callback(os.close, parent)
        assert parent is not None
        yield parent


def _stamp(file: BinaryIO, asset: Asset) -> _Stamp:
    info = os.fstat(file.fileno())
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != asset.size:
        raise OSError("invalid asset")
    return _Stamp(info.st_dev, info.st_ino, info.st_ctime_ns, info.st_mtime_ns, info.st_size, asset.digest)


def _chunks(file: BinaryIO, asset: Asset, stamp: _Stamp) -> Iterator[bytes]:
    remaining = asset.size
    while remaining:
        data = file.read(min(_CHUNK, remaining))
        if not data or _stamp(file, asset) != stamp:
            raise OSError("asset changed")
        remaining -= len(data)
        yield data


def _check_digest(file: BinaryIO, asset: Asset, stamp: _Stamp) -> None:
    if len(asset.digest) == 40:
        digest = hashlib.sha1(f"blob {asset.size}\0".encode(), usedforsecurity=False)
    else:
        digest = hashlib.sha256()
    for data in _chunks(file, asset, stamp):
        digest.update(data)
    if digest.hexdigest() != asset.digest:
        raise OSError("invalid digest")


def _verify(file: BinaryIO, asset: Asset) -> _Stamp:
    with _VERIFY_LOCKS[hash(asset.digest) % len(_VERIFY_LOCKS)]:
        stamp = _stamp(file, asset)
        with _STAMP_LOCK:
            if stamp in _STAMPS:
                _STAMPS.move_to_end(stamp)
                return stamp
        _check_digest(file, asset, stamp)
        with _STAMP_LOCK:
            _STAMPS[stamp] = None
            if len(_STAMPS) > _MAX_STAMPS:
                _STAMPS.popitem(last=False)
        return stamp


class _Download(StreamingResponse):
    """Keep the verified descriptor through the send, including early disconnects."""

    def __init__(self, file: BinaryIO, asset: Asset, stamp: _Stamp):
        self.file = file
        super().__init__(
            _chunks(file, asset, stamp),
            media_type="application/octet-stream",
            headers={**_HEADERS, "Content-Length": str(asset.size)},
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            self.file.close()


def _verified(root: Path, model: str, index: int | None = None) -> _Download | None:
    assets = _CATALOG[model]
    folder = root / (_DICTATION.get(model) or f"VoiceModels/{model}")
    with _directory(folder) as directory, ExitStack() as opened:
        if os.fstat(directory).st_uid != os.getuid():
            raise OSError("invalid owner")
        if model not in _DICTATION:
            names = {asset.name for asset in assets}
            with os.scandir(directory) as entries:
                if any(entry.name not in names for entry in entries):
                    raise OSError("unexpected voice file")
        download = None
        for i, asset in enumerate(assets):
            path = Path(asset.name)
            with _directory(path.parent, directory) as parent:
                # Avoid even opening a device or FIFO. _verify checks the
                # actual open descriptor again in case the name was swapped.
                info = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise OSError("invalid asset")
                fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
            file = opened.enter_context(os.fdopen(fd, "rb", buffering=0))
            stamp = _verify(file, asset)
            if i == index:
                file.seek(0)
                download = _Download(file, asset, stamp)
            else:
                file.close()
        # Transfer ownership of the one remaining open file only after the
        # entire model has passed, even for a direct request without discovery.
        opened.pop_all()
        return download


def _installed() -> list[str]:
    root = _root()
    installed: list[str] = []
    if root is not None:
        for model in _CATALOG:
            try:
                _verified(root, model)
            except OSError:
                continue
            installed.append(model)
    return installed


async def voice_models(request: Request) -> Response:
    return JSONResponse({"models": await run_in_threadpool(_installed)}, headers=_HEADERS)


def voice_model_file(request: Request) -> Response:
    # Starlette dispatches synchronous endpoints and body iterators to workers.
    model = request.path_params["model_id"]
    raw = request.path_params["index"]
    root = _root()
    if root is not None and model in _CATALOG and raw in map(str, range(len(_CATALOG[model]))):
        try:
            download = _verified(root, model, int(raw))
            assert download is not None
            return download
        except OSError:
            pass
    return Response(status_code=404, headers=_HEADERS)
