"""Owner-private, fixed-lifetime bearer hashes for native biometric re-login.

The single engine's handlers perform each read/modify/write without yielding.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import stat
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from ciao.os_support.private import is_private_descriptor_strict, mkstemp_private
from ciao.setup_marker import RUNTIME_DIR_NAME

LIFETIME = 90 * 86400
MAX_DEVICES = 32
_MAX_BYTES = 8192


def store_path(root: Path) -> Path:
    return root / RUNTIME_DIR_NAME / "biometric.store"


@contextmanager
def rotating_password(root: Path) -> Iterator[None]:
    """Stage revocation before committing .env, rolling back a failed write.

    Only the active path authorizes login. A crash or cleanup failure can
    leave a retired file, but password reuse cannot reactivate its records.
    """
    path = store_path(root)
    retired = path.with_suffix(".retired")
    try:
        path.replace(retired)
    except FileNotFoundError:
        yield
        return
    try:
        yield
    except BaseException:
        retired.replace(path)
        raise
    try:
        retired.unlink(missing_ok=True)
    except OSError:
        # The password is committed; keep going so the live signer rotates too.
        pass


def _digest(password: str, credential: str, expires: int) -> str:
    # Bind even an out-of-band password change, without storing a password verifier.
    message = f"ciao-biometric:{expires}:{credential}".encode("ascii")
    return hmac.digest(password.encode(), message, "sha256").hex()


def _read(path: Path) -> dict[str, tuple[str, int]]:
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    except FileNotFoundError:
        return {}
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not is_private_descriptor_strict(fd):
            raise ValueError("unsafe biometric store")
        raw = stream.read(_MAX_BYTES + 1)
    if len(raw) > _MAX_BYTES:
        raise ValueError("oversized biometric store")
    records = json.loads(raw)
    if not isinstance(records, dict) or len(records) > MAX_DEVICES:
        raise ValueError("invalid biometric store")
    now = time.time()
    active = {}
    for key, row in records.items():
        if not (
            re.fullmatch("[a-f0-9]{64}", key)
            and isinstance(row, list) and len(row) == 2
            and isinstance(row[0], str) and re.fullmatch("[a-f0-9]{64}", row[0])
            and type(row[1]) is int
        ):
            raise ValueError("invalid biometric record")
        if now < row[1] <= now + LIFETIME:
            active[key] = (row[0], row[1])
    return active


def _write(path: Path, records: dict[str, tuple[str, int]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = mkstemp_private(dir=path.parent, prefix=".biometric.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="ascii", newline="") as stream:
            if not is_private_descriptor_strict(fd):
                raise ValueError("unsafe biometric store")
            json.dump(records, stream)
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def register(path: Path, password: str) -> dict[str, str] | None:
    records = _read(path)
    if len(records) >= MAX_DEVICES:
        return None
    credential = secrets.token_urlsafe(32)
    revocation = secrets.token_urlsafe(32)
    expires = int(time.time()) + LIFETIME
    records[hashlib.sha256(revocation.encode()).hexdigest()] = (
        _digest(password, credential, expires), expires,
    )
    _write(path, records)
    return {"credential": credential, "revocation": revocation}


def accepts(path: Path, password: str, credential: str) -> bool:
    return any(
        hmac.compare_digest(digest, _digest(password, credential, expires))
        for digest, expires in _read(path).values()
    )


def revoke(path: Path, revocation: str) -> None:
    records = _read(path)
    if records.pop(hashlib.sha256(revocation.encode()).hexdigest(), None) is not None:
        _write(path, records)
