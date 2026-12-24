"""The open skill-edit proposals of one workspace, for Memory · Skills.

A skill edit is a proposal file, `<vault>/Workspace/Proposals/<slug>.md`, that an
agent writes and `ciao proposal-check` validates (:mod:`ciao.proposal_files`).
This module reads open proposal files and owns the confined attended decision
operation. Approving opens a draft chat; rejecting changes the proposal's status.

Reading follows the care report's rules (:mod:`ciao.care_report`): `Workspace`
and `Proposals` are opened without following a link, each file is opened
relative to its folder with `O_NOFOLLOW`, must be a regular file with one link,
and is read up to the proposal size cap. Never raises. A file holding
credential-shaped text (by `redact_text`'s rules, on each line, each decoded
field and each word) is listed with its path only (`withheld`), so the value
never reaches the page.
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import json
import os
import re
import secrets
import stat as stat_module
import unicodedata
import yaml
from pathlib import Path
from typing import Any

from ciao import proposal_files
from ciao.care_report import _fd_relative_supported, _is_link, _read_bounded, _read_fd, list_vault_folder
from ciao.redact import redact_text
from ciao.file_kernel import queue_lock

PROPOSALS_PARTS = ("Workspace", proposal_files.PROPOSALS_DIR)
OPEN_STATUSES = ("draft", "ready")
SKILL_EDIT = "skill-edit"
# A real folder holds a handful. At most MAX_ITEMS open skill edits are listed,
# and at most MAX_READS proposal files are read to find them (applied,
# rejected and other kinds count toward the reads only).
MAX_ITEMS = 200
MAX_READS = 1000
_WORD_EDGES = "\"'`()[]{}<>,;."
_SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*\.md")
_TEXT_FIELDS = ("target", "title", "summary", "rationale", "proposed_change")


def _read_snapshot(vault_root: Path, name: str) -> tuple[str, bytes, str]:
    """Read bytes and identity from the same no-follow descriptor."""
    if not _fd_relative_supported() or not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_DIRECTORY"):
        status, raw, _ = _read_bounded(vault_root, (*PROPOSALS_PARTS, name))
        return status, raw, ""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    current = os.open(vault_root, flags)
    try:
        for part in PROPOSALS_PARTS:
            next_fd = os.open(part, flags, dir_fd=current)
            os.close(current)
            current = next_fd
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0), dir_fd=current)
        try:
            before = os.fstat(fd)
            status, raw, _ = _read_fd(fd, limit=proposal_files.MAX_FILE_BYTES)
            info = os.fstat(fd)
            if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (info.st_size, info.st_mtime_ns, info.st_ctime_ns):
                raise OSError("proposal changed during read")
            return status, raw, f"{info.st_dev}:{info.st_ino}"
        finally:
            os.close(fd)
    finally:
        os.close(current)


def _names_fd_relative(vault_root: Path) -> list[str]:
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    directory = getattr(os, "O_DIRECTORY", 0)
    dir_fd = os.open(vault_root, os.O_RDONLY | directory)
    try:
        for folder in PROPOSALS_PARTS:
            next_fd = os.open(folder, os.O_RDONLY | directory | nofollow, dir_fd=dir_fd)
            os.close(dir_fd)
            dir_fd = next_fd
        return os.listdir(dir_fd)
    finally:
        os.close(dir_fd)


def _names_by_path(vault_root: Path) -> list[str]:
    folder = vault_root.resolve()
    for name in PROPOSALS_PARTS:
        folder = folder / name
        info = os.lstat(folder)
        if _is_link(info) or not stat_module.S_ISDIR(info.st_mode):
            raise NotADirectoryError(str(folder))
    return os.listdir(folder)


def _list_names(vault_root: Path) -> tuple[str, list[str]]:
    """Whether the folder is there, and the proposal-shaped file names in it, sorted."""
    if not vault_root.is_dir():
        return "unreadable", []
    try:
        names = _names_fd_relative(vault_root) if _fd_relative_supported() else _names_by_path(vault_root)
    except FileNotFoundError:
        return "missing", []
    except (OSError, ValueError):
        # A link at `Workspace` or `Proposals`, not a folder, unreadable.
        return "unreadable", []
    return "available", sorted(name for name in names if _SLUG.fullmatch(name))


def _bounded_metadata(value: object) -> bool:
    """Refuse cyclic or excessively complex YAML before traversing its values."""
    pending = [(value, 0)]
    seen: set[int] = set()
    visited = 0
    while pending:
        item, depth = pending.pop()
        visited += 1
        if visited > 4096 or depth > 64:
            return False
        if isinstance(item, (dict, list)):
            if id(item) in seen:
                return False
            seen.add(id(item))
            children = item.values() if isinstance(item, dict) else item
            pending.extend((child, depth + 1) for child in children)
    return True


def _text(value: object) -> str:
    return value if isinstance(value, str) else ""


def _date(value: object) -> str:
    if isinstance(value, _dt.datetime):
        return ""
    if isinstance(value, _dt.date):
        return value.isoformat()
    return value if isinstance(value, str) else ""


def _strings(value: object) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        return [entry for item in value for entry in _strings(item)]
    if isinstance(value, dict):
        return [entry for item in value.values() for entry in _strings(item)]
    return []


def _shaped(text: str) -> bool:
    return redact_text(text) != text


def _credential_shaped(text: str, fields: dict[str, Any], body: str) -> bool:
    """Whether the file holds anything `redact_text` would redact.

    Checked on each raw line (what `ciao proposal-check` checks), and again on
    each decoded front matter string and each word of it and of the body, so a
    token behind a harmless label (`key is <blob>`) or one spelled with YAML
    escapes is caught too. A short token with no credential shape still passes:
    these are `redact_text`'s rules, not a secret scanner.
    """
    if any(_shaped(line) for line in text.splitlines()):
        return True
    for value in [*_strings(fields), body]:
        if _shaped(value):
            return True
        if any(_shaped(word.strip(_WORD_EDGES)) for word in value.split()):
            return True
    return False


def _item(name: str, text: str, kinds: tuple[str, ...], statuses: tuple[str, ...] = OPEN_STATUSES) -> dict[str, Any] | None:
    """One file as the page shows it, or None when it is not an open skill edit."""
    parsed = proposal_files.read_front_matter(text)
    if parsed is None:
        return None
    fields, body = parsed
    if not _bounded_metadata(fields):
        raise ValueError("proposal metadata is cyclic or too complex")
    if fields.get("type") not in kinds or fields.get("status") not in statuses:
        return None
    path = "/".join((*PROPOSALS_PARTS, name))
    problems = proposal_files.check(text, filename=name, parent=proposal_files.PROPOSALS_DIR)
    if _credential_shaped(text, fields, body):
        return {
            "path": path, "withheld": True, "status": fields["status"], "created": _date(fields.get("created")),
            "type": fields["type"], "target": "", "title": "", "summary": "", "rationale": "",
            "proposed_change": "", "evidence": [], "body": "", "problems": problems,
        }
    evidence = fields.get("evidence")
    listed = evidence if isinstance(evidence, list) else [evidence] if isinstance(evidence, str) else []
    item: dict[str, Any] = {name_: _text(fields.get(name_)).strip() for name_ in _TEXT_FIELDS}
    item.update({
        "path": path,
        "withheld": False,
        "type": fields["type"],
        "status": fields["status"],
        "created": _date(fields.get("created")),
        "evidence": [entry.strip() for entry in listed if isinstance(entry, str) and entry.strip()][
            : proposal_files.MAX_EVIDENCE_ITEMS
        ],
        "body": body.strip(),
        "problems": problems,
    })
    return item


def _read_proposals(vault_root: Path, kinds: tuple[str, ...], *, include_state: bool = False,
                    statuses: tuple[str, ...] = OPEN_STATUSES) -> dict[str, Any]:
    """The open skill-edit proposals under `<vault_root>/Workspace/Proposals/`. Never raises.

    `found` is false when the folder is missing or is not a plain folder;
    `skipped` counts proposal-named files that could not be read safely
    (a link, too large, unreadable). Items are newest `created` first.
    `truncated` is true when the list stopped at `MAX_ITEMS` open skill edits
    or after `MAX_READS` files.
    """
    folder_state, names = _list_names(vault_root)
    items: list[dict[str, Any]] = []
    skipped = 0
    reads = 0
    truncated = False
    for name in names:
        if len(items) >= MAX_ITEMS or reads >= MAX_READS:
            truncated = True
            break
        reads += 1
        try:
            if include_state:
                status, raw, file_identity = _read_snapshot(vault_root, name)
            else:
                status, raw, _mtime = _read_bounded(vault_root, (*PROPOSALS_PARTS, name))
                file_identity = ""
        except (OSError, ValueError, RuntimeError):
            skipped += 1
            continue
        if status != "ok":
            skipped += 1
            continue
        try:
            item = _item(name, raw.decode("utf-8", errors="replace"), kinds, statuses)
            if item is None and statuses == proposal_files.PROPOSAL_STATUSES:
                skipped += 1
        except (ValueError, RecursionError):
            skipped += 1
            continue
        if item is not None:
            if include_state:
                item["revision"] = hashlib.sha256(raw).hexdigest()
                item["identity"] = file_identity
            items.append(item)
    items.sort(key=lambda entry: entry["path"])
    items.sort(key=lambda entry: entry["created"], reverse=True)
    result = {
        "found": folder_state == "available",
        "items": items,
        "counts": {"waiting": len(items)},
        "skipped": skipped,
        "truncated": truncated,
    }
    if include_state:
        result["folder_state"] = folder_state
    return result


def learning_history(vault_root: Path) -> dict[str, Any]:
    """Bounded decision history, without file contents or review credentials."""
    result = _read_proposals(vault_root, proposal_files.PROPOSAL_TYPES,
                             statuses=proposal_files.PROPOSAL_STATUSES, include_state=True)
    items = result["items"]
    return {
        "incomplete": bool(result["skipped"] or result["truncated"]
                           or result["folder_state"] == "unreadable"
                           or any(i["withheld"] or i["problems"] for i in items)),
        "items": [{key: i[key] for key in ("type", "status", "created", "target")}
                  for i in items if i["type"] in (SKILL_EDIT, "automation")
                  and not i["withheld"] and not i["problems"]],
    }


def read_proposals(vault_root: Path) -> dict[str, Any]:
    """Read open proposals of every supported type with the same bounded scanner."""
    return _read_proposals(vault_root, proposal_files.PROPOSAL_TYPES, include_state=True)


def read_exact_proposal(vault_root: Path, path: str) -> dict[str, Any] | None:
    """Read one proposal independently of the list cap, with the same guards."""
    parts = path.split("/")
    if len(parts) != 3 or tuple(parts[:2]) != PROPOSALS_PARTS or not _SLUG.fullmatch(parts[2]):
        return None
    try:
        status, raw, identity = _read_snapshot(vault_root, parts[2])
        if status != "ok":
            return None
        item = _item(parts[2], raw.decode("utf-8", errors="replace"), proposal_files.PROPOSAL_TYPES,
                     (*OPEN_STATUSES, "applied", "rejected"))
        if item is not None:
            item["revision"] = hashlib.sha256(raw).hexdigest()
            item["identity"] = identity
        return item
    except (OSError, ValueError, RuntimeError, RecursionError):
        return None


# Released 1.10's proposal_kinds.BULLET_RE and proposal_tracking key contract.
_LEGACY_BULLET = re.compile(
    r"^\s*-\s*\[(memory|profile|user|rehome|project|people|learnings|review|category|note_edit|repo)"
    r"(?:[ \t]+([^\]]*))?\]\s+(.+?)"
    r"(?:\s+_\(from:\s*(.+?)\)_)?"
    r"(?:\s+_\(request:\s*(.+?)\)_)?"
    r"(?:\s+_\(decide:\s*(nightly|you)(?:;\s*(.+?))?\)_)?\s*$",
    re.IGNORECASE,
)
_LEGACY_SKILLS = ("Workspace", "Skill-Proposals")
_LEGACY_HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*$")
_LEGACY_CHANGE_HEADINGS = {"proposed change", "proposed edit", "suggested improvement"}
_LEGACY_OPEN = {"pending", "implementing", "interrupted"}
_LEGACY_LIMIT = 256 * 1024
_LEGACY_SIDECAR_ID = re.compile(r"[0-9a-f]{16}")


def _legacy_key(*fields: str) -> str:
    payload = json.dumps(fields, ensure_ascii=False, separators=(",", ":"))
    return "prv_" + hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _legacy_decisions(vault_root: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for suffix in ("jsonl", "log"):
        try:
            status, raw, _ = _read_bounded(
                vault_root, ("Workspace", f"Memory-Proposals.dismissed.{suffix}"), limit=_LEGACY_LIMIT,
            )
        except FileNotFoundError:
            continue
        if status != "ok":
            raise ValueError("Legacy decision history could not be checked")
        for line in raw.decode("utf-8").splitlines():
            if not line.strip():
                continue
            row = json.loads(line)
            if not isinstance(row, dict) or not isinstance(row.get("text"), str):
                raise ValueError("Unrecognised legacy decision")
            if not row.get("history_only"):
                rows.append(row)
    return rows


def _legacy_dedupe_key(text: str) -> str:
    return re.sub(r"[\W_]+", " ", unicodedata.normalize("NFKC", text).casefold()).strip()


def _legacy_sidecar(vault_root: Path, folder: str, identity: str) -> dict[str, Any]:
    if not _LEGACY_SIDECAR_ID.fullmatch(identity):
        return {}
    status, raw, _ = _read_bounded(vault_root, ("Workspace", folder, f"{identity}.json"), limit=_LEGACY_LIMIT)
    record = json.loads(raw) if status == "ok" else None
    if isinstance(record, dict) and type(record.get("schema")) is int and record["schema"] == 1:
        return record
    return {}


def _legacy_pointer_open(
    vault_root: Path, workspace: str, kind: str, target: str, source: str, decisions: list[dict[str, Any]],
) -> bool:
    if kind == "note_edit":
        # v1.10 writes settled/accepted/receipt_id to the exact sidecar before
        # clearing the check or removing the bullet. Its state owns the answer.
        row = _legacy_sidecar(vault_root, "Memory-Note-Edit-Proposals", target).get("proposal")
        return (
            isinstance(row, dict) and row.get("id") == target and row.get("workspace") == workspace
            and row.get("settled") == "" and row.get("accepted") is False and row.get("receipt_id") == ""
        )
    if kind == "review" and (_LEGACY_SIDECAR_ID.fullmatch(target) or source.startswith("skill-draft:")):
        # v1.10 writes this exact synthetic decision before changing the draft.
        # The decision survives even if the draft sidecar is missing.
        decision_key = f"skill-draft:{target}"
        if source.startswith("skill-draft:") and source != decision_key:
            return False
        if any(row["text"] == decision_key for row in decisions):
            return False
        draft = _legacy_sidecar(vault_root, "Skill-Drafts", target)
        return (
            draft.get("id") == target and draft.get("workspace") == workspace
            and draft.get("target") in ("upstream_issue", "new_skill") and draft.get("lifecycle") == "pending"
        )
    return True


def _legacy_bullet(vault_root: Path, workspace: str, key: str) -> dict[str, Any] | None:
    try:
        status, raw, _ = _read_bounded(vault_root, ("Workspace", "Memory-Proposals.md"), limit=_LEGACY_LIMIT)
    except FileNotFoundError:
        return None
    if status != "ok":
        return None
    for line in raw.decode("utf-8").splitlines():
        match = _LEGACY_BULLET.fullmatch(line) if len(line) <= 4_000 else None
        if match is None:
            continue
        kind = match[1].lower()
        target, text, source, request = ((match[i] or "").strip() for i in (2, 3, 4, 5))
        if _legacy_key(workspace, kind, text, source, target, request) != key:
            continue
        dedupe = _legacy_dedupe_key(text)
        decisions = _legacy_decisions(vault_root)
        if any(_legacy_dedupe_key(row["text"]) == dedupe for row in decisions):
            return None
        if not _legacy_pointer_open(vault_root, workspace, kind, target, source, decisions):
            return None
        if _credential_shaped(line, {}, ""):
            return {"withheld": True}
        return {"kind": kind, "target": target, "text": text, "source": source,
                "request": request, "decider": (match[6] or "").lower(),
                "reason": (match[7] or "").strip(), "withheld": False}
    return None


def _legacy_skill_sections(body: str) -> tuple[str, list[str]]:
    """Read the released change join and fence rules, without rendering Markdown."""
    sections: list[tuple[str, list[str]]] = []
    title_seen = False
    heading = ""
    lines: list[str] = []
    fence = ""
    for line in body.splitlines():
        marker = line.lstrip()[:3]
        if marker in ("```", "~~~"):
            fence = "" if fence == marker else fence or marker
            lines.append(line)
            continue
        match = _LEGACY_HEADING.match(line) if not fence else None
        if match is None:
            lines.append(line)
            continue
        sections.append((heading, lines))
        if match[1] == "#" and not title_seen and match[2]:
            title_seen = True
            heading = ""
        else:
            heading = match[2].casefold()
        lines = []
    sections.append((heading, lines))
    changes = ["\n".join(content).strip() for name, content in sections if name in _LEGACY_CHANGE_HEADINGS]
    origins = [line.strip() for name, content in sections if name == "origins" for line in content
               if line.strip() and not line.strip().startswith("```")]
    return "\n\n".join(change for change in changes if change), origins


def _legacy_skill_header(text: str) -> tuple[dict[str, str], str] | None:
    """Released records use line-based metadata and JSON-quoted scalar strings."""
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return None
    fields: dict[str, str] = {}
    for index, line in enumerate(lines[1:], 1):
        if line.strip() == "---":
            return fields, "\n".join(lines[index + 1:])
        if not line or line[0].isspace() or line.startswith("#"):
            continue
        key, separator, value = line.partition(":")
        if not separator:
            continue
        key = key.strip()
        if key in fields:
            return None
        value = value.strip()
        if value.startswith('"') and value.endswith('"'):
            value = _text(json.loads(value))
        fields[key] = value
    return None


def _legacy_skill_is_open(
    vault_root: Path, workspace: str, skill: str, proposal_id: str, change: str, origins: list[str],
) -> bool:
    linked = set()
    for line in origins:
        origin = json.loads(line)
        if (
            not isinstance(origin, dict) or type(origin.get("schema")) is not int or origin["schema"] != 1
            or origin.get("workspace", workspace) != workspace or _text(origin.get("state")) not in _LEGACY_OPEN
            or not all(isinstance(origin.get(field), str) and origin[field] for field in ("learning_id", "finding"))
        ):
            return False  # Do not expose a mixed or unprovable record as open.
        finding = " ".join(re.findall(r"[a-z0-9]+", origin["finding"].lower()))
        linked.add((origin["learning_id"], finding))
    ordinary = "change:" + hashlib.sha256(" ".join(change.split()).encode()).hexdigest()
    for row in _legacy_decisions(vault_root):
        if row["text"] != f"skill:{skill}" and row.get("proposal_id") != proposal_id:
            continue
        finding = row.get("finding", "")
        learning_id = row.get("learning_id", "")
        if (
            row["text"] != f"skill:{skill}" or row.get("proposal_id", proposal_id) != proposal_id
            or not isinstance(finding, str) or not isinstance(learning_id, str)
            or not finding or finding == "legacy:unresolved"
        ):
            return False
        if learning_id:
            normalized = " ".join(re.findall(r"[a-z0-9]+", finding.lower()))
            if (learning_id, normalized) in linked:
                return False
        elif not finding.startswith("change:") or finding == ordinary:
            return False
    return True


def _legacy_skill(vault_root: Path, workspace: str, key: str) -> dict[str, Any] | None:
    names = sorted(list_vault_folder(vault_root, _LEGACY_SKILLS))
    for name in names[:MAX_ITEMS]:
        if not name.endswith(".md") or name.startswith(".") or "\\" in name:
            continue
        skill = name.removesuffix(".md")
        try:
            status, raw, _ = _read_bounded(vault_root, (*_LEGACY_SKILLS, name), limit=proposal_files.MAX_FILE_BYTES)
            if status != "ok":
                continue
            text = raw.decode("utf-8")
            parsed = _legacy_skill_header(text)
        except (OSError, ValueError, RecursionError):
            continue
        if parsed is None:
            continue
        fields, body = parsed
        if (
            fields.get("schema") != "1"
            or fields.get("type") != "skill-proposal" or fields.get("workspace") != workspace
            or fields.get("skill") != skill or fields.get("lifecycle") not in _LEGACY_OPEN
        ):
            continue
        change, origins = _legacy_skill_sections(body)
        proposal_id = hashlib.sha256(f"{workspace}\0{skill}".encode("utf-8")).hexdigest()[:16]
        if not change or _legacy_key(workspace, "skill", proposal_id, change) != key:
            continue
        if not _legacy_skill_is_open(vault_root, workspace, skill, proposal_id, change, origins):
            return None
        if _credential_shaped(text, fields, body):
            return {"withheld": True}
        return {"kind": "skill", "target": skill, "text": change, "withheld": False}
    return None


def read_legacy_review(vault_root: Path, workspace: str, key: str) -> dict[str, Any] | None:
    """Read an exact released 1.10 identity from its original, unsettled record."""
    if not re.fullmatch(r"prv_[0-9a-f]{64}", key):
        return None
    try:
        return _legacy_bullet(vault_root, workspace, key) or _legacy_skill(vault_root, workspace, key)
    except (OSError, ValueError, RecursionError):
        return None


class ProposalConflict(ValueError):
    """The proposal cannot safely be decided from this snapshot."""


def decide_proposal(vault_root: Path, path: str, kind: str, revision: str, op: str, previous_status: str = "", identity_token: str = "", restore_text: str = "") -> dict[str, str]:
    """Conditionally replace a proposal under pinned, no-follow directory descriptors.

    The queue lock serializes cooperating engine writers. Independent editors do
    not take it: a write between the final check and rename can still be lost.
    Platforms without fd-relative operations fail closed.
    """
    parts = path.split("/")
    if (len(parts) != 3 or tuple(parts[:2]) != PROPOSALS_PARTS or not _SLUG.fullmatch(parts[2])
            or kind not in proposal_files.PROPOSAL_TYPES or not re.fullmatch(r"[0-9a-f]{64}", revision)
            or op not in ("reject", "undo") or not re.fullmatch(r"[0-9]+:[0-9]+", identity_token)
            or (op == "undo" and previous_status not in OPEN_STATUSES)):
        raise ProposalConflict("Invalid proposal decision")
    if (not _fd_relative_supported() or not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_DIRECTORY")
            or not all(fn in os.supports_dir_fd for fn in (os.rename, os.unlink, os.stat))):
        raise ProposalConflict("Safe proposal writes are unavailable on this platform")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    name = parts[2]
    with queue_lock(vault_root / path):
        root_fd = os.open(vault_root, flags)
        workspace_fd = proposal_fd = -1
        try:
            workspace_fd = os.open(parts[0], flags, dir_fd=root_fd)
            proposal_fd = os.open(parts[1], flags, dir_fd=workspace_fd)

            def read_current() -> tuple[bytes, os.stat_result]:
                fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0), dir_fd=proposal_fd)
                try:
                    info = os.fstat(fd)
                    if not stat_module.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > proposal_files.MAX_FILE_BYTES:
                        raise ProposalConflict("Proposal is not a plain bounded file")
                    chunks = bytearray()
                    while len(chunks) <= proposal_files.MAX_FILE_BYTES:
                        chunk = os.read(fd, min(8192, proposal_files.MAX_FILE_BYTES + 1 - len(chunks)))
                        if not chunk:
                            break
                        chunks.extend(chunk)
                    if len(chunks) > proposal_files.MAX_FILE_BYTES:
                        raise ProposalConflict("Proposal is too large")
                    after = os.fstat(fd)
                    if (info.st_size, info.st_mtime_ns, info.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
                        raise ProposalConflict("Proposal changed")
                    return bytes(chunks), info
                finally:
                    os.close(fd)

            raw, identity = read_current()
            if identity_token != f"{identity.st_dev}:{identity.st_ino}":
                raise ProposalConflict("Proposal identity changed")
            if hashlib.sha256(raw).hexdigest() != revision:
                raise ProposalConflict("Proposal changed")
            text = raw.decode("utf-8")
            parsed = proposal_files.read_front_matter(text)
            if parsed is None:
                raise ProposalConflict("Proposal is not readable")
            fields, _ = parsed
            if not _bounded_metadata(fields):
                raise ProposalConflict("Proposal metadata cannot be safely read")
            status = fields.get("status")
            if fields.get("type") != kind or (status not in OPEN_STATUSES if op == "reject" else status != "rejected"):
                raise ProposalConflict("Proposal kind or status changed")
            if op == "undo":
                updated = restore_text
            else:
                front_match = proposal_files._FRONT_MATTER.match(text)
                if front_match is None:
                    raise ProposalConflict("Proposal front matter changed")
                document = yaml.compose(front_match.group(1), Loader=yaml.SafeLoader)
                if not isinstance(document, yaml.MappingNode):
                    raise ProposalConflict("Proposal metadata is not a mapping")
                values = [value for key, value in document.value if isinstance(key, yaml.ScalarNode) and key.value == "status"]
                if len(values) != 1 or not isinstance(values[0], yaml.ScalarNode):
                    raise ProposalConflict("Proposal status is ambiguous")
                value = values[0]
                start = front_match.start(1) + value.start_mark.index
                end = front_match.start(1) + value.end_mark.index
                suffix = "\n" if text[start:end].endswith("\n") else ""
                updated = text[:start] + "rejected" + suffix + text[end:]
            checked = proposal_files.read_front_matter(updated)
            wanted_status = "rejected" if op == "reject" else previous_status
            if checked is None or not _bounded_metadata(checked[0]) or checked[0].get("status") != wanted_status:
                raise ProposalConflict("Proposal status rewrite is invalid")
            before_fields = dict(fields)
            after_fields = dict(checked[0])
            before_fields.pop("status", None)
            after_fields.pop("status", None)
            if before_fields != after_fields or parsed[1] != checked[1]:
                raise ProposalConflict("Proposal status rewrite changed other content")
            temp = f".{name}.{secrets.token_hex(12)}.tmp"
            fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=proposal_fd)
            staged = True
            try:
                data = updated.encode("utf-8")
                with os.fdopen(fd, "wb") as stream:
                    stream.write(data)
                    stream.flush()
                    os.fchmod(stream.fileno(), stat_module.S_IMODE(identity.st_mode))
                    os.fsync(stream.fileno())
                    staged_info = os.fstat(stream.fileno())
                # Check the actual target and the complete directory chain again
                # immediately before the fd-relative replacement.
                latest, latest_info = read_current()
                if latest != raw or (latest_info.st_dev, latest_info.st_ino) != (identity.st_dev, identity.st_ino):
                    raise ProposalConflict("Proposal changed")
                root_now = os.stat(vault_root, follow_symlinks=False)
                root_open = os.fstat(root_fd)
                if not stat_module.S_ISDIR(root_now.st_mode) or (root_now.st_dev, root_now.st_ino) != (root_open.st_dev, root_open.st_ino):
                    raise ProposalConflict("Vault changed")
                check_ws = os.open(parts[0], flags, dir_fd=root_fd)
                try:
                    check_dir = os.open(parts[1], flags, dir_fd=check_ws)
                    try:
                        if (os.fstat(check_ws).st_ino, os.fstat(check_ws).st_dev) != (os.fstat(workspace_fd).st_ino, os.fstat(workspace_fd).st_dev) or (os.fstat(check_dir).st_ino, os.fstat(check_dir).st_dev) != (os.fstat(proposal_fd).st_ino, os.fstat(proposal_fd).st_dev):
                            raise ProposalConflict("Proposal folder changed")
                    finally:
                        os.close(check_dir)
                finally:
                    os.close(check_ws)
                os.rename(temp, name, src_dir_fd=proposal_fd, dst_dir_fd=proposal_fd)
                staged = False
                try:
                    os.fsync(proposal_fd)
                except OSError:
                    pass
            finally:
                if staged:
                    os.unlink(temp, dir_fd=proposal_fd)
            return {"previous_status": str(status), "revision": hashlib.sha256(data).hexdigest(),
                    "identity": f"{staged_info.st_dev}:{staged_info.st_ino}", "_original": text}
        finally:
            if proposal_fd >= 0:
                os.close(proposal_fd)
            if workspace_fd >= 0:
                os.close(workspace_fd)
            os.close(root_fd)
