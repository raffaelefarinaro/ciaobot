"""Workspace-local HTML artifacts. Each folder is its own registry entry.

Managed readers and writers share a process/file lock. A publish saves the
previous HTML/data pair before replacing either file; the manifest replacement
commits the pair. An interrupted publish rolls back on the next open.
"""

from __future__ import annotations

import base64
import builtins
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
from contextlib import ExitStack, contextmanager, suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Iterator

from .file_kernel import queue_lock

_MANIFEST = ".artifact.json"
_HTML = "index.html"
_DATA = "data.json"
_MAX_FILE = 4 * 1024 * 1024
_MAX_ASSETS = 8 * 1024 * 1024
_MAX_RENDER = 32 * 1024 * 1024
_ID = re.compile(r"[a-zA-Z0-9_-]{1,80}")
_REV = re.compile(r"[0-9a-f]{64}")
_MIME = {"png": "png", "jpg": "jpeg", "jpeg": "jpeg", "webp": "webp", "gif": "gif"}
_IMAGE = re.compile(r"""(?i)(\bsrc\s*=\s*["'])(?:\./)?(assets/[a-z0-9_-][a-z0-9_.-]*)(?=["'])""")
_README = """# Artifact

Edit `index.html` and `data.json` here. The preview makes the data available
as `JSON.parse(document.getElementById('artifact-data').textContent)`.
Keep scripts and styles inline. Use `src="assets/example.png"` for local images
(PNG, JPEG, GIF, WebP). Images and this README are shared across revisions;
restoring a revision replaces just the HTML and JSON.
"""


class ArtifactConflict(ValueError):
    """The artifact changed since the caller read its revision."""


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _json(value: object) -> str:
    try:
        return json.dumps(value, ensure_ascii=False, allow_nan=False) + "\n"
    except (TypeError, RecursionError) as exc:
        raise ValueError("Invalid artifact JSON") from exc


def _invalid_constant(value: str) -> None:
    raise ValueError("Non-finite JSON number")


def _parse(text: str) -> Any:
    try:
        return json.loads(text, parse_constant=_invalid_constant)
    except (ValueError, RecursionError) as exc:
        raise ValueError("Invalid artifact JSON") from exc


def _text(value: object, limit: int = _MAX_FILE) -> str:
    if not isinstance(value, str) or len(value.encode()) > limit:
        raise ValueError("Invalid or oversized artifact field")
    return value


def _validate(meta: dict[str, Any]) -> None:
    if meta.keys() != {
        "title",
        "project_id",
        "chat_id",
        "origin_chat_id",
        "saved",
        "summary",
        "generation",
        "updated_at",
    }:
        raise ValueError("Invalid artifact metadata")
    if not _text(meta.get("title"), 512).strip():
        raise ValueError("Artifact title is required")
    for key in ("project_id", "chat_id", "origin_chat_id"):
        _text(meta.get(key), 512)
    if not isinstance(meta.get("saved"), bool):
        raise ValueError("Invalid saved flag")
    _text(meta.get("summary"), 8192)
    _text(meta.get("generation"), 64)
    _text(meta.get("updated_at"), 64)


@contextmanager
def _dir(parent: int | None, name: str, *, create: bool = False) -> Iterator[int]:
    if create:
        with suppress(FileExistsError):
            os.mkdir(name, mode=0o700, dir_fd=parent)
    try:
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    except FileNotFoundError:
        raise
    except OSError as exc:
        raise ValueError("Unsafe artifact directory") from exc
    try:
        yield fd
    finally:
        os.close(fd)


def _read(folder: int, name: str, limit: int = _MAX_FILE) -> tuple[bytes, float]:
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    except FileNotFoundError:
        raise
    except OSError as exc:
        raise ValueError("Unsafe artifact file") from exc
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
            raise ValueError("Unsafe or oversized artifact file")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError("Oversized artifact file")
        return data, info.st_mtime
    finally:
        os.close(fd)


def _write(folder: int, name: str, text: str) -> None:
    tmp = ".tmp-" + secrets.token_hex(12)
    fd = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=folder)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(text.encode())
            stream.flush()
            os.fsync(fd)
        os.replace(tmp, name, src_dir_fd=folder, dst_dir_fd=folder)
    finally:
        with suppress(FileNotFoundError):
            os.unlink(tmp, dir_fd=folder)


def _record(folder: int, name: str, limit: int = 65536) -> dict[str, Any]:
    obj = _parse(_read(folder, name, limit)[0].decode())
    if not isinstance(obj, dict):
        raise ValueError("Invalid artifact record")
    return obj


def _snapshot(folder: int, revision: str) -> dict[str, Any]:
    if not isinstance(revision, str) or not _REV.fullmatch(revision):
        raise ValueError("Invalid artifact revision")
    with _dir(folder, ".history") as history:
        row = _record(history, revision + ".json", 13 * _MAX_FILE)
    if row.get("revision") != revision:
        raise ValueError("Mismatched artifact revision")
    _text(row.get("html"))
    _text(row.get("data"))
    _text(row.get("summary"), 8192)
    _text(row.get("updated_at"), 64)
    return row


def _hashes(html: str, data: str) -> dict[str, str]:
    return {
        _HTML: hashlib.sha256(html.encode()).hexdigest(),
        _DATA: hashlib.sha256(data.encode()).hexdigest(),
    }


def _file_hash(folder: int, name: str) -> str:
    return hashlib.sha256(_read(folder, name)[0]).hexdigest()


def _recover(folder: int, meta: dict[str, Any]) -> None:
    try:
        pending = _record(folder, ".pending")
    except FileNotFoundError:
        return
    if pending.get("generation") == meta["generation"]:
        row = _snapshot(folder, pending.get("revision", ""))
        before = _hashes(row["html"], row["data"])
        intent = pending.get("intent")
        if (
            pending.get("before") != before
            or not isinstance(intent, dict)
            or intent.keys() != before.keys()
            or not all(isinstance(value, str) and _REV.fullmatch(value) for value in intent.values())
        ):
            raise ValueError("Invalid artifact recovery record")
        # Only undo bytes this transaction could have installed. An editor
        # may have replaced either file while the engine was down.
        for name, text in ((_HTML, row["html"]), (_DATA, row["data"])):
            if before[name] == intent[name]:
                continue
            try:
                current = _file_hash(folder, name)
            except (FileNotFoundError, ValueError):
                # Keep an external deletion or unsafe replacement intact.
                # The normal load below still enforces file safety.
                continue
            if current == intent[name]:
                _write(folder, name, text)
    os.unlink(".pending", dir_fd=folder)


@dataclass
class _Entry:
    fd: int
    meta: dict[str, Any]
    row: dict[str, Any]
    html: str
    data: str
    images: dict[str, bytes]

    def check_revision(self, expected_revision: str) -> None:
        if expected_revision != self.row["revision"]:
            raise ArtifactConflict("Artifact revision conflict")


def _load(fd: int, artifact_id: str, area: str) -> _Entry:
    meta = _record(fd, _MANIFEST)
    _validate(meta)
    _recover(fd, meta)
    html, html_time = _read(fd, _HTML)
    data, data_time = _read(fd, _DATA)
    digest = hashlib.sha256(meta["generation"].encode())
    files = [_HTML, _DATA]
    images: dict[str, bytes] = {}
    edited = max(html_time, data_time)
    for content in (html, data):
        digest.update(hashlib.sha256(content).digest())
    names = os.listdir(fd)
    if "README.md" in names:
        files.append("README.md")
    if "assets" in names:
        with _dir(fd, "assets") as assets:
            remaining = _MAX_ASSETS
            for name in sorted(os.listdir(assets)):
                if not re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]*", name):
                    continue
                if Path(name).suffix[1:].lower() not in _MIME:
                    continue
                if len(images) >= 128:
                    raise ValueError("Too many artifact images")
                content, modified = _read(assets, name, remaining)
                edited = max(edited, modified)
                remaining -= len(content)
                images["assets/" + name] = content
                digest.update(hashlib.sha256(name.encode()).digest())
                digest.update(hashlib.sha256(content).digest())
        files.extend(images)
    row = {k: meta[k] for k in ("title", "project_id", "origin_chat_id", "chat_id", "saved", "summary")}
    row.update(
        id=artifact_id,
        archived=area == "archived",
        revision=digest.hexdigest(),
        updated_at=max(meta["updated_at"], datetime.fromtimestamp(edited, UTC).isoformat()),
        folder=f"Artifacts/{area}/{artifact_id}",
        files=sorted(files),
    )
    return _Entry(fd, meta, row, html.decode(), data.decode(), images)


class ArtifactStore:
    def __init__(self, vault: Path):
        self.vault = Path(vault).resolve()

    @contextmanager
    def _areas(self, *, create: bool = False) -> Iterator[dict[str, int]]:
        with queue_lock(self.vault / "Artifacts"), ExitStack() as stack:
            if create:
                self.vault.mkdir(parents=True, exist_ok=True)
            areas: dict[str, int] = {}
            try:
                vault = stack.enter_context(_dir(None, str(self.vault)))
                root = stack.enter_context(_dir(vault, "Artifacts", create=create))
            except FileNotFoundError:
                yield areas
                return
            for name in ("active", "archived"):
                with suppress(FileNotFoundError):
                    areas[name] = stack.enter_context(_dir(root, name, create=create))
            yield areas

    @contextmanager
    def _open(self, artifact_id: str, *, move: bool = False) -> Iterator[tuple[_Entry, dict[str, int]]]:
        if not isinstance(artifact_id, str) or not _ID.fullmatch(artifact_id):
            raise ValueError("Invalid artifact id")
        with self._areas(create=move) as areas:
            matches = [area for area, fd in areas.items() if artifact_id in os.listdir(fd)]
            if not matches:
                raise FileNotFoundError(artifact_id)
            if len(matches) != 1:
                raise ValueError("Duplicate artifact id")
            area = matches[0]
            with _dir(areas[area], artifact_id) as fd:
                yield _load(fd, artifact_id, area), areas

    def list(self) -> list[dict[str, Any]]:
        rows = []
        with self._areas() as areas:
            for area, parent in areas.items():
                for name in os.listdir(parent):
                    if _ID.fullmatch(name):
                        with suppress(FileNotFoundError, ValueError), _dir(parent, name) as fd:
                            rows.append(_load(fd, name, area).row)
        return sorted(rows, key=lambda item: item["updated_at"], reverse=True)

    def get(self, artifact_id: str) -> dict[str, Any]:
        with self._open(artifact_id) as (entry, _):
            return entry.row

    def create(
        self,
        title: str,
        html: str,
        *,
        project_id: str = "",
        origin_chat_id: str = "",
        use_origin_chat: bool = False,
        saved: bool = True,
    ) -> dict[str, Any]:
        meta = dict(
            title=title,
            project_id=project_id,
            origin_chat_id=origin_chat_id,
            chat_id=origin_chat_id if use_origin_chat else "",
            saved=saved,
            summary="",
            updated_at=_now(),
            generation=secrets.token_hex(16),
        )
        _validate(meta)
        if not _text(html).strip():
            raise ValueError("Artifact HTML is required")
        artifact_id = secrets.token_hex(16)
        with self._areas(create=True) as areas:
            parent = areas["active"]
            stage = ".new-" + artifact_id
            os.mkdir(stage, mode=0o700, dir_fd=parent)
            try:
                with _dir(parent, stage) as fd:
                    _write(fd, _HTML, html)
                    _write(fd, _DATA, "{}\n")
                    _write(fd, "README.md", _README)
                    _write(fd, _MANIFEST, _json(meta))
                    row = _load(fd, artifact_id, "active").row
                os.rename(stage, artifact_id, src_dir_fd=parent, dst_dir_fd=parent)
                return row
            except BaseException:
                shutil.rmtree(stage, dir_fd=parent)
                raise

    def update(self, artifact_id: str, **changes: Any) -> dict[str, Any]:
        if changes.keys() - {"title", "project_id", "saved", "chat_id", "archived"}:
            raise ValueError("Unknown artifact field")
        with self._open(artifact_id, move="archived" in changes) as (entry, areas):
            archived = changes.pop("archived", entry.row["archived"])
            if not isinstance(archived, bool):
                raise ValueError("Invalid archived flag")
            # Opening a discussion, pinning and archiving do not refresh the data.
            meta = {**entry.meta, **changes}
            _validate(meta)
            area = "archived" if archived else "active"
            moving = archived != entry.row["archived"]
            if moving or meta["project_id"] != entry.meta["project_id"]:
                meta["generation"] = secrets.token_hex(16)
            if moving:
                source = areas["active" if archived else "archived"]
                os.rename(artifact_id, artifact_id, src_dir_fd=source, dst_dir_fd=areas[area])
            try:
                _write(entry.fd, _MANIFEST, _json(meta))
            except BaseException:
                if moving:
                    os.rename(artifact_id, artifact_id, src_dir_fd=areas[area], dst_dir_fd=source)
                raise
            return _load(entry.fd, artifact_id, area).row

    def delete(self, artifact_id: str) -> None:
        with self._open(artifact_id) as (entry, areas):
            if not entry.row["archived"]:
                raise ValueError("Archive the artifact before deleting it")
            shutil.rmtree(artifact_id, dir_fd=areas["archived"])

    def render(self, artifact_id: str) -> str:
        """Serve ONLY with the artifact sandbox CSP (inline scripts are intentional)."""
        with self._open(artifact_id) as (entry, _):
            return self._render(entry.html, entry.data, entry.images)

    @staticmethod
    def _render(html: str, data: str, images: dict[str, bytes], *, preflight: bool = False) -> str:
        data = data.removeprefix("\ufeff")
        _parse(data)
        data = data.replace("<", "\\u003c")
        prefix = (
            '<!doctype html><meta charset="utf-8">'
            '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; '
            "script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; "
            "media-src data:; font-src data:; connect-src 'none'; form-action 'none'; "
            "base-uri 'none'\">"
            f'<script type="application/json" id="artifact-data">{data}</script>'
        )
        html = re.sub(r"(?i)^\s*<!doctype\s+html\s*>", "", html.removeprefix("\ufeff"))
        remaining = _MAX_RENDER - len(prefix.encode()) - len(html.encode())
        if remaining < 0:
            raise ValueError("Oversized artifact preview")
        parts = [prefix]
        start = 0
        for match in _IMAGE.finditer(html):
            path = match[2]
            if path not in images:
                continue
            mime = _MIME[Path(path).suffix[1:].lower()]
            header = f"data:image/{mime};base64,"
            encoded_size = 4 * ((len(images[path]) + 2) // 3)
            url_start = match.end(1)
            remaining -= len(header) + encoded_size - (match.end() - url_start)
            if remaining < 0:
                raise ValueError("Oversized artifact preview")
            if not preflight:
                parts.extend((html[start:url_start], header, base64.b64encode(images[path]).decode()))
                start = match.end()
        if preflight:
            return ""
        parts.append(html[start:])
        return "".join(parts)

    def publish(
        self,
        artifact_id: str,
        *,
        html: str | None = None,
        data: object = None,
        summary: str = "",
        expected_revision: str,
    ) -> dict[str, Any]:
        with self._open(artifact_id) as (entry, _):
            entry.check_revision(expected_revision)
            if entry.row["archived"]:
                raise ValueError("Restore the artifact before publishing")
            return self._publish(
                entry,
                entry.html if html is None else html,
                entry.data if data is None else _json(data),
                summary,
            )

    def _publish(self, entry: _Entry, html: str, data: str, summary: str) -> dict[str, Any]:
        if not _text(html).strip():
            raise ValueError("Artifact HTML is required")
        _text(summary, 8192)
        self._render(html, _text(data), entry.images, preflight=True)
        if html == entry.html and data == entry.data:
            return entry.row
        meta = dict(entry.meta, summary=summary, updated_at=_now(), generation=secrets.token_hex(16))
        _validate(meta)
        row = entry.row
        area = "archived" if row["archived"] else "active"
        snapshot = {key: row[key] for key in ("revision", "updated_at", "summary")}
        snapshot.update(html=entry.html, data=entry.data)
        with _dir(entry.fd, ".history", create=True) as history:
            _write(history, row["revision"] + ".json", _json(snapshot))
        _load(entry.fd, row["id"], area).check_revision(row["revision"])
        before = _hashes(entry.html, entry.data)
        intent = _hashes(html, data)
        _write(
            entry.fd,
            ".pending",
            _json(
                dict(
                    generation=entry.meta["generation"],
                    revision=row["revision"],
                    before=before,
                    intent=intent,
                )
            ),
        )
        try:
            for name, text in ((_HTML, html), (_DATA, data)):
                if before[name] != intent[name]:
                    if _file_hash(entry.fd, name) != before[name]:
                        raise ArtifactConflict("Artifact revision conflict")
                    _write(entry.fd, name, text)
            if any(_file_hash(entry.fd, name) != digest for name, digest in intent.items()):
                raise ArtifactConflict("Artifact revision conflict")
            _write(entry.fd, _MANIFEST, _json(meta))
        finally:
            _recover(entry.fd, _record(entry.fd, _MANIFEST))
        return _load(entry.fd, row["id"], area).row

    def history(self, artifact_id: str) -> builtins.list[dict[str, Any]]:
        with self._open(artifact_id) as (entry, _):
            if ".history" not in os.listdir(entry.fd):
                return []
            rows = []
            with _dir(entry.fd, ".history") as history:
                for name in os.listdir(history):
                    revision = name.removesuffix(".json")
                    if (
                        name.endswith(".json")
                        and _REV.fullmatch(revision)
                        and revision != entry.row["revision"]
                    ):
                        row = _snapshot(entry.fd, revision)
                        rows.append({key: row[key] for key in ("revision", "updated_at", "summary")})
            return sorted(rows, key=lambda item: item["updated_at"], reverse=True)

    def restore(self, artifact_id: str, revision: str, *, expected_revision: str) -> dict[str, Any]:
        with self._open(artifact_id) as (entry, _):
            entry.check_revision(expected_revision)
            if entry.row["archived"]:
                raise ValueError("Restore the artifact before changing revisions")
            row = _snapshot(entry.fd, revision)
            return self._publish(entry, row["html"], row["data"], row["summary"])
