"""Encrypted, portable full backup and safe restore for a Ciaobot install.

This complements the unattended Git memory backup.  The Git backup is the
online, continuously updating safety net for durable memory; this module makes
one password-protected archive an operator can carry to another Mac or Linux
machine and restore there.

The scope is an allowlist, not a copy of the workspace:

* the configured vault and every registered workspace vault (including vaults
  stored outside the install directory);
* per-workspace agent assets and the workspace guide (``skills``, ``subagents``,
  ``commands`` and archived workspaces);
* Ciaobot-owned chat history: active transcripts under the runtime
  ``transcripts/`` directory (normally ``<install>/.runtime/transcripts``, or
  ``install/.runtime/transcripts`` in the archive when the runtime lives
  outside the install) and every Logs archive directory (including each
  ``Logs/Chats`` tree);
* a small allowlist of safe runtime state/configuration files (workspace
  registry, app settings, schedules, chat/project registry and onboarding
  state).

Credentials and provider session state are deliberately absent: ``.env`` files,
``secrets/``, provider mirrors (``.claude``/``.agents``/``.opencode``/``.codex``),
``opencode.json``, custom provider configs, push/VAPID keys, session secrets,
raw provider SDK sessions, caches, dependency trees and temporary files are
never read.  Symlinks are never followed.  Backup creation is gated on the
engine being idle and verifies files did not change while they were archived.

The archive is a private temporary tar.gz encrypted with AES-256-GCM under a
scrypt-derived key.  The authenticated header carries the plaintext length and
SHA-256 so truncation or tampering is detected, and the manifest is itself
encrypted inside the archive.  Passwords are never logged, persisted or echoed.

Restore never writes into the running workspace.  It decrypts and validates the
whole archive into a private staging directory and only publishes it, renamed,
as a fresh directory under ``~/Ciaobot Restore`` (or an explicit test root).
The caller receives cutover instructions; the running install is untouched.
"""

from __future__ import annotations

import base64
import errno
import gzip
import hashlib
import io
import json
import logging
import os
import re
import secrets
import shutil
import stat
import struct
import tarfile
import tempfile
import unicodedata
import zlib
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

from ciao import backup_scope
from ciao.workspace_guide import GUIDE_NAME

logger = logging.getLogger(__name__)

# ── format and policy constants ─────────────────────────────────────────────

FORMAT_NAME = "ciaobot-server-backup"
FORMAT_VERSION = 1
BACKUP_SUFFIX = ".ciaobak"
BACKUP_MAGIC = b"CIAOBOT-SERVER-BACKUP\n"
CIPHER_NAME = "aes-256-gcm"

KDF_N = 2**15
KDF_R = 8
KDF_P = 1
# Restore validates these before calling Scrypt so an untrusted header cannot
# make the engine allocate unbounded memory or burn unbounded CPU.
MAX_KDF_MEMORY_BYTES = 128 * 1024 * 1024
MAX_KDF_WORK = 8 * KDF_N * KDF_R * KDF_P
SALT_BYTES = 16
KEY_BYTES = 32
CHUNK_BYTES = 1024 * 1024

MAX_HEADER_BYTES = 64 * 1024
MAX_PASSWORD_CHARS = 512
MIN_PASSWORD_CHARS = 12
MAX_MEMBERS = 200_000
MAX_PATH_PARTS = 64
MAX_FILE_BYTES = 512 * 1024 * 1024
# The PWA upload route caps one request at ~513 MiB.  Keeping the archive under
# that ceiling means a backup produced here can always be restored through the
# UI instead of producing a file the restore route would refuse.
MAX_ARCHIVE_BYTES = 500 * 1024 * 1024
# Restore uses the same cap for the decrypted tar.gz and extracted payload so a
# crafted archive cannot expand past what a produced backup can contain.
MAX_RESTORE_TOTAL_BYTES = MAX_ARCHIVE_BYTES
MAX_MANIFEST_EXTERNAL_VAULTS = 100
MAX_MANIFEST_BYTES = 1024 * 1024

RESTORE_DIR_NAME = "Ciaobot Restore"
README_NAME = "RECOVERY-README.txt"

#: Runtime files that are genuine user/install state.  Everything else in the
#: runtime directory (session secrets, provider credentials, push subscriptions,
#: VAPID keys, search indexes, logs, locks, temporary writes) is excluded.
SAFE_STATE_FILES: tuple[str, ...] = (
    "workspaces.json",
    "app_settings.json",
    "schedules.json",
    "state.json",
    "web_projects.json",
    "onboarding.json",
)

#: Names that are never part of a backup at any depth, in addition to
#: :mod:`ciao.backup_scope`'s existing refusal list.
_TEMP_PREFIXES = (".ciao-write-", ".tmp-")
_TEMP_SUFFIXES = (".tmp", ".temp", ".swp", ".swo", "~", ".lock", ".bak")
_TEMP_NAMES = frozenset({".DS_Store", "Thumbs.db"})

#: Names of application/checkout trees when a vault is the whole install root
#: (the documented `CIAO_VAULT_ROOT=.` layout).  Notes in ordinary subfolders
#: are still included; these are unrelated source/tooling trees.
_INSTALL_NOISE_DIRS = frozenset(
    {
        "ciao",
        "web",
        "mac",
        "ios",
        "native",
        "site",
        "scripts",
        "tests",
        "evals",
        "docs",
        "node_modules",
        ".venv",
        "venv",
        "dist",
        "build",
    }
)


class RecoveryError(Exception):
    """A refusal or failure with a safe, user-facing message and stable code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(slots=True)
class BackupSummary:
    """What one backup contains, safe to return to the signed-in Settings."""

    created_at: str
    install_root: str = ""
    runtime_root: str = ""
    file_count: int = 0
    total_bytes: int = 0
    categories: dict[str, dict[str, int]] = field(default_factory=dict)
    external_vaults: list[dict[str, str]] = field(default_factory=list)
    skipped_symlinks: int = 0
    skipped_temp: int = 0
    skipped_unsafe: list[str] = field(default_factory=list)
    archive_bytes: int = 0

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(slots=True)
class RestoreResult:
    """Where a validated backup was restored, plus the operator cutover steps."""

    restore_id: str
    restored_to: str
    file_count: int
    total_bytes: int
    manifest: dict[str, Any]
    steps: list[str]
    guide: str

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


# ── small helpers ───────────────────────────────────────────────────────────


def _utcnow() -> datetime:
    return datetime.now(UTC)


def _iso(now: datetime) -> str:
    return now.astimezone(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _validate_password(password: object) -> str:
    if not isinstance(password, str):
        raise RecoveryError("weak_password", "Enter a backup password.")
    if len(password) < MIN_PASSWORD_CHARS:
        raise RecoveryError(
            "weak_password",
            f"Use a password with at least {MIN_PASSWORD_CHARS} characters.",
        )
    if len(password) > MAX_PASSWORD_CHARS:
        raise RecoveryError(
            "weak_password",
            f"Use a password with at most {MAX_PASSWORD_CHARS} characters.",
        )
    return password


def _is_temp_name(name: str) -> bool:
    return (
        name in _TEMP_NAMES
        or name.startswith(_TEMP_PREFIXES)
        or name.endswith(_TEMP_SUFFIXES)
    )


def _excluded_name(name: str, *, install_noise: bool = False) -> bool:
    if name in backup_scope.EXCLUDED_DIRS or name in backup_scope.EXCLUDED_FILES:
        return True
    if name.endswith(backup_scope.EXCLUDED_SUFFIX):
        return True
    if _is_temp_name(name):
        return True
    if name.startswith(".env."):
        return True
    if install_noise and name in _INSTALL_NOISE_DIRS:
        return True
    return False


def _resolved(path: Path) -> Path | None:
    try:
        return path.expanduser().resolve()
    except (OSError, ValueError, RuntimeError):
        return None


def _inside(path: Path, root: Path) -> bool:
    try:
        return path == root or path.is_relative_to(root)
    except ValueError:
        return False


def _slug(text: str, *, fallback: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", text).strip("-._")
    return cleaned[:64] or fallback


def _safe_display_path(path: Path | str) -> str:
    """Escape control characters, and undecodable bytes that cannot be sent as JSON."""
    return "".join(
        ch.encode("unicode_escape").decode("ascii") if unicodedata.category(ch) in {"Cc", "Cs"} else ch
        for ch in str(path)
    )


def _open_path_nofollow(path: Path, *, flags: int) -> int:
    """Open an absolute path without following symlinks in any component.

    ``O_NOFOLLOW`` alone protects the final component; walking every parent
    component with directory descriptors closes the race where a directory is
    swapped for a symlink between planning and reading or while walking.
    """
    path = Path(path)
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    directory = getattr(os, "O_DIRECTORY", 0)
    if not path.is_absolute():
        raise OSError(errno.EINVAL, "path must be absolute")
    parts = path.parts
    if not parts or parts[0] != os.sep:
        raise OSError(errno.EINVAL, "path must be absolute")
    dir_flags = os.O_RDONLY | directory | nofollow
    fd = os.open(os.sep, dir_flags)
    try:
        for index, part in enumerate(parts[1:]):
            if not part or part in (".", "..") or os.sep in part:
                raise OSError(errno.EINVAL, "invalid path component")
            last = index == len(parts) - 2
            child = os.open(part, flags if last else dir_flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


# ── collection ──────────────────────────────────────────────────────────────


@dataclass(slots=True)
class _PlannedFile:
    source: Path
    archive_name: str
    size: int
    category: str
    dev: int = 0
    ino: int = 0
    mtime_ns: int = 0


class _Collector:
    def __init__(self, config, *, install: Path) -> None:
        self.config = config
        self.install = install
        self.files: list[_PlannedFile] = []
        # Directory entries (parent device, parent inode, name), not file inodes:
        # every hard link to a file is a path of its own.
        self.seen: set[tuple[int, int, str]] = set()
        self.categories: dict[str, dict[str, int]] = {}
        self.external_vaults: list[dict[str, str]] = []
        self.skipped_symlinks = 0
        self.skipped_temp = 0
        self.skipped_unsafe: list[str] = []
        self.total_bytes = 0
        self._external_slugs: set[str] = set()
        self._planned_trees: set[tuple[int, int]] = set()
        self._visited_dirs: set[tuple[int, int]] = set()

    # -- bookkeeping --------------------------------------------------------

    def _record(
        self,
        path: Path,
        archive_name: str,
        size: int,
        category: str,
        info: os.stat_result,
    ) -> None:
        self.total_bytes += size
        if self.total_bytes > MAX_ARCHIVE_BYTES:
            raise RecoveryError(
                "backup_too_large",
                "The backup would exceed the 500 MB portable archive limit. "
                "Reduce large files in your vaults or use the Git memory backup.",
            )
        stats = self.categories.setdefault(category, {"files": 0, "bytes": 0})
        stats["files"] += 1
        stats["bytes"] += size
        self.files.append(
            _PlannedFile(
                path,
                archive_name,
                size,
                category,
                int(info.st_dev),
                int(info.st_ino),
                int(info.st_mtime_ns),
            )
        )
        if len(self.files) > MAX_MEMBERS:
            raise RecoveryError(
                "backup_too_large",
                "The backup contains too many files for a portable archive.",
            )

    def _plan_regular(
        self,
        path: Path,
        archive_name: str,
        category: str,
        info: os.stat_result,
        *,
        parent: os.stat_result,
        entry_name: str,
    ) -> None:
        if not stat.S_ISREG(info.st_mode):
            return
        entry = (int(parent.st_dev), int(parent.st_ino), entry_name)
        if entry in self.seen:
            return
        if info.st_size > MAX_FILE_BYTES:
            raise RecoveryError(
                "backup_too_large",
                f"A file is larger than the portable archive limit: {_safe_display_path(path)}",
            )
        self.seen.add(entry)
        self._record(path, archive_name, int(info.st_size), category, info)

    def _plan_file(self, path: Path, archive_name: str, category: str) -> None:
        nofollow = getattr(os, "O_NOFOLLOW", 0)
        nonblock = getattr(os, "O_NONBLOCK", 0)
        try:
            fd = _open_path_nofollow(path, flags=os.O_RDONLY | nofollow | nonblock)
        except FileNotFoundError:
            return
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                self.skipped_symlinks += 1
            else:
                self.skipped_unsafe.append(_safe_display_path(path))
            return
        try:
            info = os.fstat(fd)
        finally:
            os.close(fd)
        # A case-insensitive disk opens AGENTS.md as agents.md. Use the name the
        # directory lists, so a tree walk and this lookup agree on the entry.
        names = os.listdir(path.parent)
        entry_name = path.name if path.name in names else next(
            (name for name in names if name.casefold() == path.name.casefold()), path.name
        )
        self._plan_regular(
            path, archive_name, category, info, parent=os.stat(path.parent), entry_name=entry_name
        )

    def _plan_tree(
        self,
        root: Path,
        prefix: str,
        category: str,
        *,
        install_noise: bool = False,
        require_inside: Path | None = None,
    ) -> None:
        try:
            raw_info = os.lstat(root)
        except FileNotFoundError:
            return
        except OSError:
            self.skipped_unsafe.append(_safe_display_path(root))
            return
        if stat.S_ISLNK(raw_info.st_mode):
            self.skipped_symlinks += 1
            return
        resolved_root = _resolved(root)
        if resolved_root is None or not resolved_root.is_dir():
            self.skipped_unsafe.append(_safe_display_path(root))
            return
        home = _resolved(Path.home())
        if (
            resolved_root == Path("/")
            or (home is not None and resolved_root == home)
            or (_inside(self.install, resolved_root) and resolved_root != self.install)
        ):
            self.skipped_unsafe.append(_safe_display_path(root))
            return
        if require_inside is not None and not _inside(resolved_root, require_inside):
            self.skipped_unsafe.append(_safe_display_path(root))
            return
        dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
        try:
            dir_fd = _open_path_nofollow(resolved_root, flags=dir_flags)
        except OSError:
            self.skipped_unsafe.append(_safe_display_path(root))
            return
        try:
            info = os.fstat(dir_fd)
            if not stat.S_ISDIR(info.st_mode):
                return
            inode = (int(info.st_dev), int(info.st_ino))
            if inode in self._planned_trees:
                return
            self._planned_trees.add(inode)
            self._visited_dirs.add(inode)
            self._walk(
                dir_fd,
                resolved_root,
                prefix.rstrip("/"),
                category,
                install_noise=install_noise,
                at_install=resolved_root == self.install,
            )
        finally:
            os.close(dir_fd)

    def _walk(
        self,
        directory_fd: int,
        directory_path: Path,
        prefix: str,
        category: str,
        *,
        install_noise: bool,
        at_install: bool,
    ) -> None:
        try:
            names = sorted(os.listdir(directory_fd))
            directory_info = os.fstat(directory_fd)
        except OSError:
            self.skipped_unsafe.append(_safe_display_path(directory_path))
            return
        dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
        for name in names:
            if _excluded_name(name, install_noise=install_noise and at_install):
                if _is_temp_name(name):
                    self.skipped_temp += 1
                continue
            path = directory_path / name
            archive_name = f"{prefix}/{name}" if prefix else name
            try:
                info = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
            except OSError:
                self.skipped_unsafe.append(_safe_display_path(path))
                continue
            if stat.S_ISLNK(info.st_mode):
                self.skipped_symlinks += 1
                continue
            if stat.S_ISDIR(info.st_mode):
                _check_source_name(path, archive_name)
                try:
                    child_fd = os.open(name, dir_flags, dir_fd=directory_fd)
                except OSError as exc:
                    if exc.errno == errno.ELOOP:
                        self.skipped_symlinks += 1
                    else:
                        self.skipped_unsafe.append(_safe_display_path(path))
                    continue
                try:
                    child_info = os.fstat(child_fd)
                    if not stat.S_ISDIR(child_info.st_mode):
                        continue
                    child_inode = (int(child_info.st_dev), int(child_info.st_ino))
                    if child_inode in self._visited_dirs:
                        continue
                    self._visited_dirs.add(child_inode)
                    self._walk(
                        child_fd,
                        path,
                        archive_name,
                        category,
                        install_noise=install_noise,
                        at_install=False,
                    )
                finally:
                    os.close(child_fd)
                continue
            if stat.S_ISREG(info.st_mode):
                self._plan_regular(
                    path, archive_name, category, info, parent=directory_info, entry_name=name
                )

    # -- the install's explicit pieces --------------------------------------

    def plan(self) -> None:
        self._plan_history()
        self._plan_vaults()
        self._plan_agent_assets()
        self._plan_archived_workspaces()
        self._plan_state()

    def _log_roots(self) -> list[Path]:
        roots: list[Path] = []
        getter = getattr(self.config, "logs_roots", None)
        if callable(getter):
            try:
                roots = [Path(root) for root in getter()]
            except (OSError, TypeError, ValueError):
                roots = []
        if not roots:
            chats_getter = getattr(self.config, "chats_roots", None)
            if callable(chats_getter):
                try:
                    roots = [Path(root).parent for root in chats_getter()]
                except (OSError, TypeError, ValueError):
                    roots = []
        if not roots:
            roots = [Path(getattr(self.config, "logs_root", self.install / "Logs"))]
        deduped: list[Path] = []
        seen: set[Path] = set()
        for root in roots:
            resolved = _resolved(root)
            key = resolved if resolved is not None else root
            if key in seen:
                continue
            seen.add(key)
            deduped.append(root)
        return deduped

    def _plan_history(self) -> None:
        """Include Ciaobot-owned active transcripts and Logs archive trees."""
        runtime_raw = Path(self.config.state_path).parent
        runtime_resolved = _resolved(runtime_raw)
        home = _resolved(Path.home())
        if (
            runtime_resolved is not None
            and runtime_resolved != Path("/")
            and not (home is not None and runtime_resolved == home)
        ):
            if _inside(runtime_resolved, self.install):
                rel = runtime_resolved.relative_to(self.install).as_posix()
                prefix = "install" if rel == "." else f"install/{rel}"
            else:
                prefix = "install/.runtime"
            self._plan_tree(
                runtime_resolved / "transcripts",
                f"{prefix}/transcripts",
                "chat_history",
            )
        for raw_root in self._log_roots():
            try:
                raw_info = os.lstat(raw_root)
            except FileNotFoundError:
                continue
            except OSError:
                self.skipped_unsafe.append(_safe_display_path(raw_root))
                continue
            if stat.S_ISLNK(raw_info.st_mode):
                self.skipped_symlinks += 1
                continue
            resolved_root = _resolved(raw_root)
            if (
                resolved_root is None
                or not _inside(resolved_root, self.install)
                or resolved_root == self.install
            ):
                self.skipped_unsafe.append(_safe_display_path(raw_root))
                continue
            rel = resolved_root.relative_to(self.install).as_posix()
            self._plan_tree(
                raw_root,
                f"install/{rel}",
                "chat_history",
                require_inside=self.install,
            )

    def _vault_prefix(self, vault: Path, label: str) -> str | None:
        resolved = _resolved(vault)
        if resolved is None or not resolved.is_dir():
            return None
        if _inside(resolved, self.install):
            rel = resolved.relative_to(self.install).as_posix()
            return "install" if rel == "." else f"install/{rel}"
        slug = _slug(label, fallback="vault")
        base = slug
        index = 2
        while slug in self._external_slugs:
            slug = f"{base}-{index}"
            index += 1
        self._external_slugs.add(slug)
        archive_root = f"external-vaults/{slug}"
        self.external_vaults.append(
            {
                "label": label,
                "archive_path": archive_root,
                "original_path": _safe_display_path(resolved),
            }
        )
        return archive_root

    def vault_candidates(self) -> list[tuple[Path, str]]:
        candidates: list[tuple[Path, str]] = []
        primary = _resolved(Path(self.config.vault_root))
        if primary is None:
            raise RecoveryError("unreadable_source", "Cannot resolve the configured vault.")
        candidates.append((primary, "primary"))
        for name in getattr(self.config, "workspace_names", lambda: [])():
            for resolver_name in ("workspace_vault_root", "agent_vault_root"):
                resolver = getattr(self.config, resolver_name, None)
                if resolver is None:
                    continue
                try:
                    path = _resolved(Path(resolver(name)))
                except ValueError:
                    continue
                except OSError as exc:
                    raise RecoveryError("unreadable_source", "Cannot access a workspace vault.") from exc
                if path is None:
                    raise RecoveryError("unreadable_source", "Cannot resolve a workspace vault.")
                candidates.append((path, name or "workspace"))
        return candidates

    def _plan_vaults(self) -> None:
        planned: set[Path] = set()
        candidates = self.vault_candidates()
        for vault, label in candidates:
            if vault in planned:
                continue
            planned.add(vault)
            try:
                vault.stat()
            except FileNotFoundError:
                continue
            home = _resolved(Path.home())
            if vault == Path("/") or (home is not None and vault == home):
                self.skipped_unsafe.append(_safe_display_path(vault))
                continue
            prefix = self._vault_prefix(vault, label)
            if prefix is None:
                continue
            self._plan_tree(
                vault,
                prefix,
                "vault",
                install_noise=(vault == self.install),
            )

    def _plan_agent_assets(self) -> None:
        for agent_root, name in getattr(self.config, "agent_root_targets", lambda: [])():
            root = _resolved(Path(agent_root))
            if root is None or not root.is_dir() or not _inside(root, self.install):
                continue
            rel = root.relative_to(self.install).as_posix()
            prefix = "install" if rel == "." else f"install/{rel}"
            guide = root / GUIDE_NAME
            if guide.is_file() and not guide.is_symlink():
                self._plan_file(guide, f"{prefix}/{GUIDE_NAME}", "assets")
            for durable in backup_scope.DURABLE_ROOTS:
                self._plan_tree(root / durable, f"{prefix}/{durable}", "assets")

    def _plan_archived_workspaces(self) -> None:
        archive = self.install / backup_scope.ARCHIVED_WORKSPACES_DIR
        if archive.is_dir() and not archive.is_symlink():
            self._plan_tree(archive, f"install/{archive.name}", "archived")

    def _plan_state(self) -> None:
        runtime = _resolved(Path(self.config.state_path).parent)
        if runtime is None:
            return
        inside = _inside(runtime, self.install)
        if inside:
            rel = runtime.relative_to(self.install).as_posix()
            prefix = "install" if rel == "." else f"install/{rel}"
        else:
            prefix = "install/.runtime"
        for name in SAFE_STATE_FILES:
            path = runtime / name
            self._plan_file(path, f"{prefix}/{name}", "state")


# ── crypto envelope ─────────────────────────────────────────────────────────


def _derive_key(password: str, salt: bytes, *, n: int, r: int, p: int) -> bytes:
    return Scrypt(salt=salt, length=KEY_BYTES, n=n, r=r, p=p).derive(
        password.encode("utf-8")
    )


def _nonce(counter: int) -> bytes:
    return counter.to_bytes(12, "big")


def _encrypt_file(plain_path: Path, dest: Path, password: str) -> tuple[int, str]:
    """Encrypt ``plain_path`` to ``dest``; returns (plaintext size, sha256)."""
    digest = hashlib.sha256()
    size = 0
    with plain_path.open("rb") as handle:
        while chunk := handle.read(CHUNK_BYTES):
            digest.update(chunk)
            size += len(chunk)
    plain_sha = digest.hexdigest()
    salt = secrets.token_bytes(SALT_BYTES)
    key = _derive_key(password, salt, n=KDF_N, r=KDF_R, p=KDF_P)
    header = {
        "version": FORMAT_VERSION,
        "format": FORMAT_NAME,
        "cipher": CIPHER_NAME,
        "kdf": {
            "name": "scrypt",
            "n": KDF_N,
            "r": KDF_R,
            "p": KDF_P,
            "salt": base64.b64encode(salt).decode("ascii"),
        },
        "chunk_size": CHUNK_BYTES,
        "plain_size": size,
        "plain_sha256": plain_sha,
    }
    header_bytes = json.dumps(
        header, sort_keys=True, separators=(",", ":"), ensure_ascii=True
    ).encode("ascii")
    if len(header_bytes) > MAX_HEADER_BYTES:
        raise RecoveryError("internal", "Could not build the backup header.")
    envelope_header = (
        BACKUP_MAGIC + struct.pack(">I", len(header_bytes)) + header_bytes
    )
    aead = AESGCM(key)
    counter = 0
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(fd, "wb") as out:
        out.write(envelope_header)
        with plain_path.open("rb") as handle:
            while chunk := handle.read(CHUNK_BYTES):
                ciphertext = aead.encrypt(
                    _nonce(counter), chunk, envelope_header + _nonce(counter)
                )
                out.write(struct.pack(">I", len(ciphertext)))
                out.write(ciphertext)
                counter += 1
        out.flush()
        os.fsync(out.fileno())
    return size, plain_sha


def _read_exact(handle: Any, count: int) -> bytes:
    data = handle.read(count)
    if len(data) != count:
        raise RecoveryError(
            "invalid_password", "Could not decrypt the backup. Check the password and file."
        )
    return bytes(data)


def _decrypt_file(archive_path: Path, dest: Path, password: str) -> None:
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(archive_path, os.O_RDONLY | nofollow)
    except OSError as exc:
        raise RecoveryError("invalid_archive", "Could not read the backup file.") from exc
    try:
        handle = os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise
    with handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise RecoveryError("invalid_archive", "Could not read the backup file.")
        if info.st_size > MAX_ARCHIVE_BYTES:
            raise RecoveryError(
                "backup_too_large",
                "This backup exceeds the 500 MB restore limit.",
            )
        if handle.read(len(BACKUP_MAGIC)) != BACKUP_MAGIC:
            raise RecoveryError("invalid_archive", "This file is not a Ciaobot backup.")
        length_raw = handle.read(4)
        if len(length_raw) != 4:
            raise RecoveryError("invalid_archive", "This backup file is incomplete.")
        (header_len,) = struct.unpack(">I", length_raw)
        if header_len == 0 or header_len > MAX_HEADER_BYTES:
            raise RecoveryError("invalid_archive", "This backup file is not valid.")
        header_bytes = _read_exact(handle, header_len)
        try:
            header = json.loads(header_bytes.decode("ascii"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise RecoveryError("invalid_archive", "This backup file is not valid.") from exc
        if not isinstance(header, dict):
            raise RecoveryError("invalid_archive", "This backup file is not valid.")
        if header.get("format") != FORMAT_NAME or header.get("version") != FORMAT_VERSION:
            raise RecoveryError("invalid_archive", "This backup format is not supported.")
        if header.get("cipher") != CIPHER_NAME:
            raise RecoveryError("invalid_archive", "This backup cipher is not supported.")
        kdf = header.get("kdf")
        if not isinstance(kdf, dict) or kdf.get("name") != "scrypt":
            raise RecoveryError("invalid_archive", "This backup encryption is not supported.")
        try:
            n = int(kdf["n"])
            r = int(kdf["r"])
            p = int(kdf["p"])
            salt = base64.b64decode(str(kdf["salt"]), validate=True)
            plain_size = int(header["plain_size"])
            plain_sha = str(header["plain_sha256"])
            chunk_size = int(header["chunk_size"])
        except (KeyError, TypeError, ValueError) as exc:
            raise RecoveryError("invalid_archive", "This backup file is not valid.") from exc
        if (
            len(salt) != SALT_BYTES
            or n < 2**14
            or n > 2**20
            or n & (n - 1)
            or r < 4
            or r > 32
            or p < 1
            or p > 16
            or chunk_size < 64 * 1024
            or chunk_size > 4 * CHUNK_BYTES
            or plain_size < 0
            or plain_size > MAX_RESTORE_TOTAL_BYTES
            or not re.fullmatch(r"[0-9a-f]{64}", plain_sha)
            or 128 * n * r > MAX_KDF_MEMORY_BYTES
            or n * r * p > MAX_KDF_WORK
        ):
            raise RecoveryError("invalid_archive", "This backup file is not valid.")
        try:
            key = _derive_key(password, salt, n=n, r=r, p=p)
        except (ValueError, MemoryError) as exc:
            raise RecoveryError("invalid_archive", "This backup file is not valid.") from exc
        aead = AESGCM(key)
        envelope_header = BACKUP_MAGIC + struct.pack(">I", header_len) + header_bytes
        digest = hashlib.sha256()
        written = 0
        counter = 0
        dest.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            with os.fdopen(fd, "wb") as out:
                while True:
                    frame_len_raw = handle.read(4)
                    if not frame_len_raw:
                        break
                    if len(frame_len_raw) != 4:
                        raise RecoveryError(
                            "invalid_archive", "This backup file is truncated or damaged."
                        )
                    (frame_len,) = struct.unpack(">I", frame_len_raw)
                    if frame_len < 16 or frame_len > chunk_size + 16:
                        raise RecoveryError(
                            "invalid_archive", "This backup file is truncated or damaged."
                        )
                    ciphertext = _read_exact(handle, frame_len)
                    try:
                        chunk = aead.decrypt(
                            _nonce(counter),
                            ciphertext,
                            envelope_header + _nonce(counter),
                        )
                    except InvalidTag as exc:
                        raise RecoveryError(
                            "invalid_password",
                            "Could not decrypt the backup. Check the password and file.",
                        ) from exc
                    if len(chunk) > chunk_size:
                        raise RecoveryError("invalid_archive", "This backup file is not valid.")
                    written += len(chunk)
                    if written > plain_size or written > MAX_RESTORE_TOTAL_BYTES:
                        raise RecoveryError("invalid_archive", "This backup file is not valid.")
                    digest.update(chunk)
                    out.write(chunk)
                    counter += 1
                out.flush()
                os.fsync(out.fileno())
        except BaseException:
            try:
                dest.unlink()
            except OSError:
                pass
            raise
        if written != plain_size or digest.hexdigest() != plain_sha:
            try:
                dest.unlink()
            except OSError:
                pass
            raise RecoveryError("invalid_archive", "This backup file is truncated or damaged.")


# ── backup creation ─────────────────────────────────────────────────────────


def _snapshot_changed() -> RecoveryError:
    return RecoveryError(
        "snapshot_changed",
        "A file changed or became unreadable while the backup was being prepared. "
        "Wait for Ciaobot to be idle and try again.",
    )


def _check_source_name(source: Path, archive_name: str) -> str:
    """Refuse a source that restore would reject, naming what the owner must rename."""
    try:
        return _validate_tar_name(archive_name)
    except RecoveryError as exc:
        raise RecoveryError(
            exc.code,
            "Rename this file or folder, then try the backup again. Its name has a backslash "
            f"or control character, or its path is too long: {_safe_display_path(source)}",
        ) from exc


def _add_file_to_tar(tar: tarfile.TarFile, planned: _PlannedFile) -> None:
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = _open_path_nofollow(planned.source, flags=os.O_RDONLY | nofollow)
    except OSError as exc:
        raise _snapshot_changed() from exc
    try:
        info = os.fstat(fd)
        if (
            not stat.S_ISREG(info.st_mode)
            or int(info.st_dev) != planned.dev
            or int(info.st_ino) != planned.ino
            or int(info.st_mtime_ns) != planned.mtime_ns
            or info.st_size != planned.size
        ):
            raise _snapshot_changed()
        tarinfo = tarfile.TarInfo(name=planned.archive_name)
        tarinfo.size = planned.size
        tarinfo.mtime = int(info.st_mtime)
        tarinfo.mode = 0o600
        tarinfo.uid = 0
        tarinfo.gid = 0
        tarinfo.uname = ""
        tarinfo.gname = ""
        with os.fdopen(fd, "rb", closefd=False) as handle:
            tar.addfile(tarinfo, handle)
            remaining = handle.read(1)
        after = os.fstat(fd)
        if (
            not stat.S_ISREG(after.st_mode)
            or int(after.st_dev) != planned.dev
            or int(after.st_ino) != planned.ino
            or int(after.st_mtime_ns) != planned.mtime_ns
            or after.st_size != planned.size
            or remaining
        ):
            raise _snapshot_changed()
        try:
            verify_fd = _open_path_nofollow(planned.source, flags=os.O_RDONLY | nofollow)
        except OSError as exc:
            raise _snapshot_changed() from exc
        try:
            current = os.fstat(verify_fd)
        finally:
            os.close(verify_fd)
        if (
            not stat.S_ISREG(current.st_mode)
            or int(current.st_dev) != planned.dev
            or int(current.st_ino) != planned.ino
            or int(current.st_mtime_ns) != planned.mtime_ns
            or current.st_size != planned.size
        ):
            raise _snapshot_changed()
    finally:
        os.close(fd)


def _build_archive(config, password: str, now: datetime, *, is_idle: Callable[[], bool] | None = None) -> tuple[Path, BackupSummary, Path]:
    """Write an encrypted archive to a private temporary location."""
    if not is_idle_safe(is_idle):
        raise RecoveryError("busy", "Ciaobot is busy. Wait until chats and updates are idle, then try again.")
    install = _resolved(Path(config.workspace_root))
    if install is None:
        raise RecoveryError("internal", "The Ciaobot workspace path is not readable.")
    collector = _Collector(config, install=install)
    try:
        collector.plan()
    except OSError as exc:
        raise RecoveryError("unreadable_source", "Cannot read all backup sources. Check file permissions.") from exc
    if collector.skipped_unsafe:
        raise RecoveryError("unreadable_source", "Cannot safely read all backup sources. Check paths and permissions.")
    names: set[str] = set()
    for planned in collector.files:
        name = _check_source_name(planned.source, planned.archive_name)
        if name in names or name != planned.archive_name:
            raise RecoveryError("invalid_archive", "Backup paths conflict. Check the configured vaults.")
        names.add(name)
    if not is_idle_safe(is_idle):
        raise RecoveryError("busy", "Ciaobot became busy while the backup was being prepared. Try again when it is idle.")

    temp_dir = Path(tempfile.mkdtemp(prefix="ciaobot-backup-", dir=_private_temp_root()))
    try:
        os.chmod(temp_dir, 0o700)
        tar_path = temp_dir / "snapshot.tar.gz"
        manifest: dict[str, Any] = {
            "format": FORMAT_NAME,
            "format_version": FORMAT_VERSION,
            "created_at": _iso(now),
            "install_root": _safe_display_path(install),
            "runtime_root": _safe_display_path(Path(config.state_path).parent),
            "file_count": len(collector.files),
            "total_bytes": collector.total_bytes,
            "categories": collector.categories,
            "external_vaults": collector.external_vaults,
        }
        manifest_bytes = json.dumps(
            manifest, sort_keys=True, indent=2, ensure_ascii=False
        ).encode("utf-8")
        if (len(manifest_bytes) > MAX_MANIFEST_BYTES
                or collector.total_bytes + len(manifest_bytes) > MAX_RESTORE_TOTAL_BYTES
                or len(collector.external_vaults) > MAX_MANIFEST_EXTERNAL_VAULTS):
            raise RecoveryError("backup_too_large", "The backup exceeds portable restore limits.")
        with tarfile.open(tar_path, "w:gz", compresslevel=6) as tar:
            info = tarfile.TarInfo(name="manifest.json")
            info.size = len(manifest_bytes)
            info.mode = 0o600
            info.mtime = int(now.timestamp())
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            tar.addfile(info, io.BytesIO(manifest_bytes))
            for planned in collector.files:
                if not is_idle_safe(is_idle):
                    raise RecoveryError(
                        "busy",
                        "Ciaobot became busy while the backup was being prepared. Try again when it is idle.",
                    )
                _add_file_to_tar(tar, planned)
        os.chmod(tar_path, 0o600)
        if not is_idle_safe(is_idle):
            raise RecoveryError(
                "busy",
                "Ciaobot became busy while the backup was being prepared. Try again when it is idle.",
            )
        archive_path = temp_dir / f"ciaobot-backup-{now.strftime('%Y%m%d-%H%M%S')}{BACKUP_SUFFIX}"
        _encrypt_file(tar_path, archive_path, password)
        archive_bytes = archive_path.stat().st_size
        if archive_bytes > MAX_ARCHIVE_BYTES:
            raise RecoveryError(
                "backup_too_large",
                "The encrypted backup exceeds the 500 MB portable archive limit.",
            )
        tar_path.unlink(missing_ok=True)
        summary = BackupSummary(
            created_at=manifest["created_at"],
            install_root=manifest["install_root"],
            runtime_root=manifest["runtime_root"],
            file_count=len(collector.files),
            total_bytes=collector.total_bytes,
            categories=collector.categories,
            external_vaults=collector.external_vaults,
            skipped_symlinks=collector.skipped_symlinks,
            skipped_temp=collector.skipped_temp,
            skipped_unsafe=collector.skipped_unsafe,
            archive_bytes=archive_bytes,
        )
        return archive_path, summary, temp_dir
    except BaseException:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise


def is_idle_safe(is_idle: Callable[[], bool] | None) -> bool:
    """Run an optional idle predicate, treating a broken predicate as busy."""
    if is_idle is None:
        return True
    try:
        return bool(is_idle())
    except Exception:  # noqa: BLE001 — fail closed on an idle check error
        return False


def _private_temp_root() -> str:
    """The system temporary directory for private recovery staging."""
    return tempfile.gettempdir()


def create_backup_file(
    config,
    password: str,
    dest: Path,
    *,
    now: datetime | None = None,
    is_idle: Callable[[], bool] | None = None,
) -> BackupSummary:
    """Create an encrypted portable backup at the server-chosen ``dest``.

    ``dest`` must not exist.  The function is synchronous and meant to run in a
    worker thread; the route owns the temp path and streaming the download.
    """
    secret = _validate_password(password)
    archive_path, summary, temp_dir = _build_archive(
        config, secret, now or _utcnow(), is_idle=is_idle
    )
    try:
        fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    except OSError as exc:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise RecoveryError("internal", "Could not allocate a temporary backup file.") from exc
    try:
        with os.fdopen(fd, "wb") as out, archive_path.open("rb") as source:
            shutil.copyfileobj(source, out, length=CHUNK_BYTES)
            out.flush()
            os.fsync(out.fileno())
    except BaseException:
        dest.unlink(missing_ok=True)
        raise
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
    return summary


def create_backup_bytes(
    config,
    password: str,
    *,
    now: datetime | None = None,
    is_idle: Callable[[], bool] | None = None,
) -> tuple[bytes, BackupSummary]:
    """Convenience for tests and small installs: the encrypted archive bytes."""
    secret = _validate_password(password)
    archive_path, summary, temp_dir = _build_archive(
        config, secret, now or _utcnow(), is_idle=is_idle
    )
    try:
        return archive_path.read_bytes(), summary
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


# ── restore ─────────────────────────────────────────────────────────────────


def default_restore_root() -> Path:
    return Path.home() / RESTORE_DIR_NAME


def _validate_tar_name(name: str) -> str:
    if not name or len(name) > 4096 or "\x00" in name or "\\" in name:
        raise RecoveryError("invalid_archive", "The backup contains an unsafe path.")
    if name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        raise RecoveryError("invalid_archive", "The backup contains an unsafe path.")
    parts = PurePosixPath(name).parts
    if not parts or len(parts) > MAX_PATH_PARTS:
        raise RecoveryError("invalid_archive", "The backup contains an unsafe path.")
    if any(part in ("", ".", "..") or len(part) > 1024 for part in parts):
        raise RecoveryError("invalid_archive", "The backup contains an unsafe path.")
    if any(any(ord(ch) < 32 for ch in part) for part in parts):
        raise RecoveryError("invalid_archive", "The backup contains an unsafe path.")
    if parts[0] not in {"manifest.json", "install", "external-vaults"}:
        raise RecoveryError(
            "invalid_archive", "The backup contains entries outside Ciaobot data."
        )
    normalized = "/".join(parts)
    if normalized == "manifest.json":
        return normalized
    if parts[0] == "manifest.json" or len(parts) < 2:
        raise RecoveryError("invalid_archive", "The backup contains an unsafe path.")
    return normalized


def _valid_manifest(value: object) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise RecoveryError("invalid_archive", "The backup manifest is missing or invalid.")
    if value.get("format") != FORMAT_NAME or value.get("format_version") != FORMAT_VERSION:
        raise RecoveryError("invalid_archive", "The backup format is not supported.")
    file_count = value.get("file_count")
    total_bytes = value.get("total_bytes")
    if (
        not isinstance(file_count, int)
        or isinstance(file_count, bool)
        or file_count < 0
        or file_count > MAX_MEMBERS
        or not isinstance(total_bytes, int)
        or isinstance(total_bytes, bool)
        or total_bytes < 0
        or total_bytes > MAX_RESTORE_TOTAL_BYTES
    ):
        raise RecoveryError("invalid_archive", "The backup manifest is invalid.")
    # Return only the validated, normalized fields.  The manifest comes from
    # the untrusted archive: free-form paths, instructions or unknown keys are
    # never echoed into the API response or the recovery guide.
    normalized: dict[str, Any] = {
        "format": FORMAT_NAME,
        "format_version": FORMAT_VERSION,
        "file_count": file_count,
        "total_bytes": total_bytes,
    }
    external_out: list[dict[str, str]] = []
    external = value.get("external_vaults")
    if isinstance(external, list):
        for item in external[:MAX_MANIFEST_EXTERNAL_VAULTS]:
            if not isinstance(item, dict):
                continue
            raw_label = item.get("label")
            label = _slug(raw_label, fallback="vault") if isinstance(raw_label, str) else "vault"
            archive_path = item.get("archive_path")
            if not (
                isinstance(archive_path, str)
                and re.fullmatch(r"external-vaults/[A-Za-z0-9._-]+", archive_path)
            ):
                archive_path = f"external-vaults/{label}"
            external_out.append({"label": label, "archive_path": archive_path})
    if external_out:
        normalized["external_vaults"] = external_out
    return normalized


def _cutover_guide(
    restored: Path,
    config,
    manifest: dict[str, Any],
    restore_id: str,
) -> tuple[list[str], str]:
    workspace = _safe_display_path(_resolved(Path(config.workspace_root)) or Path(config.workspace_root))
    restored_install = str(restored / "install")
    parked = f"{workspace}.before-{restore_id}"
    steps = [
        "Ciaobot is still running from the current workspace; nothing was changed there.",
        "Quit Ciaobot completely (and stop its engine service) before moving folders.",
        f"Move the current workspace aside, for example to {parked}.",
        f"Move the restored install folder into place: {restored_install} → {workspace}.",
        "Restore the trusted .env from the parked workspace or configure a new one before starting the server. Keep it private to the service account.",
        "Start Ciaobot, sign in, and check notes, chats, settings and automations.",
        "Keep the parked copy until you have verified the restored install, then remove it.",
    ]
    external = manifest.get("external_vaults") or []
    if isinstance(external, list) and external:
        labels = []
        for item in external[:20]:
            if isinstance(item, dict) and isinstance(item.get("label"), str):
                labels.append(_slug(item["label"], fallback="vault"))
        if labels:
            steps.insert(
                4,
                "External vaults are under the restored folder's external-vaults directory "
                f"({', '.join(labels)}); point the matching workspaces at those folders or copy them "
                "back to their original locations before starting Ciaobot.",
            )
    steps.append(
        "The backup contains no provider credentials or .env file; sign in to providers again after cutover."
    )
    lines = [
        "Ciaobot portable backup recovery",
        "=================================",
        "",
        f"Restore ID: {restore_id}",
        f"Restored to: {restored}",
        f"Current running workspace (untouched): {workspace}",
        "",
        "Included in this portable backup:",
        "- Vaults: the configured vault and registered workspace vaults (separate vaults restore under external-vaults/).",
        "- Workspace assets: skills, subagents, commands, the workspace guide and archived workspaces.",
        "- Chat history: active transcripts restored under the install's runtime transcripts directory (normally .runtime/transcripts) and Ciaobot Logs archive folders (including per-workspace and shared Logs/Chats).",
        "- State: workspace registry, app settings, schedules, chat/project registry and onboarding state.",
        "Not included: provider credentials and sessions, .env files, secrets, provider mirrors, caches, dependency trees and temporary files.",
        "",
        "Cutover steps",
        "-------------",
        *[f"{index}. {step}" for index, step in enumerate(steps, start=1)],
        "",
        "The running workspace was not modified. Validate the restored copy first;",
        "keep the parked old workspace until you are satisfied.",
    ]
    if isinstance(external, list) and external:
        lines.extend(["", "External vaults in this backup:"])
        for item in external[:50]:
            if isinstance(item, dict):
                label = _slug(str(item.get("label", "vault")), fallback="vault")
                archive_path = item.get("archive_path")
                if isinstance(archive_path, str) and re.fullmatch(
                    r"external-vaults/[A-Za-z0-9._-]+", archive_path
                ):
                    restored_vault = restored / archive_path
                else:
                    restored_vault = restored / "external-vaults" / label
                lines.append(f"- {label}: restored to {restored_vault}")
    guide = "\n".join(lines) + "\n"
    return steps, guide


def restore_backup(
    archive_path: Path,
    password: str,
    *,
    config,
    restore_root: Path | None = None,
    now: datetime | None = None,
) -> RestoreResult:
    """Decrypt, validate and restore an archive to a fresh separate directory.

    The running workspace is never written to.  The result is published only
    after the full archive has decrypted, passed manifest/size/count checks, and
    been extracted without links or unsafe paths.
    """
    secret = _validate_password(password)
    root = Path(restore_root) if restore_root is not None else default_restore_root()
    root = root.expanduser()
    workspace = _resolved(Path(config.workspace_root))
    resolved_root = _resolved(root)
    if resolved_root is None:
        raise RecoveryError("internal", "The restore location is not usable.")
    if workspace is None:
        raise RecoveryError("unsafe_restore_location", "Cannot verify the running workspace.")
    protected = {workspace}
    protected.update(vault for vault, _ in _Collector(config, install=workspace).vault_candidates())
    if any(_inside(resolved_root, path) or _inside(path, resolved_root) for path in protected):
        raise RecoveryError(
            "unsafe_restore_location",
            "Choose a restore location outside the running Ciaobot workspace.",
        )
    if root.is_symlink():
        raise RecoveryError("unsafe_restore_location", "The restore location is a symlink.")
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not root.is_dir():
        raise RecoveryError("unsafe_restore_location", "The restore location is not a directory.")
    try:
        os.chmod(root, 0o700)
    except OSError:
        pass
    stamp = (now or _utcnow()).strftime("%Y%m%d-%H%M%S")
    restore_id = f"restore-{stamp}-{secrets.token_hex(3)}"
    staging = Path(tempfile.mkdtemp(prefix=f".{restore_id}-", dir=root))
    os.chmod(staging, 0o700)
    tar_path = staging / ".snapshot.tar.gz"
    try:
        _decrypt_file(archive_path, tar_path, secret)
        manifest: dict[str, Any] | None = None
        seen: set[str] = set()
        file_count = 0
        payload_bytes = 0
        manifest_bytes = 0
        try:
            with tarfile.open(tar_path, "r:gz") as tar:
                for member in tar:
                    name = _validate_tar_name(member.name)
                    if name in seen:
                        raise RecoveryError(
                            "invalid_archive", "The backup contains duplicate entries."
                        )
                    seen.add(name)
                    if len(seen) > MAX_MEMBERS + 1:
                        raise RecoveryError(
                            "backup_too_large", "The backup contains too many files."
                        )
                    if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                        raise RecoveryError(
                            "invalid_archive", "The backup contains links or special files."
                        )
                    if member.isdir():
                        target = staging / name
                        try:
                            target.mkdir(parents=True, exist_ok=True, mode=0o700)
                        except OSError as exc:
                            raise RecoveryError(
                                "invalid_archive",
                                "The backup contains conflicting entries.",
                            ) from exc
                        continue
                    if not member.isfile():
                        raise RecoveryError(
                            "invalid_archive", "The backup contains unsupported entries."
                        )
                    if member.size < 0 or member.size > MAX_FILE_BYTES:
                        raise RecoveryError(
                            "backup_too_large", "A file in the backup is too large."
                        )
                    if name == "manifest.json":
                        if member.size > MAX_MANIFEST_BYTES or manifest is not None:
                            raise RecoveryError(
                                "invalid_archive", "The backup manifest is invalid."
                            )
                        stream = tar.extractfile(member)
                        if stream is None:
                            raise RecoveryError(
                                "invalid_archive", "The backup manifest is unreadable."
                            )
                        raw_manifest = stream.read(MAX_MANIFEST_BYTES + 1)
                        if len(raw_manifest) != member.size:
                            raise RecoveryError(
                                "invalid_archive", "The backup manifest is invalid."
                            )
                        try:
                            parsed = json.loads(raw_manifest.decode("utf-8"))
                        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                            raise RecoveryError(
                                "invalid_archive", "The backup manifest is invalid."
                            ) from exc
                        manifest = _valid_manifest(parsed)
                        manifest_bytes = member.size
                        fd = os.open(
                            staging / "manifest.json",
                            os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
                            0o600,
                        )
                        with os.fdopen(fd, "wb") as out:
                            out.write(raw_manifest)
                        continue
                    if manifest is None:
                        raise RecoveryError(
                            "invalid_archive", "The backup manifest must come before its files."
                        )
                    payload_bytes += member.size
                    if payload_bytes + manifest_bytes > MAX_RESTORE_TOTAL_BYTES:
                        raise RecoveryError(
                            "backup_too_large", "The backup is too large to restore."
                        )
                    target = staging / name
                    try:
                        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                    except OSError as exc:
                        raise RecoveryError(
                            "invalid_archive", "The backup contains conflicting entries."
                        ) from exc
                    if not _inside(_resolved(target.parent) or staging, staging):
                        raise RecoveryError(
                            "invalid_archive", "The backup contains an unsafe path."
                        )
                    stream = tar.extractfile(member)
                    if stream is None:
                        raise RecoveryError("invalid_archive", "The backup contains an unreadable file.")
                    try:
                        fd = os.open(
                            target,
                            os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
                            0o600,
                        )
                    except OSError as exc:
                        raise RecoveryError(
                            "invalid_archive", "The backup contains conflicting entries."
                        ) from exc
                    written = 0
                    with os.fdopen(fd, "wb") as out:
                        while chunk := stream.read(CHUNK_BYTES):
                            written += len(chunk)
                            if written > member.size:
                                raise RecoveryError(
                                    "invalid_archive", "The backup file size is inconsistent."
                                )
                            out.write(chunk)
                        out.flush()
                        os.fsync(out.fileno())
                    if written != member.size:
                        raise RecoveryError(
                            "invalid_archive", "The backup file size is inconsistent."
                        )
                    file_count += 1
        except (tarfile.TarError, EOFError, gzip.BadGzipFile, zlib.error) as exc:
            raise RecoveryError(
                "invalid_archive", "This backup file is truncated or damaged."
            ) from exc
        if manifest is None:
            raise RecoveryError("invalid_archive", "The backup manifest is missing.")
        if (
            file_count != manifest.get("file_count")
            or payload_bytes != manifest.get("total_bytes")
        ):
            raise RecoveryError(
                "invalid_archive", "The backup contents do not match its manifest."
            )
        final = root / restore_id
        steps, guide = _cutover_guide(final, config, manifest, restore_id)
        fd = os.open(
            staging / README_NAME,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
            0o600,
        )
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as out:
            out.write(guide)
            out.flush()
            os.fsync(out.fileno())
        os.unlink(tar_path)
        if os.path.lexists(final):
            raise RecoveryError("internal", "The restore folder already exists.")
        os.rename(staging, final)
        try:
            os.chmod(final, 0o700)
        except OSError:
            pass
        return RestoreResult(
            restore_id=restore_id,
            restored_to=str(final),
            file_count=file_count,
            total_bytes=payload_bytes,
            manifest=manifest,
            steps=steps,
            guide=guide,
        )
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
