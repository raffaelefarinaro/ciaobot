"""Descriptor-relative access to an ordinary linked folder.

A folder shared brain is a user's own directory, including one a cloud client
syncs. Reading from it must never follow a symlink out of that directory, so
every operation here works from an open directory descriptor and a recorded
``(st_dev, st_ino)`` chain rather than from a pathname that another process can
swap between validation and use.

``open_chain``/``revalidate_chain`` compare the opened directory chain with the
reviewed chain, so a renamed-away parent is detected.
``open_or_create_private_dir`` opens engine-owned private storage with strict
owner/mode/ACL validation. A volume whose staging directory cannot be proven
private raises :class:`UnsupportedFilesystem`.

The enforced assumption is a non-hostile local caller.
"""

from __future__ import annotations

import ctypes
import errno
import logging
import os
import re
import stat
import struct
import sys
import threading
from collections.abc import Callable
from concurrent.futures import Future
from dataclasses import dataclass
from pathlib import Path
from typing import TypeVar
from uuid import UUID

from ciao.os_support.files import acl_blob_names_other_principals, descriptor_posix_acl_blob
from ciao.os_support.private import is_private_descriptor_strict

logger = logging.getLogger(__name__)
_T = TypeVar("_T")

# Callers hold engine-wide locks while they open a linked folder.
FOLDER_OPEN_TIMEOUT_S = 5.0
_stalled: set[str] = set()
_stalled_lock = threading.Lock()

_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
_ATTR_CMN_RETURNED_ATTRS = 0x80000000
_ATTR_CMN_CRTIME = 0x00000200
_ATTR_CMN_FILEID = 0x02000000
_ATTR_VOL_INFO = 0x80000000
_ATTR_VOL_CAPABILITIES = 0x00020000
_ATTR_VOL_UUID = 0x00040000
_VOL_CAP_FMT_PERSISTENTOBJECTIDS = 0x00000001
_FSOPT_REPORT_FULLSIZE = 0x00000004


@dataclass(frozen=True, slots=True)
class DirectoryIdentity:
    """One directory in the reviewed path chain, as the kernel reports it."""

    dev: int
    ino: int

    @classmethod
    def from_stat(cls, value: os.stat_result) -> DirectoryIdentity:
        return cls(dev=value.st_dev, ino=value.st_ino)

    def matches(self, value: os.stat_result) -> bool:
        return value.st_dev == self.dev and value.st_ino == self.ino


class FolderChanged(OSError):
    """The reviewed folder, or a directory on the way to the note, changed."""


class UnsupportedFilesystem(OSError):
    """The volume cannot carry the operation tag that proves this write."""


class FolderUnresponsive(OSError):
    """The folder did not open in time, so it is unavailable for now."""


def bounded(key: str, call: Callable[[], _T], timeout: float, *, discard: Callable[[_T], None] | None = None) -> _T:
    """Run one blocking folder access on its own thread, for at most ``timeout`` seconds.

    An open can wait for as long as macOS shows a privacy prompt, or a cloud or
    network volume stops answering, and it cannot be cancelled. After a timeout
    every access with the same ``key`` fails at once until the blocked call
    returns, so a dead folder costs one wait and one thread. ``discard``
    releases a result that arrives too late.
    """
    with _stalled_lock:
        if key in _stalled:
            raise FolderUnresponsive(errno.ETIMEDOUT, "the folder is not responding")
    future: Future[_T] = Future()
    abandoned = False

    def run() -> None:
        try:
            result = call()
        except BaseException as exc:  # noqa: BLE001 - re-raised by the caller's result()
            with _stalled_lock:
                _stalled.discard(key)
                future.set_exception(exc)
            return
        with _stalled_lock:
            _stalled.discard(key)
            late = abandoned
            if not late:
                future.set_result(result)
        if late and discard is not None:
            discard(result)

    threading.Thread(target=run, name="folder-access", daemon=True).start()
    try:
        return future.result(timeout)
    except TimeoutError:
        with _stalled_lock:
            if not future.done():
                abandoned = True
                _stalled.add(key)
        if not abandoned:
            return future.result()
        logger.warning(
            "A linked folder did not open within %g s and is unavailable for now. "
            "On macOS, check for an unanswered permission prompt.", timeout,
        )
        raise FolderUnresponsive(errno.ETIMEDOUT, "the folder is not responding") from None


def _directory_flags() -> int:
    return os.O_RDONLY | _DIRECTORY | _NOFOLLOW


def chain_matches(
    expected: list[DirectoryIdentity], actual: list[DirectoryIdentity],
) -> bool:
    return len(expected) == len(actual) and all(
        want.dev == have.dev and want.ino == have.ino
        for want, have in zip(expected, actual)
    )


def open_root(path: str) -> int:
    """Open ``path`` as a directory, refusing a link in the final component."""
    try:
        fd = os.open(path, _directory_flags())
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            raise FolderChanged(errno.ELOOP, "the linked folder is a link or not a directory") from exc
        raise
    try:
        opened = os.fstat(fd)
        if not stat.S_ISDIR(opened.st_mode):
            raise FolderChanged(errno.ENOTDIR, "the linked folder is not a directory")
        try:
            named = os.stat(path, follow_symlinks=False)
        except OSError as exc:
            raise FolderChanged(errno.ELOOP, "the linked folder changed while opening") from exc
        if (named.st_dev, named.st_ino) != (opened.st_dev, opened.st_ino):
            raise FolderChanged(errno.ELOOP, "the linked folder changed while opening")
        return fd
    except BaseException:
        os.close(fd)
        raise


def open_chain(root_path: str, parts: tuple[str, ...]) -> tuple[int, list[DirectoryIdentity]]:
    """Open every directory before the final note name and return the parent.

    ``parts`` is the already-validated relative path; the last element is the
    note file name, so only its ancestors are opened as directories. The
    returned chain starts with the linked root and ends with the note's parent.
    The caller owns the returned descriptor.
    """
    if not parts:
        raise ValueError("a note path needs at least one component")
    root_fd = open_root(root_path)
    parent = root_fd
    try:
        chain = [DirectoryIdentity.from_stat(os.fstat(parent))]
        for part in parts[:-1]:
            try:
                child = os.open(part, _directory_flags(), dir_fd=parent)
            except OSError as exc:
                if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                    raise FolderChanged(
                        errno.ELOOP, "a path component is a link or not a directory"
                    ) from exc
                raise
            try:
                identity = DirectoryIdentity.from_stat(os.fstat(child))
                chain.append(identity)
            except BaseException:
                os.close(child)
                raise
            os.close(parent)
            parent = child
        return parent, chain
    except BaseException:
        os.close(parent)
        raise


def open_linked_chain(parts: tuple[str, ...]) -> tuple[int, list[DirectoryIdentity]]:
    """``open_chain`` from "/" for a folder outside the install, within a time limit."""
    return bounded(
        os.path.join("/", *parts[:-1]), lambda: open_chain("/", parts), FOLDER_OPEN_TIMEOUT_S,
        discard=lambda opened: os.close(opened[0]),
    )


def revalidate_chain(
    root_path: str, parts: tuple[str, ...], expected: list[DirectoryIdentity],
) -> None:
    """Re-open the visible path and require the same directory chain.

    A caller that already holds a descriptor uses this immediately before and
    after a mutation. A rename of the root or a parent makes the visible path
    resolve to a different inode, so the held descriptor no longer describes
    the approved destination.
    """
    try:
        parent_fd, chain = open_chain(root_path, parts)
    except FileNotFoundError as exc:
        raise FolderChanged(errno.ENOENT, "the approved folder path disappeared") from exc
    try:
        if not chain_matches(expected, chain):
            raise FolderChanged(errno.ELOOP, "the approved folder path changed")
    finally:
        os.close(parent_fd)


def _linux_birthtime_ns(fd: int) -> int | None:
    # Linux statx UAPI: a 256-byte result with stx_mask at byte 0 and the
    # stx_btime timestamp at byte 80. AT_EMPTY_PATH queries the open fd.
    at_empty_path = 0x1000
    statx_btime = 0x0800
    libc = ctypes.CDLL(None)
    try:
        statx = libc.statx
    except AttributeError:
        return None
    statx.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p]
    statx.restype = ctypes.c_int
    result = ctypes.create_string_buffer(256)
    if statx(fd, b"", at_empty_path, statx_btime, result) != 0:
        return None
    (mask,) = struct.unpack_from("=I", result)
    if not mask & statx_btime:
        return None
    seconds, nanoseconds = struct.unpack_from("=qI", result, 80)
    return seconds * 1_000_000_000 + nanoseconds if nanoseconds < 1_000_000_000 else None


RegistrationIdentity = tuple[int, int, int] | tuple[str, int, int]
_fgetattrlist: Callable[..., int] | None = None


def _darwin_attributes(fd: int, common: int, volume: int, size: int) -> bytes | None:
    if _fgetattrlist is None:
        return None
    # Darwin sys/attr.h: attrlist has five attribute groups. Request returned
    # masks and a full length so unsupported or truncated data cannot be a pin.
    requested_common = common | _ATTR_CMN_RETURNED_ATTRS
    request = ctypes.create_string_buffer(struct.pack("=HH5I", 5, 0, requested_common, volume, 0, 0, 0))
    header = struct.Struct("=I5I")
    buffer = ctypes.create_string_buffer(header.size + size)
    if _fgetattrlist(fd, request, buffer, len(buffer), _FSOPT_REPORT_FULLSIZE) != 0:
        return None
    length, returned_common, returned_volume, directory, file, fork = header.unpack_from(buffer)
    if (
        length != len(buffer) or returned_common != requested_common
        or (returned_volume & ~_ATTR_VOL_INFO) != (volume & ~_ATTR_VOL_INFO)
        or directory or file or fork
    ):
        return None
    return buffer.raw[header.size:]


def _darwin_registration_identity(fd: int) -> tuple[str, int, int] | None:
    # getattrlist(2) requires separate volume and file ID requests. FILEID is
    # the 64-bit object ID; only use it on a volume that promises persistent IDs.
    # https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/man/man2/getattrlist.2
    volume_format = struct.Struct("=I12xI12x16s")
    volume = _darwin_attributes(
        fd, 0, _ATTR_VOL_INFO | _ATTR_VOL_CAPABILITIES | _ATTR_VOL_UUID, volume_format.size,
    )
    if volume is None:
        return None
    capabilities, valid, uuid_bytes = volume_format.unpack(volume)
    persistent = _VOL_CAP_FMT_PERSISTENTOBJECTIDS
    if not capabilities & valid & persistent or uuid_bytes == bytes(16):
        return None

    object_format = struct.Struct("=qqQ")  # 64-bit Darwin timespec, then uint64_t FILEID
    obj = _darwin_attributes(fd, _ATTR_CMN_CRTIME | _ATTR_CMN_FILEID, 0, object_format.size)
    if obj is None:
        return None
    seconds, nanoseconds, file_id = object_format.unpack(obj)
    birth_ns = seconds * 1_000_000_000 + nanoseconds
    if not (0 <= nanoseconds < 1_000_000_000 and 0 < birth_ns < 2**63 and file_id > 0):
        return None
    return str(UUID(bytes=uuid_bytes)), file_id, birth_ns


def directory_registration_identity(fd: int) -> RegistrationIdentity | None:
    """Persisted graph pin, distinct from the current open's chain and mount."""
    if sys.platform == "darwin":
        return _darwin_registration_identity(fd)
    info = os.fstat(fd)
    birth_ns = getattr(info, "st_birthtime_ns", None)
    if birth_ns is None:
        birth_seconds = getattr(info, "st_birthtime", None)
        if birth_seconds is not None:
            birth_ns = round(birth_seconds * 1_000_000_000)
        elif sys.platform == "linux":
            birth_ns = _linux_birthtime_ns(fd)
    if birth_ns is None or birth_ns <= 0:
        return None
    return info.st_dev, info.st_ino, int(birth_ns)


def directory_ancestry(fd: int, max_levels: int = 128) -> tuple[DirectoryIdentity, ...]:
    """Kernel identities from the open directory to the filesystem root."""
    current = os.dup(fd)
    identities: list[DirectoryIdentity] = []
    try:
        for _ in range(max_levels):
            identity = DirectoryIdentity.from_stat(os.fstat(current))
            if identities and identity == identities[-1]:
                return tuple(identities)
            if identity in identities:
                break
            identities.append(identity)
            upper = os.open("..", _directory_flags(), dir_fd=current)
            os.close(current)
            current = upper
        raise FolderChanged(errno.ELOOP, "could not verify the directory ancestry")
    finally:
        os.close(current)


def mount_identity(fd: int) -> int:
    """The opened object's mount, including same-device Linux bind mounts."""
    if sys.platform == "linux":
        with open(f"/proc/self/fdinfo/{fd}", "rb") as info:
            for line in info.read(1024).splitlines():
                if line.startswith(b"mnt_id:"):
                    return int(line.split(b":", 1)[1])
        raise OSError(errno.EINVAL, "could not verify the descriptor mount")
    return os.fstat(fd).st_dev


@dataclass(frozen=True, slots=True)
class _LinuxMount:
    parent: int
    filesystem: bytes
    root: bytes
    placement: bytes


def _linux_mount_table() -> dict[int, _LinuxMount]:
    limit = 1024 * 1024
    with open("/proc/self/mountinfo", "rb") as info:
        data = info.read(limit + 1)
    if len(data) > limit:
        raise OSError(errno.EINVAL, "mount table exceeds the verification limit")
    mounts: dict[int, _LinuxMount] = {}
    for line in data.splitlines():
        header, marker, _ = line.partition(b" - ")
        fields = header.split(b" ")
        if not marker or len(fields) < 6 or not fields[0].isdigit() or not fields[1].isdigit():
            raise OSError(errno.EINVAL, "could not parse the mount table")
        mount = int(fields[0])
        if mount in mounts:
            raise OSError(errno.EINVAL, "ambiguous mount identity")
        mounts[mount] = _LinuxMount(int(fields[1]), fields[2], fields[3], fields[4])
    return mounts


_MOUNT_PATH_ESCAPES = {b"040": b" ", b"011": b"\t", b"012": b"\n", b"134": b"\\"}


def _linux_mount_path(placement: bytes) -> Path:
    try:
        decoded = re.sub(rb"\\(.{0,3})", lambda match: _MOUNT_PATH_ESCAPES[match[1]], placement)
    except KeyError as exc:
        raise OSError(errno.EINVAL, "invalid mount placement escape") from exc
    path = Path(os.fsdecode(decoded))
    if path.anchor != "/" or ".." in path.parts:
        raise OSError(errno.EINVAL, "invalid mount placement path")
    return path


def full_filesystem_mounts(fd: int, mount: int) -> tuple[Path, ...]:
    """Report Linux placements of the backing filesystem; refuse ambiguous ancestry."""
    if sys.platform != "linux":
        return ()
    mounts = _linux_mount_table()
    selected = mounts.get(mount)
    device = os.fstat(fd).st_dev
    filesystem = b"%d:%d" % (os.major(device), os.minor(device))
    if selected is None or selected.filesystem != filesystem:
        raise FolderChanged(errno.EPERM, "could not find the linked folder's opened mount")
    if selected.root != b"/":
        raise FolderChanged(errno.EPERM, "linked folder is backed by an ambiguous subtree mount")
    related = {key: row for key, row in mounts.items() if row.filesystem == selected.filesystem}
    verified: set[int] = set()
    for placement in related.values():
        current = placement
        seen: set[int] = set()
        while current.parent not in verified:
            parent_id = current.parent
            parent = mounts.get(parent_id)
            if current.placement == b"/" and (parent is None or parent is current):
                break  # The namespace root's parent can be itself or not visible.
            if parent is None or parent_id in seen or parent.root != b"/":
                raise FolderChanged(errno.EPERM, "could not prove the ancestry of a filesystem placement")
            seen.add(parent_id)
            current = parent
        verified.update(seen)
    return tuple(dict.fromkeys(_linux_mount_path(row.placement) for row in related.values()))


def open_directory_nofollow(path: str) -> int:
    """Open a directory without following the final component, checking identity."""
    try:
        fd = os.open(path, _directory_flags())
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            raise FolderChanged(errno.ELOOP, "the directory is a link or not a directory") from exc
        raise
    try:
        opened = os.fstat(fd)
        if not stat.S_ISDIR(opened.st_mode):
            raise FolderChanged(errno.ENOTDIR, "the path is not a directory")
        named = os.stat(path, follow_symlinks=False)
        if (named.st_dev, named.st_ino) != (opened.st_dev, opened.st_ino):
            raise FolderChanged(errno.ELOOP, "the directory changed while opening")
        return fd
    except BaseException:
        os.close(fd)
        raise


def open_or_create_private_dir(
    parent_fd: int, name: str, *, create: bool = True,
) -> tuple[int, DirectoryIdentity]:
    """Open a private directory, creating it if allowed; never chmod an existing one.

    The final component is opened with ``O_NOFOLLOW`` and checked against the
    named inode. A just-created directory is owned by this process, so its mode
    may be tightened through the descriptor. An existing directory must already
    be owned by this user, mode 0700 and free of an external ACL grant; it is
    refused without modification otherwise.
    """
    if not name or "/" in name or name in {".", ".."}:
        raise ValueError("a staging directory name must be one component")
    if create:
        try:
            os.mkdir(name, 0o700, dir_fd=parent_fd)
        except FileExistsError:
            pass
    # No chmod follows: a directory that replaced the one created above must
    # never be modified. 0700 passed to mkdir is only narrowed by umask, so a
    # genuinely new directory is already private; anything else is refused.
    fd = os.open(name, _directory_flags(), dir_fd=parent_fd)
    try:
        opened = os.fstat(fd)
        named = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
        if (
            not stat.S_ISDIR(opened.st_mode)
            or (named.st_dev, named.st_ino) != (opened.st_dev, opened.st_ino)
        ):
            raise FolderChanged(errno.ELOOP, "the staging directory changed while opening")
        if not is_private_descriptor_strict(fd):
            raise UnsupportedFilesystem(
                errno.EACCES,
                "the staging directory is not owner-only or grants an external ACL",
            )
        if sys.platform != "darwin":
            acl = descriptor_posix_acl_blob(fd)
            if acl is not None and acl_blob_names_other_principals(acl):
                raise UnsupportedFilesystem(
                    errno.EACCES,
                    "the staging directory's POSIX ACL grants another principal",
                )
        return fd, DirectoryIdentity.from_stat(opened)
    except BaseException:
        os.close(fd)
        raise


def stat_entry(parent_fd: int, name: str) -> os.stat_result | None:
    """``lstat`` one name relative to ``parent_fd``; ``None`` when absent."""
    try:
        return os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None


def fsync_directory(fd: int) -> None:
    """Flush a directory entry change to stable storage."""
    os.fsync(fd)


def read_regular(
    parent_fd: int, name: str, limit: int, *,
    validate_open: Callable[[int, os.stat_result], None] | None = None,
) -> tuple[bytes, os.stat_result]:
    """Read one existing regular file read-only: no-follow, never blocking on a special file.

    Returns at most ``limit`` bytes and the ``fstat`` of the descriptor that was
    read, so a caller can tell a larger file from a bounded one.
    """
    fd = os.open(name, os.O_RDONLY | _NOFOLLOW | getattr(os, "O_NONBLOCK", 0), dir_fd=parent_fd)
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode):
            raise OSError(errno.EINVAL, "the note is not a regular file")
        if validate_open is not None:
            validate_open(fd, opened)
        return read_all(fd, limit), opened
    finally:
        os.close(fd)


_SF_DATALESS = 0x40000000


def is_dataless(info: os.stat_result) -> bool:
    """True for a macOS file whose content lives only in the cloud."""
    return bool(getattr(info, "st_flags", 0) & _SF_DATALESS)


def read_all(fd: int, limit: int) -> bytes:
    """Read at most ``limit`` bytes from an already-open file descriptor."""
    chunks: list[bytes] = []
    remaining = limit
    while remaining > 0:
        chunk = os.read(fd, remaining)
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


if sys.platform == "darwin":
    _libc = ctypes.CDLL(None, use_errno=True)
    try:
        _darwin_fgetattrlist = _libc.fgetattrlist
    except AttributeError:
        pass
    else:
        _darwin_fgetattrlist.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_ulong]
        _darwin_fgetattrlist.restype = ctypes.c_int
        _fgetattrlist = _darwin_fgetattrlist
