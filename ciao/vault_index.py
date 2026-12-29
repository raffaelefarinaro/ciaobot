"""Index memory-vault markdown files from YAML frontmatter and body links.

Modes:
  - default: print TSV to stdout for agent consumption
  - --write: regenerate memory-vault/INDEX.md

The graph (`related` field, `--related-to`, `--neighbors`) is built from both:
  - frontmatter `related:` / `relatedTo:` entries (bare refs, never links), and
  - relative markdown links in note bodies, e.g. `[Mo](./People/Mo.md)`
    (excluding fenced/inline code).

Markdown links are the vault's only cross-link dialect. A wikilink is opaque
body text to anything that isn't Obsidian, so the edges never travelled with
the notes; a relative markdown link resolves in Obsidian, on GitHub, in a
plain editor, and to any OKF consumer reading the folder as a bundle.

Filters: --workspace, --type, --tag, --name, --related-to, --neighbors
"""

from __future__ import annotations

import argparse
import errno
import json
import os
import posixpath
import re
import sys
import tempfile
from collections import Counter, defaultdict, deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path, PurePath
from typing import Any, Callable, Iterable, Sequence
from urllib.parse import unquote

import yaml
from ciao.os_support.files import write_all

# The one direction the dependency runs: the registry never imports this module
# (it is the module a consumer will import), and the Categories renderer takes
# the registry as an argument rather than loading one, so this import is a type
# and a name — no category is read until a caller asks for it.
from ciao.entity_types import (
    EntityTypeRegistry,
    load_entity_types,
    stock_entity_type_registry,
)
from ciao.vault_links import (
    FENCED_CODE_RE,
    FM_LIST_ITEM_RE,
    FM_RELATED_KEY_RE,
    FRONTMATTER_RE,
    INLINE_CODE_RE,
    MARKDOWN_LINK_RE,
    is_link_start,
)


def _against_workspace(root: Path) -> Path:
    """Resolve a relative root against ``CIAO_WORKSPACE`` rather than the cwd.

    The bundled engine's launcher ``cd``s into the app's ``ciao-runtime`` directory
    before exec'ing Python, so resolving against the cwd sent a relative
    ``CIAO_VAULT_ROOT=memory-vault`` inside the app bundle — which is why
    ``vault-index --write`` failed from a routine while working from a shell.
    """
    if not root.is_absolute():
        workspace = os.environ.get("CIAO_WORKSPACE", "").strip()
        base = Path(workspace).expanduser() if workspace else Path.cwd()
        root = base / root
    return root.resolve()


def _env_vault_root() -> Path | None:
    """``CIAO_VAULT_ROOT`` as a resolved path, or ``None`` when it is unset."""
    env_root = os.environ.get("CIAO_VAULT_ROOT", "").strip()
    if not env_root:
        return None
    return _against_workspace(Path(env_root).expanduser())


def default_vault_root() -> Path:
    """Locate the vault when no root was passed.

    Precedence: ``CIAO_VAULT_ROOT``, then the vault of the workspace named by
    ``CIAO_ACTIVE_WORKSPACE`` (when it resolves through the config), then
    ``memory-vault`` under the workspace.
    """
    env_root = _env_vault_root()
    if env_root is not None:
        return env_root
    from ciao.config import active_workspace_vault_root

    active = active_workspace_vault_root(os.environ)
    if active is not None:
        return active
    return _against_workspace(Path("memory-vault"))


def vault_root_conflict() -> tuple[Path, Path] | None:
    """``(CIAO_VAULT_ROOT, active workspace vault)`` when the two name different vaults.

    ``None`` unless both resolve. A write command refuses on a conflict rather
    than silently picking one of the two.
    """
    env_root = _env_vault_root()
    if env_root is None:
        return None
    from ciao.config import active_workspace_vault_root

    active = active_workspace_vault_root(os.environ)
    if active is None or active == env_root:
        return None
    return env_root, active


def refuse_conflicting_vault_write() -> int | None:
    """Print the refusal and return exit code 2 when the write's vault is ambiguous."""
    conflict = vault_root_conflict()
    if conflict is None:
        return None
    env_root, active = conflict
    print(
        f"CIAO_VAULT_ROOT ({env_root}) and the active workspace's vault ({active}) "
        "name different vaults. Refusing to write to one of them silently: pass "
        "--vault-root to name the vault, or unset CIAO_VAULT_ROOT.",
        file=sys.stderr,
    )
    return 2


VAULT_RENDER_PREFIX = Path("memory-vault")
"""The folder name a note path is *rendered* under, and the default prefix.

An :class:`Entry`'s ``path`` is a rendering: the same note is
``memory-vault/People/Sofia.md`` in the scan, the Memory Map and the audit
report, and ``People/Sofia.md`` everywhere the vault's own state keys on it.
A caller that strips the prefix (to stat a file, to reach the check state) and a
caller that renders one have to agree on this string or every join misses
silently — which reads as "no note is stale" rather than as a bug. So it is
named here, next to the renderer, instead of spelled out at each of them.
"""

EXCLUDED_TOP_DIRS = {"Logs", "Templates", ".obsidian"}

# Generated or curated files that are *about* the vault rather than notes in it.
# Compared casefolded: OKF names `index.md` and `log.md` in lowercase, so an
# agent-written or imported bundle produces exactly those, and a case-sensitive
# check indexed them as ordinary notes — which turns a whole-vault table of
# contents into a god-node in the Memory Map, the failure `_index_link`'s
# exclusion exists to prevent. Shared by `vault_lint` and `fts_search` so the
# three cannot drift.
GENERATED_VAULT_FILES = frozenset({"index.md", "memory.md", "vocabulary.md"})


def is_generated_vault_file(name: str) -> bool:
    return (name or "").casefold() in GENERATED_VAULT_FILES


# `.vault-trash` is the reversible trash older versions of Vault Review moved notes into.
# A trashed note keeps its bytes on disk under an opaque candidate-id filename,
# so leaving it scannable meant "trash" removed a note from the vault the user
# sees while it stayed in the Memory Map, the lint counts, and search — under a
# name nobody could recognise. Matched on any path part, because the trash lives
# at `Workspace/.vault-trash`, not at the vault root.
#
# `.archived-workspaces` holds workspaces archived from Settings (see
# `ciao.workspace_archive`). It sits beside the agent roots, outside every
# registered vault, but the existing-folder setup can make the install root the
# vault itself, and then an archived workspace would re-enter the index it was
# archived out of. Its content is kept for a restore, not handed to the agent.
ARCHIVED_WORKSPACES_DIR = ".archived-workspaces"
EXCLUDED_PATH_PARTS: set[str] = {".vault-trash", ARCHIVED_WORKSPACES_DIR}

# Vault bookkeeping the app itself writes (casefolded names). Mostly the memory
# pipeline's own files; `Update-Tasks.json` is a retired state store.
# Indexing them made the old proposals queue and the curation logs rank above real
# notes for ordinary recall queries — the system's paperwork must never compete
# with the memories it manages. Matched only directly under a
# `Workspace/` directory — where the app writes them — so a user's own
# note that happens to share a name (`projects/team/Weekly-Review-Log.md`)
# stays searchable. Shared with `fts_search` so the two cannot drift.
#
# `note-checks.json` is the per-note verification state older versions kept: a
# verdict with its citations, not a memory, and indexed JSON would put
# "checked on <date>" in the middle of an ordinary recall result.
# Proposal files (``Workspace/Proposals/<slug>.md``, ``ciao/proposal_files.py``) are
# the agent's paperwork for a person, not notes: their front matter has no
# category type, and a proposal quoting a note must not outrank the note.
PROPOSAL_FILES_PARENT_PARTS = ("workspace", "proposals")

RESERVED_UNINDEXED_FILES = frozenset(
    {
        "memory-proposals.md",
        "unsure.md",
        "memory-consolidations.md",
        "memory-receipts.jsonl",
        "curation-log.md",
        "weekly-review-log.md",
        "vault-review.md",
        # The retired update-task state store: a per-workspace record that older
        # versions wrote and that is now ignored. A guard, not a fix for a live leak: every consumer of this
        # set reads markdown only today (`fts_search._index_directory`'s `.md`
        # default, `fts_search.index_file`, `vault_index`'s `rglob("*.md")`,
        # `vault_lint._markdown_source_paths`), so nothing here can reach a
        # `.json` file. It is listed because that is where the vault's own
        # bookkeeping belongs, and because the day a consumer widens to
        # non-markdown files this name has to be in the set already rather than
        # becoming an index row and a recall hit.
        "update-tasks.json",
        "note-checks.json",
        # The Learnings cleanup suppression store older versions wrote: which
        # `(learning_id, entry_revision)` pairs had been retired. A guard with a
        # machine identity in it, and indexed JSON would put a raw uuid in the
        # middle of an ordinary recall result.
        "learnings-cleanup.json",
        # The task board's manual order (`ciao/task_order.py`): one id sequence
        # per status column, shared across devices. Raw task uuids in indexed
        # JSON would surface as recall hits, so the name is reserved up front.
        "task-order.json",
    }
)


# The task board's record directory (`ciao/task_board.py`, #978): one Markdown
# file per task under `<vault>/Workspace/Tasks/`, each named by its 32-hex id.
# The whole directory is bookkeeping rather than notes — #973-B2 requires it to
# be kept out of recall, the Memory Map graph, review and curation before any
# production writer is exposed — so it is reserved by *location*, not by name.
# Deliberately not a member of `EXCLUDED_VAULT_DIRS`/`EXCLUDED_PATH_PARTS`: those
# match a bare directory name at any depth and would prune a user's own folder
# that happens to be called `Tasks` (`Other/Tasks/x.md` is their note).
TASK_RECORDS_PARENT_PARTS: tuple[str, str] = ("workspace", "tasks")


def is_reserved_bookkeeping(rel_to_root: Path) -> bool:
    """True for the app's own vault bookkeeping, exactly where it writes it.

    ``rel_to_root`` is the path relative to the vault root. The reserved files
    are only ever written at ``<vault>/Workspace/<name>``, so that match is
    exact: a user's note under any other directory that happens to be named
    ``workspace`` (``projects/acme/workspace/Curation-Log.md``) stays indexed.

    Task records (#973-B2) are the second branch and a rule about the parent
    rather than the filename, because a task file is named by its id: any file
    directly under a ``Workspace/Tasks`` directory is the board's, and a
    ``Tasks`` directory anywhere else is not.
    """
    parts = rel_to_root.parts
    if len(parts) in {3, 4}:
        parent_pair = tuple(part.casefold() for part in parts[-3:-1])
        if parent_pair in (TASK_RECORDS_PARENT_PARTS, PROPOSAL_FILES_PARENT_PARTS):
            return True
    return (
        len(parts) in {2, 3}
        and parts[-2].casefold() == "workspace"
        and rel_to_root.name.casefold() in RESERVED_UNINDEXED_FILES
    )


# `.ciaoignore` at the vault root lists generated paths (script and schedule
# output) that are not notes. Rules are gitignore-style, stdlib only:
# - one pattern per line; blank lines and lines starting with `#` are ignored;
# - `*` and `?` stay within one path segment; `**` as a whole segment spans
#   directories; every other character is literal (no `!` negation, no classes);
# - a pattern without `/` matches at any depth; one containing `/` is anchored
#   at the vault root (a leading `/` only anchors);
# - a trailing `/` matches directories only;
# - a path is ignored when a rule matches it or one of its parent directories;
# - matching is case-insensitive and uses the path's `as_posix()`.
VAULT_IGNORE_FILE = ".ciaoignore"


@dataclass(frozen=True)
class _IgnoreRule:
    regex: re.Pattern[str]
    directory_only: bool


def _glob_to_regex(pattern: str) -> re.Pattern[str]:
    segments = pattern.split("/")
    pieces: list[str] = []
    for index, segment in enumerate(segments):
        last = index == len(segments) - 1
        if segment == "**":
            pieces.append(".+" if last else "(?:[^/]+/)*")
            continue
        body = "".join(
            "[^/]*" if char == "*" else "[^/]" if char == "?" else re.escape(char)
            for char in segment
        )
        pieces.append(body if last else body + "/")
    return re.compile("".join(pieces), re.IGNORECASE)


def _parse_ignore_line(line: str) -> _IgnoreRule | None:
    pattern = line.strip()
    if not pattern or pattern.startswith("#"):
        return None
    directory_only = pattern.endswith("/")
    pattern = pattern.rstrip("/")
    if not pattern:
        return None
    if pattern.startswith("/"):
        pattern = pattern.lstrip("/")
    elif "/" not in pattern:
        pattern = f"**/{pattern}"
    return _IgnoreRule(_glob_to_regex(pattern), directory_only)


@dataclass(frozen=True)
class VaultIgnore:
    """A vault's `.ciaoignore`: generated paths that are not notes."""

    rules: tuple[_IgnoreRule, ...] = ()

    def matches(self, rel_path: PurePath, *, is_directory: bool = False) -> bool:
        if not self.rules:
            return False
        # The instance's own as_posix(): wrapping it in PurePath() on POSIX would
        # keep a Windows path's backslashes.
        posix = rel_path.as_posix()
        parts = posix.split("/")
        directories = ["/".join(parts[:i]) for i in range(1, len(parts))]
        candidates = [*directories, posix]
        for rule in self.rules:
            paths = directories if rule.directory_only and not is_directory else candidates
            if any(rule.regex.fullmatch(path) for path in paths):
                return True
        return False


def load_vault_ignore(vault_root: Path) -> VaultIgnore:
    """Rules from ``<vault_root>/.ciaoignore``; none when the file is absent.

    Any other read failure propagates: a lint that silently ignored a broken
    ignore file would report a different vault than the one configured.
    """
    try:
        text = (Path(vault_root) / VAULT_IGNORE_FILE).read_text(
            encoding="utf-8-sig", errors="replace"
        )
    except FileNotFoundError:
        return VaultIgnore()
    rules: list[_IgnoreRule] = []
    for line in text.splitlines():
        rule = _parse_ignore_line(line)
        if rule is not None:
            rules.append(rule)
    return VaultIgnore(tuple(rules))


# The stock vocabulary, read off the shipped category list
# (`ciao/stock/entity-types.yaml`) so the file is the one place a category is
# declared. These three are what a caller with no vault registry falls back to;
# a caller that holds one asks it for the same views.
#
# `DIR_TYPE_MAP` is directory-based type inference when frontmatter is missing.
# Its *keys* are directory names and `_workspace_of` tests membership in them to
# tell a folder type from a workspace name, so a category's folder is a key here
# for that reason too. `CANONICAL_TYPES` is the closed vocabulary for
# frontmatter ``type:``. `TYPE_ALIASES` maps near-duplicate values seen in real
# vaults to the type they meant, reported as drift with the target named so the
# fix is a rename with a known destination rather than a judgement call.
_STOCK_REGISTRY = stock_entity_type_registry()
DIR_TYPE_MAP = _STOCK_REGISTRY.dir_type_map()
CANONICAL_TYPES = _STOCK_REGISTRY.canonical_types()
TYPE_ALIASES = _STOCK_REGISTRY.aliases()


# How much of a note's filename a sibling temp file may carry. The prefix is
# for debuggability, but the full name plus ".", 8 random chars and ".tmp" can
# exceed NAME_MAX (255) on a long note name and raise ENAMETOOLONG, which none
# of the three note writers that use it catch.
#
# The budget is in *bytes*, because NAME_MAX is: a character count does not
# bound it. A mostly non-ASCII name is legal on disk up to 255 bytes — 60 emoji
# plus ".md" is 243 bytes but only 63 characters — so a 64-character cut passes
# it through whole and the decorated temp name still comes to 257 bytes.
# 200 + 1 + 1 + 8 + 4 = 214 stays clear of every NAME_MAX.
TEMP_PREFIX_NAME_BYTES = 200


def temp_prefix(name: str) -> str:
    """Return the ``.<name>.`` prefix for a temp file written beside *name*.

    Truncated to `TEMP_PREFIX_NAME_BYTES` of UTF-8, never mid-character: the
    prefix is only there so a leftover temp file can be traced back to the note
    it was staging, and a partial name serves that as well as a whole one.
    """
    raw = name.encode("utf-8")
    if len(raw) > TEMP_PREFIX_NAME_BYTES:
        # A hard byte cut can land inside a multi-byte character; decoding with
        # errors="ignore" drops that partial tail rather than writing U+FFFD
        # into a filename.
        name = raw[:TEMP_PREFIX_NAME_BYTES].decode("utf-8", errors="ignore")
    return f".{name}."


def canonical_type(raw: str, *, registry: EntityTypeRegistry | None = None) -> str:
    """Return the canonical form of a frontmatter ``type``.

    A canonical value maps to itself, a known alias to its target, and anything
    else to ``""`` — which is what ``vault_lint`` reports as ``unknown_type``.

    The comparison is case-insensitive: a case variant of a canonical or alias
    value (``Note`` beside ``note``, ``Doc`` beside ``doc``) still maps to the
    canonical/alias target, so the lint treats it as a safe rename rather than
    a brand-new type that needs promotion.

    *registry* is the vault's own category list, and it is keyword-only and
    optional on purpose: a caller that already loaded one passes it and the
    user's categories join the closed set, and a caller that cannot reach a
    vault (a pure unit seam, a module imported before any vault existed) keeps
    the shipped tables below, which the stock registry reproduces exactly. The
    two views are the same algorithm over different tables, so precedence is
    the same too: canonical, then alias, then the case-insensitive pass over
    each. There is deliberately no module-level "current registry" — a
    long-lived server reads several vaults, and one workspace's categories must
    never answer for another's notes.
    """
    value = (raw or "").strip()
    if registry is not None:
        canonical_types = registry.canonical_types()
        aliases = registry.aliases()
    else:
        canonical_types = CANONICAL_TYPES
        aliases = TYPE_ALIASES
    if value in canonical_types:
        return value
    if value in aliases:
        return aliases[value]
    lowered = value.lower()
    for canonical in canonical_types:
        if canonical.lower() == lowered:
            return canonical
    for alias, target in aliases.items():
        if alias.lower() == lowered:
            return target
    return ""


# Promotion threshold: a non-canonical type or an emerging tag that reaches
# this many uses becomes a candidate for the canonical/established set. Shared
# by the vocabulary audit and the
# established-tag tier in VOCABULARY.md, so one value classifies both.
DEFAULT_PROMOTION_THRESHOLD = 5


H1_RE = re.compile(r"^#\s+(.+)$", re.MULTILINE)
# Duplicated from `vault_lint` rather than imported: `vault_lint` imports this
# module, so the dependency only runs one way.
_URI_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
_MD_SUFFIXES = (".md", ".markdown")


@dataclass
class Entry:
    path: Path  # repo-relative
    title: str
    type: str
    tags: list[str] = field(default_factory=list)
    aliases: list[str] = field(default_factory=list)
    related: list[str] = field(default_factory=list)  # normalized repo-relative paths
    # Refs that resolved in ANOTHER root, and refs that resolved nowhere. Both
    # used to be discarded by the resolution loop without a trace, which made a
    # dangling link and a deliberate cross-workspace link indistinguishable —
    # from each other and from a note with no links at all. Measured on a real
    # two-root vault: 14 of 293 `related` refs named another workspace and
    # vanished, including a person's own other half.
    #
    # `related` itself stays scoped to one root on purpose: the graph is rendered
    # per workspace, so an edge to a node that is not in the graph draws nothing.
    # Keeping these separate preserves that while making the loss inspectable.
    related_external: list[str] = field(default_factory=list)
    related_unresolved: list[str] = field(default_factory=list)
    workspace: str = "personal"
    description: str = ""
    # Frontmatter ``updated:`` (YYYY-MM-DD): when the note's facts were last
    # verified, as opposed to when the file was last written. Empty when the
    # note carries no such key — consumers then fall back to mtime, which
    # says "touched", not "checked". See ciao.memory_audit for the consumer.
    updated: str = ""

    @property
    def path_key(self) -> str:
        """``path`` as the note's id: spelled with ``/`` on every OS.

        Every map, set, comparison and output that names a note uses this, never
        ``str(path)``, which spells the separators with backslashes on Windows
        and then matches no ``/``-spelled ref, link or client id.
        """
        return self.path.as_posix()


def is_excluded(rel_path: Path) -> bool:
    parts = rel_path.parts
    if not parts:
        return True
    if parts[0] in EXCLUDED_TOP_DIRS:
        return True
    if any(p in EXCLUDED_PATH_PARTS for p in parts):
        return True
    # memory-vault/work/Logs (if any), etc.
    if any(p in EXCLUDED_TOP_DIRS for p in parts[1:]):
        return True
    # The app's own bookkeeping files are not notes. Left scannable they became
    # permanent orphan nodes in the Memory Map and were counted by the lint.
    if is_reserved_bookkeeping(rel_path):
        return True
    return False


def _infer_type(rel_path: Path, dir_type_map: dict[str, str]) -> str:
    """The ``type:`` a frontmatter-less note infers from where it sits.

    *dir_type_map* is the folder -> type view of the caller's registry, passed in
    rather than read from the module constant so a vault category's own folder
    types its notes. A caller with no registry passes ``DIR_TYPE_MAP``, which
    the stock registry reproduces exactly.
    """
    for part in rel_path.parts:
        if part in dir_type_map:
            return dir_type_map[part]
    return ""


def _workspace_of(rel_from_vault: Path, dir_type_map: dict[str, str]) -> str:
    # Each workspace lives under memory-vault/<workspace>/. Legacy single-root
    # vaults without a workspace segment keep reporting "personal".
    #
    # The same map as `_infer_type`, and for the same reason it arrives as an
    # argument: membership in its *keys* is what tells a folder name from a
    # workspace name. A registry's map carries the same legacy `active` /
    # `completed` keys, so a vault category adding a folder cannot silently
    # turn that folder into a workspace.
    if not rel_from_vault.parts:
        return "personal"
    first = rel_from_vault.parts[0]
    if first in dir_type_map:
        return "personal"
    return first


def _coerce_list(value) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        return [value] if value.strip() else []
    if isinstance(value, list):
        out: list[str] = []
        for item in value:
            if item is None:
                continue
            if isinstance(item, str):
                s = item.strip()
                if s:
                    out.append(s)
            else:
                out.append(str(item))
        return out
    return [str(value)]


# libyaml's parser with the safe constructor: what yaml.safe_load builds, about
# 2x faster over a whole-vault scan. Pure Python only where PyYAML lacks libyaml.
SAFE_YAML_LOADER = getattr(yaml, "CSafeLoader", yaml.SafeLoader)


def _parse_frontmatter(text: str) -> dict:
    m = FRONTMATTER_RE.match(text)
    if not m:
        return {}
    try:
        data = yaml.load(m.group(1), Loader=SAFE_YAML_LOADER)  # noqa: S506 - a safe loader
    except yaml.YAMLError:
        return {}
    return data if isinstance(data, dict) else {}


def _first_h1(text: str) -> str:
    # Skip past frontmatter if present.
    m = FRONTMATTER_RE.match(text)
    body = text[m.end():] if m else text
    h = H1_RE.search(body)
    return h.group(1).strip() if h else ""


def markdown_destination(path: str) -> str:
    """Spell ``path`` so it survives as a markdown link destination.

    CommonMark ends a bare destination at the first whitespace, so
    `(./My Note.md)` would resolve to `./My`. Angle brackets keep the whole
    path and stay readable (unlike percent-encoding a unicode filename); `<`
    and `>` inside a filename are escaped so they cannot close the bracket
    early. Shared by every emitter so the dialect is spelled in one place.
    """
    escaped = path.replace("<", "%3C").replace(">", "%3E")
    if any(ch.isspace() for ch in escaped) or "(" in escaped or ")" in escaped:
        return f"<{escaped}>"
    return escaped


def vault_link_ref(destination: str) -> str:
    """Return the note-relative ref a markdown link destination points at.

    Empty for anything that is not an in-vault markdown link: a URI, an
    absolute or protocol-relative path, a Windows drive path, a pure `#anchor`,
    a `<placeholder>` left in a template, or a non-markdown target such as an
    image. Fragments and queries are dropped — nothing in Ciaobot scrolls to a
    heading (the wikilink parser this replaces also parsed anchors and threw
    them away), so `./Mo.md#History` is an edge to `Mo` and nothing more.

    The `.md`/`.markdown` suffix is stripped because every consumer keys its
    lookups on extension-less refs, exactly as it did for `[[People/Mo]]`.
    """
    target = (destination or "").strip()
    if not target or "<" in target or ">" in target:
        return ""
    if target.startswith(("#", "/")) or _URI_SCHEME_RE.match(target):
        return ""
    target = unquote(target.split("#", 1)[0].split("?", 1)[0]).replace("\\", "/")
    if not target or target.startswith("/"):
        return ""
    lowered = target.lower()
    for suffix in _MD_SUFFIXES:
        if lowered.endswith(suffix):
            return target[: -len(suffix)]
    return ""


def resolve_vault_link(source_rel: str | Path, ref: str) -> str:
    """Resolve a link ``ref`` found in ``source_rel`` to a vault-relative ref.

    ``source_rel`` is the containing *note's* vault-relative path (not its
    directory) — a markdown link is relative to the note that holds it, which
    is the one thing a wikilink never had to care about and therefore the one
    thing every caller has to start passing.

    Returns "" when the link leaves the vault root: an edge out of the bundle
    is not a vault edge.
    """
    if not ref:
        return ""
    source = Path(source_rel).as_posix() if source_rel else ""
    joined = posixpath.normpath(posixpath.join(posixpath.dirname(source), ref))
    if joined in {".", ".."} or joined.startswith("../"):
        return ""
    return joined


def _body_after_frontmatter(text: str) -> str:
    """Body with frontmatter, fenced blocks, and inline code spans removed."""
    m = FRONTMATTER_RE.match(text)
    body = text[m.end():] if m else text
    return INLINE_CODE_RE.sub("", FENCED_CODE_RE.sub("", body))


def _extract_body_links(text: str, source_rel: str | Path = "") -> list[str]:
    """Return vault-relative refs of the body's markdown links, in doc order.

    Skips frontmatter, fenced code blocks (```...```), and inline code spans.
    Destinations that are not in-vault markdown links (URLs, images, pure
    anchors) and links escaping the vault root are dropped, as is a leftover
    `[[wikilink]]` — after the swap it is simply body text, not an edge.
    Duplicates are preserved here; deduplication happens downstream.
    """
    body = _body_after_frontmatter(text)
    out: list[str] = []
    for match in MARKDOWN_LINK_RE.finditer(body):
        if not is_link_start(body, match.start()):
            continue
        raw = match.group("angle")
        if raw is None:
            raw = match.group("bare") or ""
        resolved = resolve_vault_link(source_rel, vault_link_ref(raw))
        if resolved:
            out.append(resolved)
    return out


def _normalize_related_value(value: str) -> str:
    """Extract a vault-relative-ish reference from a related/relatedTo entry.

    Handles: "People/Mo", "Projects/Foo.md", and the same quoted or backticked.

    Frontmatter refs stay *bare* — deliberately not markdown links. YAML sees
    `related: [Mo](./People/Mo.md)` as one opaque string, which `resolve_related`
    cannot resolve, and OKF has no opinion on frontmatter link syntax. A leftover
    `[[People/Mo]]` from before the swap no longer resolves; the link migration
    normalizes those to bare refs.
    """
    return value.strip().strip("\"'`")


def build_filename_index(
    entries: list[Entry], path_prefix: Path | None = None
) -> dict[str, list[Path]]:
    """Index entries by vault-relative path and by bare stem.

    ``path_prefix`` is what ``Entry.path`` is rendered under. It was hardcoded to
    ``memory-vault``, which raises the moment a scan renders paths under a
    per-root prefix, so a caller that knows the prefix has to say so.
    """
    prefix = VAULT_RENDER_PREFIX if path_prefix is None else Path(path_prefix)
    idx: dict[str, list[Path]] = defaultdict(list)
    for e in entries:
        # key by vault-relative path without extension
        rel_from_vault = _strip_prefix(e.path, prefix)
        stem_key = rel_from_vault.with_suffix("").as_posix()
        idx[stem_key].append(e.path)
        # also key by filename stem alone for bare references like "Mo"
        idx[e.path.stem].append(e.path)
    return idx


def vault_relative(rendered: str, prefix: Path) -> str:
    """One rendered entry path as the vault-relative spelling everything keys on.

    :func:`ciao.memory_audit.find_stale_notes` reports the path
    :func:`scan_vault` rendered, which carries the render
    prefix; the worklist key uses the vault-relative POSIX path instead. A
    rendered path that is not under the prefix (a hand-built entry in a test) is
    taken as already relative — the same total answer
    :func:`ciao.vault_index._strip_prefix` gives, rather than refusing a
    selection because a path was spelled unusually.
    """
    return _strip_prefix(Path(rendered), prefix).as_posix()


def _strip_prefix(path: Path, prefix: Path) -> Path:
    """``path`` relative to ``prefix``, or unchanged when it is not under it.

    Total rather than raising: a rendered path and a prefix can legitimately
    disagree (a caller merging roots, an entry built by hand in a test), and the
    useful answer there is "leave it alone", not an exception halfway through a
    vault scan.

    A matching leading run of parts is cut directly: ``Path.relative_to`` costs
    about 10 us a call, and a scan makes one per note. Anything else (such as
    a Windows case difference) takes the ``relative_to`` route.
    """
    head = prefix.parts
    parts = path.parts
    if parts[: len(head)] == head:
        return path.with_segments(*parts[len(head):])
    try:
        return path.relative_to(prefix)
    except ValueError:
        return path


def resolve_related(ref: str, filename_idx: dict[str, list[Path]]) -> Path | None:
    """Map a related ref (e.g. 'People/Mo', 'Mo', 'Work/People/X') to a repo-relative Path."""
    if not ref:
        return None
    # Strip leading 'memory-vault/' if present.
    if ref.startswith("memory-vault/"):
        ref = ref[len("memory-vault/"):]
    # Strip trailing .md
    if ref.endswith(".md"):
        ref = ref[:-3]
    hits = filename_idx.get(ref)
    if hits:
        return hits[0]
    # Try last segment (bare name)
    tail = ref.rsplit("/", 1)[-1]
    hits = filename_idx.get(tail)
    if hits and len(hits) == 1:
        return hits[0]
    return None


def scan_vault(
    vault_root: Path | None = None,
    *,
    workspace: str = "",
    path_prefix: Path | None = None,
    registry: EntityTypeRegistry | None = None,
    include_unheaded: bool = False,
    strict: bool = False,
    captured: dict[Path, str] | None = None,
) -> list[Entry]:
    """Scan one vault into entries.

    ``workspace`` stamps every entry instead of inferring the workspace from the
    first path segment. After the re-rooting a vault belongs to exactly one
    workspace and its first segment is a FOLDER name, so inference returns
    things like ``projects`` and any ``?workspace=`` filter drops nearly
    everything. Pass it whenever the caller knows which root it is reading.

    ``path_prefix`` is what rendered paths are relative to, defaulting to
    ``memory-vault`` so a single-vault scan is byte-identical to before. A
    caller merging several roots into one graph must pass a per-root prefix,
    or two roots holding a note of the same name render the same path and
    collide — the same defect the search index had.

    ``registry`` is the vault's category list, and it is optional: omitted, it
    is loaded from the very root this scan resolved, so path -> type inference
    follows a category the owner added. Loaded from *this* root rather than
    ``default_vault_root()`` because a caller's scan and its registry must not
    disagree about which vault is being read. The load is cached against the
    file's mtime, so a hot path pays it once.

    ``include_unheaded`` keeps Markdown files with neither frontmatter nor an H1, which the index skips as placeholders. A caller that must see every note — moving a folder and repointing the links into and out of it — passes it; the index, graph and search do not.

    ``strict`` is for snapshot writers: filesystem traversal and note-read
    errors raise instead of yielding a partial list that could replace a good
    generated index.
    """
    vault_root = (vault_root or default_vault_root()).resolve()
    if registry is None:
        registry = load_entity_types(vault_root)
    dir_type_map = registry.dir_type_map()
    prefix = VAULT_RENDER_PREFIX if path_prefix is None else Path(path_prefix)
    ignore = load_vault_ignore(vault_root)
    entries: list[Entry] = []
    if captured is not None:
        md_paths = [vault_root / relative for relative in sorted(captured)]
    elif strict:
        def traversal_error(exc: OSError) -> None:
            raise exc

        md_paths = sorted(
            Path(directory) / name
            for directory, _dirs, files in os.walk(vault_root, onerror=traversal_error)
            for name in files
            if name.endswith(".md")
        )
    else:
        md_paths = sorted(vault_root.rglob("*.md"))
    for md_path in md_paths:
        rel_from_vault = md_path.relative_to(vault_root)
        if is_excluded(rel_from_vault):
            continue
        # `.ciaoignore`: script and schedule output, not notes (#2249).
        if ignore.matches(rel_from_vault):
            continue
        # MEMORY.md stays curated; INDEX.md and VOCABULARY.md are this
        # script's own output. None of them are notes.
        if is_generated_vault_file(rel_from_vault.name):
            continue
        try:
            if captured is not None:
                text = captured[rel_from_vault]
            else:
                text = md_path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            if strict:
                raise
            continue
        fm = _parse_frontmatter(text)
        h1 = _first_h1(text)
        if not fm and not h1 and not include_unheaded:
            continue  # placeholder / .gitkeep-adjacent

        title = (
            (fm.get("title") or fm.get("name") or "").strip()
            or h1
            or md_path.stem
        )
        entry_type = (fm.get("type") or "").strip() or _infer_type(rel_from_vault, dir_type_map)
        tags = _coerce_list(fm.get("tags"))
        aliases = _coerce_list(fm.get("aliases"))
        description = (fm.get("description") or "").strip()
        updated = str(fm.get("updated") or "").strip()
        related_raw = _coerce_list(fm.get("related")) + _coerce_list(fm.get("relatedTo"))
        related_refs = [_normalize_related_value(r) for r in related_raw]
        related_refs = [r for r in related_refs if r]
        # Body links contribute to the same graph; resolution + dedup happen
        # below alongside frontmatter `related:` entries. The note's own
        # vault-relative path is what makes its relative destinations resolvable.
        related_refs.extend(_extract_body_links(text, rel_from_vault))

        # Render as a vault-relative path with a "memory-vault/" prefix so
        # output is identical regardless of the absolute location of vault_root
        # (this also lets tests run against a synthetic vault under tmp_path).
        repo_rel = prefix / rel_from_vault
        entries.append(
            Entry(
                path=repo_rel,
                title=title,
                type=entry_type,
                tags=tags,
                aliases=aliases,
                related=related_refs,  # resolved below
                workspace=workspace or _workspace_of(rel_from_vault, dir_type_map),
                description=description,
                updated=updated,
            )
        )

    # Resolve related refs to actual repo-relative paths.
    filename_idx = build_filename_index(entries, prefix)
    for e in entries:
        resolved: list[str] = []
        unresolved: list[str] = []
        seen: set[str] = set()
        for ref in e.related:
            target = resolve_related(ref, filename_idx)
            if target is None:
                # Not necessarily broken: in a per-root scan this is every ref
                # naming another workspace. `scan_targets` sorts the two apart
                # once it has seen all the roots; a single-vault scan cannot
                # tell, and says so by leaving it here.
                if ref not in unresolved:
                    unresolved.append(ref)
                continue
            key = target.as_posix()
            if key in seen or target == e.path:
                continue
            seen.add(key)
            resolved.append(key)
        e.related = resolved
        e.related_unresolved = unresolved

    return entries


def _build_graph(entries: list[Entry]) -> dict[str, set[str]]:
    """Undirected graph keyed by repo-relative path string."""
    graph: dict[str, set[str]] = defaultdict(set)
    for e in entries:
        src = e.path_key
        for tgt in e.related:
            graph[src].add(tgt)
            graph[tgt].add(src)
    return graph


def _ref_matches(raw: str, filename_idx: dict[str, list[Path]], deleted_path: str) -> bool:
    """True if a raw related/link reference string resolves to deleted_path."""
    target = resolve_related(_normalize_related_value(raw), filename_idx)
    return target is not None and target.as_posix() == deleted_path


def _strip_frontmatter_related(
    fm_text: str, filename_idx: dict[str, list[Path]], deleted_path: str, *, eol: str = "\n"
) -> tuple[str, bool]:
    """Remove `related:`/`relatedTo:` entries pointing at deleted_path.

    Edits surgically line-by-line instead of round-tripping through
    yaml.safe_dump, so untouched keys keep their original formatting,
    quoting, and order. ``eol`` is the note's own line ending: the lines are
    read without their ``\r`` and joined back with it, so a CRLF note stays
    CRLF instead of coming back with its rewritten lines LF.
    """
    lines = [line.removesuffix("\r") for line in fm_text.split("\n")]
    out: list[str] = []
    changed = False
    i, n = 0, len(lines)
    while i < n:
        line = lines[i]
        m = FM_RELATED_KEY_RE.match(line)
        if not m:
            out.append(line)
            i += 1
            continue
        key, inline_value = m.group(1), m.group(2).strip()
        if inline_value.startswith("[") and inline_value.endswith("]"):
            items = [it.strip().strip("\"'") for it in inline_value[1:-1].split(",") if it.strip()]
            kept = [it for it in items if not _ref_matches(it, filename_idx, deleted_path)]
            if len(kept) != len(items):
                changed = True
            if kept:
                out.append(f"{key}: [{', '.join(kept)}]")
            i += 1
            continue
        if inline_value:
            if _ref_matches(inline_value, filename_idx, deleted_path):
                changed = True
            else:
                out.append(line)
            i += 1
            continue
        # Block list style: gather the indented "- item" lines that follow.
        j = i + 1
        kept_item_lines: list[str] = []
        block_changed = False
        while j < n:
            item_m = FM_LIST_ITEM_RE.match(lines[j])
            if not item_m:
                break
            item_value = item_m.group(2).strip().strip("\"'")
            if _ref_matches(item_value, filename_idx, deleted_path):
                block_changed = True
            else:
                kept_item_lines.append(lines[j])
            j += 1
        if block_changed:
            changed = True
        if kept_item_lines:
            out.append(line)
            out.extend(kept_item_lines)
        # else: every item under this key was stripped, so drop the key too.
        i = j
    return eol.join(out), changed


def _strip_body_links(
    body: str,
    filename_idx: dict[str, list[Path]],
    deleted_path: str,
    source_rel: str | Path = "",
) -> tuple[str, bool]:
    """Replace body markdown links resolving to deleted_path with plain text.

    A link becomes its label (`[Mo Salah](./People/Mo.md)` -> `Mo Salah`), or
    the ref's last path segment when the label is empty, so the sentence still
    reads naturally instead of pointing at a file that no longer exists.
    Matches inside fenced code blocks or inline code spans are left untouched,
    mirroring `_extract_body_links`.

    ``source_rel`` is the containing note's vault-relative path: the same
    destination means different targets from different directories, so
    stripping without it would erase the wrong link (or none at all).
    """
    excluded: list[tuple[int, int]] = []
    for m in FENCED_CODE_RE.finditer(body):
        excluded.append((m.start(), m.end()))
    for m in INLINE_CODE_RE.finditer(body):
        excluded.append((m.start(), m.end()))

    def _is_excluded_pos(pos: int) -> bool:
        return any(start <= pos < end for start, end in excluded)

    changed = False
    out: list[str] = []
    last = 0
    for m in MARKDOWN_LINK_RE.finditer(body):
        if _is_excluded_pos(m.start()) or not is_link_start(body, m.start()):
            continue
        raw = m.group("angle")
        if raw is None:
            raw = m.group("bare") or ""
        ref = resolve_vault_link(source_rel, vault_link_ref(raw))
        if not ref or not _ref_matches(ref, filename_idx, deleted_path):
            continue
        replacement = m.group("label").strip() or ref.rsplit("/", 1)[-1]
        out.append(body[last:m.start()])
        out.append(replacement)
        last = m.end()
        changed = True
    out.append(body[last:])
    return ("".join(out), changed)


def _strip_all_references(
    text: str,
    filename_idx: dict[str, list[Path]],
    deleted_path: str,
    source_rel: str | Path = "",
) -> tuple[str, bool]:
    m = FRONTMATTER_RE.match(text)
    changed = False
    if m:
        eol = "\r\n" if "\r\n" in m.group(0) else "\n"
        new_fm_text, fm_changed = _strip_frontmatter_related(
            m.group(1), filename_idx, deleted_path, eol=eol
        )
        if fm_changed:
            changed = True
            text = text[:m.start()] + f"---{eol}{new_fm_text}{eol}---{eol}" + text[m.end():]
    m2 = FRONTMATTER_RE.match(text)
    body_start = m2.end() if m2 else 0
    new_body, body_changed = _strip_body_links(
        text[body_start:], filename_idx, deleted_path, source_rel
    )
    if body_changed:
        changed = True
        text = text[:body_start] + new_body
    return text, changed


def _commit_staged_edits(edits: list[tuple[Path, str, str]]) -> list[str]:
    """Swap staged note rewrites in as one operation, rolling back on failure.

    Phase 2 of `strip_references`. Every new text first lands in a temp file
    next to its target (same directory, so `os.replace` stays atomic and on
    the same filesystem), and only then are the targets swapped in. If any
    stage or swap fails, every already-swapped file is restored from its
    recorded original in reverse order, leftover temps are removed, and the
    original error propagates: a raised error means the vault is unchanged.
    """
    staged: list[tuple[Path, Path]] = []  # (target, temp) in stage order
    replaced: list[tuple[Path, str]] = []  # (target, original) already swapped in
    try:
        for abs_path, _original, new_text in edits:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                delete=False,
                dir=abs_path.parent,
                # Truncated so a note
                # name near NAME_MAX plus ".", 8 random chars and ".tmp"
                # raises ENAMETOOLONG, which no caller here catches.
                prefix=temp_prefix(abs_path.name),
                suffix=".tmp", newline="",
            ) as handle:
                handle.write(new_text)
                temp = Path(handle.name)
            # A fresh temp file lands at 0600 and os.replace would silently
            # tighten the rewritten note's permissions; carry the old mode over.
            try:
                os.chmod(temp, abs_path.stat().st_mode & 0o7777)
            except OSError:
                pass
            staged.append((abs_path, temp))
        for (target, temp), (_, original, _new_text) in zip(staged, edits):
            os.replace(temp, target)
            replaced.append((target, original))
    except OSError:
        for target, original in reversed(replaced):
            target.write_text(original, encoding="utf-8", newline="")
        for _, temp in staged:
            try:
                temp.unlink(missing_ok=True)
            except OSError:
                pass
        raise
    return [str(abs_path) for abs_path, _, _ in edits]


def strip_references(
    vault_root: Path,
    deleted_path: str,
    *,
    path_prefix: Path | None = None,
    undo: dict[str, str] | None = None,
) -> list[str]:
    """Remove literal references to `deleted_path` from every note linking to it.

    Thin wrapper over :func:`strip_references_many` with a single target; the
    prose lives there.
    """
    return strip_references_many(
        vault_root, [deleted_path], path_prefix=path_prefix, undo=undo
    )


def strip_references_many(
    vault_root: Path,
    deleted_paths: Sequence[str],
    *,
    path_prefix: Path | None = None,
    undo: dict[str, str] | None = None,
) -> list[str]:
    """Remove literal references to every path in `deleted_paths` from the notes linking to them.

    Must run BEFORE the target files are deleted from disk: resolution depends
    on the targets still existing in the filename index built here, or refs to
    them would already come back unresolved (and thus invisible to this
    function) exactly as `scan_vault` treats any other broken link.

    Each entry of `deleted_paths` is the `Entry.path` string form (e.g.
    "memory-vault/work/People/Mo.md"). Returns the repo-relative paths of the
    files actually edited on disk; a note naming several targets is edited
    once and listed once.

    Several targets are stripped in ONE pass, so the vault is scanned once and
    the whole cleanup is staged and committed as a unit. Deleting a folder
    names every note in it, and a link that named two of them survived a
    one-target-at-a-time cleanup.

    The cleanup is all-or-nothing: rewrites are computed without touching any
    file, staged to temp files, then swapped in; a failure at any point rolls
    every already-swapped file back, so on success the caller may safely
    delete the targets, and on failure the vault is exactly as before.

    ``path_prefix`` must be the prefix the CALLER's ids were rendered with.
    After the re-rooting an id reads `<root>/memory-vault/...`, while a bare
    scan of one vault renders `memory-vault/...`: the two never compared equal,
    so every reference was left untouched and the note was deleted anyway -
    dangling `related:` entries and markdown links on every migrated install,
    reported as `edited_backlinks: []`.

    When ``undo`` is provided, it receives the original text for each rewritten
    path so a caller can roll the successful cleanup back if a later delete step
    fails.
    """
    targets = set(deleted_paths)
    if not targets:
        return []
    vault_root = vault_root.resolve()
    prefix = path_prefix or VAULT_RENDER_PREFIX
    entries = scan_vault(vault_root, path_prefix=path_prefix)
    filename_idx = build_filename_index(entries)
    # Phase 1 (pure): compute every rewrite up front, so a bad or unreadable
    # note aborts the whole cleanup before any other note has been touched.
    edits: list[tuple[Path, str, str]] = []
    edited: list[str] = []
    for e in entries:
        if e.path_key in targets:
            continue
        matches = [p for p in deleted_paths if p in e.related]
        if not matches:
            continue
        rel_from_vault = _strip_prefix(e.path, prefix)
        abs_path = vault_root / rel_from_vault
        try:
            # Exact text: a text-mode read turns CRLF into LF, and the write
            # below is exact, so the whole note came back converted.
            with open(abs_path, encoding="utf-8", newline="") as handle:
                text = handle.read()
        except OSError:
            continue
        new_text = text
        file_changed = False
        for deleted_path in matches:
            new_text, changed = _strip_all_references(
                new_text, filename_idx, deleted_path, rel_from_vault
            )
            file_changed = file_changed or changed
        if file_changed:
            edits.append((abs_path, text, new_text))
            edited.append(e.path_key)
    # Phase 2: stage + swap everything in, or roll back to the original bytes.
    _commit_staged_edits(edits)
    if undo is not None:
        undo.update({str(path): original for path, original, _new_text in edits})
    return edited


def _normalize_path_arg(value: str) -> str:
    """Normalize a user-supplied path to match ``Entry.path_key``."""
    p = Path(value)
    try:
        p = p.resolve().relative_to(Path.cwd().resolve())
    except (ValueError, OSError):
        p = Path(value)
    return p.as_posix()


def filter_entries(
    entries: list[Entry],
    *,
    workspace: str = "all",
    types: Iterable[str] = (),
    tags: Iterable[str] = (),
    name: str | None = None,
) -> list[Entry]:
    types = list(types)
    tags = list(tags)
    name_lower = name.lower() if name else None

    def ok(e: Entry) -> bool:
        if workspace != "all" and e.workspace != workspace:
            return False
        if types and e.type not in types:
            return False
        if tags and not all(t in e.tags for t in tags):
            return False
        if name_lower:
            hay = [e.title.lower(), *[a.lower() for a in e.aliases]]
            if not any(name_lower in h for h in hay):
                return False
        return True

    return [e for e in entries if ok(e)]


def neighbors(
    entries: list[Entry],
    start_path: str,
    depth: int = 1,
) -> list[tuple[int, Entry]]:
    """BFS neighbors of start_path up to `depth` hops (excludes start)."""
    by_path = {e.path_key: e for e in entries}
    graph = _build_graph(entries)
    if start_path not in by_path:
        return []
    visited: dict[str, int] = {start_path: 0}
    queue: deque[str] = deque([start_path])
    while queue:
        node = queue.popleft()
        d = visited[node]
        if d >= depth:
            continue
        for nb in graph.get(node, ()):
            if nb in visited:
                continue
            visited[nb] = d + 1
            queue.append(nb)
    out: list[tuple[int, Entry]] = []
    for p, d in visited.items():
        if d == 0 or p not in by_path:
            continue
        out.append((d, by_path[p]))
    out.sort(key=lambda x: (x[0], x[1].path_key))
    return out


# ---- Output formatters -----------------------------------------------------

TSV_HEADERS = ["path", "workspace", "type", "title", "tags", "aliases", "related"]


_TSV_BREAKS = re.compile(r"[\t\r\n]+")


def _tsv_row(fields: list[str]) -> str:
    """One TSV line: a tab or line break inside a field would shift the columns."""
    return "\t".join(_TSV_BREAKS.sub(" ", field) for field in fields)


def format_tsv(entries: list[Entry], include_hops: list[int] | None = None) -> str:
    def fields(e: Entry) -> list[str]:
        return [
            e.path_key,
            e.workspace,
            e.type,
            e.title,
            ",".join(e.tags),
            ",".join(e.aliases),
            ",".join(e.related),
        ]

    if include_hops is None:
        lines = [_tsv_row(TSV_HEADERS), *(_tsv_row(fields(e)) for e in entries)]
    else:
        lines = [
            _tsv_row(["hop", *TSV_HEADERS]),
            *(_tsv_row([str(hop), *fields(e)]) for hop, e in zip(include_hops, entries)),
        ]
    return "\n".join(lines) + "\n"


_REVIEW_MIN_NOTES = 5
_REVIEW_LIMIT = 12
_REVIEW_BROAD_TYPES = {"note", "journal", "reference", "document", "resource"}
_REVIEW_SKIP = {"the", "and", "for", "with", "from", "daily-log", "daily", "log", "readme"}


def category_review(entries: Iterable[Entry]) -> list[dict[str, Any]]:
    """Rank recurring filing patterns for human judgement, never infer a new type."""
    groups: dict[tuple[str, str], dict[str, str]] = defaultdict(dict)
    for entry in entries:
        path = _strip_prefix(entry.path, VAULT_RENDER_PREFIX)
        if (
            not path.parts or path.is_absolute() or any(p.startswith(".") for p in path.parts)
            or any(p.casefold() in {"workspace", "automations"} for p in path.parts[:-1])
            or entry.type in {"workspace", "skill-proposal"}
            or path.stem.casefold() in {"readme", "index", "log"}
        ):
            continue
        if not entry.type.isprintable() or len(entry.type) > 64:
            continue
        words = set(re.findall(r"[^\W\d_]{3,}", path.stem.casefold()))
        if not words and path.parent.name:
            words.add(path.parent.name.casefold())
        words.update(tag.casefold() for tag in entry.tags if tag and tag.isprintable())
        for word in words - _REVIEW_SKIP:
            if len(word) <= 48 and word.isprintable():
                groups[entry.workspace, word][path.as_posix()] = entry.type or "note"

    ranked: list[tuple[bool, int, int, tuple[str, str]]] = []
    for key, notes in groups.items():
        if len(notes) < _REVIEW_MIN_NOTES:
            continue
        counts = Counter(notes.values())
        if len(counts) == 1 and (key[1] in counts or not counts.keys() & _REVIEW_BROAD_TYPES):
            continue
        ranked.append((len(counts) == 1, -counts["note"], -len(notes), key))

    mixed: list[dict[str, Any]] = []
    broad: list[dict[str, Any]] = []
    covered: set[frozenset[str]] = set()
    for single_type, _, _, group in sorted(ranked):
        bucket = broad if single_type else mixed
        if len(bucket) == _REVIEW_LIMIT:
            continue
        notes = groups[group]
        paths = frozenset(notes)
        if paths in covered:
            continue
        covered.add(paths)
        examples: dict[str, str] = {}
        eligible: list[str] = []
        for name in sorted(notes):
            if len(name) <= 240 and name.isprintable():
                examples.setdefault(notes[name], name)
                if len(eligible) < 3:
                    eligible.append(name)
        counts = Counter(notes.values())
        bucket.append({
            "term": group[1],
            "count": len(notes),
            "types": sorted(counts.items(), key=lambda item: (-item[1], item[0]))[:5],
            "examples": list(dict.fromkeys([*examples.values(), *eligible]))[:3],
        })
    # Reserve a quarter for patterns hidden inside a single catch-all category.
    mixed_limit = _REVIEW_LIMIT - min(len(broad), _REVIEW_LIMIT // 4)
    return (mixed[:mixed_limit] + broad)[:_REVIEW_LIMIT]


def format_json(entries: list[Entry], hops: list[int] | None = None) -> str:
    def item(e: Entry, hop: int | None) -> dict:
        d: dict[str, Any] = {
            "path": e.path_key,
            "workspace": e.workspace,
            "type": e.type,
            "title": e.title,
            "tags": e.tags,
            "aliases": e.aliases,
            "related": e.related,
            "updated": e.updated,
        }
        if hop is not None:
            d["hop"] = hop
        return d

    if hops is None:
        data = [item(e, None) for e in entries]
    else:
        data = [item(e, h) for h, e in zip(hops, entries)]
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


def _vault_relative_ref(repo_rel: str) -> str:
    """"memory-vault/personal/People/Mo.md" -> "personal/People/Mo"."""
    inner = repo_rel
    if inner.startswith("memory-vault/"):
        inner = inner[len("memory-vault/"):]
    for suffix in _MD_SUFFIXES:
        if inner.lower().endswith(suffix):
            return inner[: -len(suffix)]
    return inner


def _index_link(repo_rel: str) -> str:
    """Render one INDEX.md entry as a real relative markdown link.

    This was a backticked non-link purely to keep INDEX.md out of Obsidian's
    graph view. Now that markdown links are the vault's dialect, a real link is
    what makes the index navigable in the file viewer, on GitHub, and to any OKF
    consumer — which is what OKF's `index.md` progressive disclosure is for.
    Still not a Ciaobot node: `scan_vault` skips generated files, so the
    god-node the backticks guarded against cannot come back.

    The label keeps the full vault-relative path: the path is what tells two
    notes with the same stem apart. INDEX.md sits at the vault root, so the destination is
    simply "./" + that path.
    """
    inner = _vault_relative_ref(repo_rel)
    return f"[{inner}]({markdown_destination(f'./{inner}.md')})"


def format_md(entries: list[Entry]) -> str:
    # Group: workspace -> type -> entry
    grouped: dict[str, dict[str, list[Entry]]] = defaultdict(lambda: defaultdict(list))
    for e in entries:
        grouped[e.workspace][e.type or "uncategorized"].append(e)

    sections: list[str] = []
    for ws in sorted(grouped):
        sections.append(f"## {ws.capitalize()}")
        for t in sorted(grouped[ws].keys()):
            bucket = sorted(grouped[ws][t], key=lambda x: x.title.lower())
            sections.append(f"\n### {t or 'uncategorized'} ({len(bucket)})\n")
            for e in bucket:
                extras: list[str] = []
                if e.tags:
                    extras.append("tags: " + ", ".join(e.tags))
                if e.aliases:
                    extras.append("aliases: " + ", ".join(e.aliases))
                suffix = f" ({'; '.join(extras)})" if extras else ""
                sections.append(f"- {_index_link(e.path_key)}{suffix}")
            sections.append("")
    return "\n".join(sections).rstrip() + "\n"


def write_index_file(
    entries: list[Entry],
    dest: Path,
    *,
    replace_existing: bool = False,
    authorize: Callable[[], bool] | None = None,
    ownership_runtime: Path | None = None,
    registration_runtime: Path | None = None,
    registry_owner: Any | None = None,
) -> None:
    """Write the generated index with ordinary same-directory atomic replacement.

    A managed local root is trusted product state: the temporary file lives in
    the destination directory, so ``os.replace`` is atomic against a crash or
    an ordinary concurrent writer. A create-if-absent writer hard-links the
    same temp into place so an external index that appeared meanwhile is never
    overwritten.

    This is not an isolation boundary against a malicious same-UID process.
    Such a process can already write the vault and the index directly; the
    guarantee here is atomic publication for Ciao-owned local roots, not
    defence against the account that owns them.

    Callers classify ownership once before coming here. Connected, explicitly
    external and ambiguous roots never call this function; they use the
    private SQLite index and leave any Markdown INDEX untouched.
    """
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    # Link MEMORY.md only when it is actually there. A generated file must never
    # manufacture a permanent lint finding: an unconditional link would be a
    # standing `broken_markdown_links` entry (so `os-audit` exit 1 forever) in
    # every vault that has no root MEMORY.md.
    memory = (
        f"For curated priorities see [MEMORY]({markdown_destination('./MEMORY.md')}). "
        if (dest.parent / "MEMORY.md").is_file()
        else ""
    )
    header = (
        "<!-- generated by ciao vault-index, do not edit by hand -->\n"
        f"<!-- generated at {now} ({len(entries)} entries) -->\n\n"
        "# Vault Index\n\n"
        "Auto-generated table of contents derived from frontmatter. "
        f"{memory}"
        "For filtered queries run `ciao vault-index --help`.\n\n"
    )
    content = header + format_md(entries)
    destination = Path(dest)
    parent = destination.parent
    fd, temp_name = tempfile.mkstemp(
        prefix=".ciao-index-", suffix=".tmp", dir=parent,
    )
    temp = Path(temp_name)
    try:
        try:
            write_all(fd, content.encode("utf-8"))
            os.fsync(fd)
        finally:
            os.close(fd)
        def commit() -> None:
            if replace_existing:
                os.replace(temp, destination)
            else:
                # Atomic create-if-absent: linking never overwrites an index
                # that an external writer installed while the scan was running.
                os.link(temp, destination)
                os.unlink(temp)

        if authorize is not None and ownership_runtime is not None:
            from ciao.setup_marker import vault_index_ownership_lock

            # Registry precedes ownership everywhere both locks are held.
            if registration_runtime is not None:
                from ciao.workspaces import acquire_registry_at, registry_owner_scope

                own_owner = registry_owner is None
                owner = registry_owner or acquire_registry_at(
                    Path(registration_runtime), blocking=True
                )
                try:
                    with registry_owner_scope(owner):
                        with vault_index_ownership_lock(Path(ownership_runtime), exclusive=False):
                            if not authorize():
                                raise OSError(
                                    errno.EACCES,
                                    "index ownership changed before publication",
                                )
                            commit()
                finally:
                    if own_owner:
                        owner.close()
            else:
                with vault_index_ownership_lock(Path(ownership_runtime), exclusive=False):
                    if not authorize():
                        raise OSError(
                            errno.EACCES,
                            "index ownership changed before publication",
                        )
                    commit()
        else:
            commit()
        dir_fd = os.open(parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    finally:
        try:
            temp.unlink()
        except FileNotFoundError:
            pass


def scan_targets(
    targets: list[tuple[Path, str, Path]],
    *, connected: dict[str, list[Entry]] | None = None,
) -> tuple[list[Entry], dict[str, Path]]:
    """Scan several vaults into one entry list, plus rendered-path -> file map.

    Each target is ``(vault root, workspace stamp, rendered path prefix)``.
    Deliberately one scan per target rather than one walk over a common parent:
    ``related:`` links resolve inside a single scan, so scanning per root keeps a
    link from resolving across roots. That is the behaviour the graph already
    wanted — it drops cross-workspace edges — and here it comes for free instead
    of needing a filter.

    The map exists because rendered paths are no longer a fixed offset from one
    vault root, so a caller that needs the real file (to stat it, say) cannot
    reconstruct it by stripping a prefix.
    """
    merged: list[Entry] = []
    absolute: dict[str, Path] = {}
    prefixes: dict[str, Path] = {}
    for vault_root, workspace, prefix in targets:
        root = Path(vault_root)
        if connected is not None and workspace in connected:
            from dataclasses import replace

            scanned = [replace(entry, path=prefix / entry.path,
                               related=[(prefix / path).as_posix() for path in entry.related])
                       for entry in connected[workspace]]
        else:
            if not root.is_dir():
                continue
            scanned = scan_vault(root, workspace=workspace, path_prefix=prefix)
        prefixes[workspace] = Path(prefix)
        for entry in scanned:
            rendered = entry.path_key
            try:
                tail = entry.path.relative_to(prefix)
            except ValueError:
                tail = entry.path
            absolute[rendered] = root / tail
        merged.extend(scanned)
    _resolve_cross_workspace(merged, prefixes)
    return merged, absolute


def _build_workspace_index(
    entries: list[Entry], prefixes: dict[str, Path]
) -> dict[str, list[Path]]:
    """Entries keyed the way a cross-workspace ref spells them.

    A ref names the other half as ``work/People/Mira-Rossi-Acme`` — the
    workspace, then the path inside that workspace's vault. Neither of
    ``build_filename_index``'s keys is that shape: it strips the whole prefix,
    workspace segment included, because within one root the segment is not part
    of any ref. So this keys by ``<workspace>/<vault-relative>`` and by
    ``<workspace>/<stem>``.
    """
    idx: dict[str, list[Path]] = defaultdict(list)
    for e in entries:
        if not e.workspace:
            continue
        inside = _strip_prefix(e.path, prefixes.get(e.workspace, VAULT_RENDER_PREFIX))
        idx[f"{e.workspace}/{inside.with_suffix('').as_posix()}"].append(e.path)
        idx[f"{e.workspace}/{e.path.stem}"].append(e.path)
    return idx


def _resolve_cross_workspace(entries: list[Entry], prefixes: dict[str, Path]) -> None:
    """Sort each entry's unresolved refs into cross-workspace hits and misses.

    Runs after every root is scanned, which is the earliest point at which the
    two are distinguishable: inside one root's scan, "names another workspace"
    and "names nothing" look identical.
    """
    if len(prefixes) < 2:
        return
    idx = _build_workspace_index(entries, prefixes)
    workspaces = set(prefixes)
    owner = {e.path_key: e.workspace for e in entries}
    for e in entries:
        if not e.related_unresolved:
            continue
        external: list[str] = []
        still_missing: list[str] = []
        seen = {*e.related}
        for ref in e.related_unresolved:
            target = _resolve_workspace_ref(ref, e.workspace, idx, workspaces)
            if target is None or target.as_posix() == e.path_key:
                still_missing.append(ref)
                continue
            key = target.as_posix()
            if key in seen:
                continue
            seen.add(key)
            # A ref can name this root explicitly (`work/projects/x` written
            # inside work), which the in-root pass also fails to resolve because
            # its keys omit the workspace segment. That is an ordinary edge that
            # was being dropped, not a cross-workspace one — it belongs in
            # `related` so the graph draws it. Seven such refs exist on the live
            # vault, against seventeen genuinely crossing ones.
            if owner.get(key, "") == e.workspace:
                e.related.append(key)
            else:
                external.append(key)
        e.related_external = external
        e.related_unresolved = still_missing


def _resolve_workspace_ref(
    ref: str,
    workspace: str,
    idx: dict[str, list[Path]],
    workspaces: set[str],
) -> Path | None:
    """One ref, resolved against another workspace's notes.

    Two spellings occur. A prefixed ref (``work/People/X``) names its workspace
    outright. A pre-migration ref is unprefixed (``People/Oliver`` inside the
    work root), and after the split that can only mean another root — tried
    against each, and accepted only when exactly one has it, because guessing
    between two same-named notes is how a link lands on the wrong person.
    """
    value = ref.strip()
    if value.startswith("memory-vault/"):
        value = value[len("memory-vault/"):]
    if value.endswith(".md"):
        value = value[:-3]
    if not value:
        return None
    head = value.split("/", 1)[0]
    if head in workspaces:
        hits = idx.get(value)
        return hits[0] if hits else None
    others = sorted(name for name in workspaces if name and name != workspace)
    found = [hit for name in others for hit in idx.get(f"{name}/{value}", [])]
    return found[0] if len(found) == 1 else None


def vocabulary_report(
    entries: list[Entry], *, registry: EntityTypeRegistry | None = None
) -> dict[str, Any]:
    """Summarize the vocabulary actually in use across ``entries``.

    ``types`` counts canonical values; ``type_drift`` maps each non-canonical
    value to its alias target (``""`` when there is none) and the paths using
    it. Tags are counted with the workspaces they appear in, so a work-flavoured
    tag isn't offered to a personal chat as an established choice.

    ``registry``, when given, is the closed set a note is judged against: a
    category the owner added is canonical, its aliases are not drift, and its
    id is not an unused type. It is keyword-only and optional because an entry
    carries a rendered path and not a vault, so there is nothing to load the
    registry from here — a caller that has one passes it, and a caller with no
    vault in hand (a pure unit seam) keeps the shipped tables.
    """
    types: dict[str, int] = defaultdict(int)
    drift: dict[str, dict[str, Any]] = {}
    tags: dict[str, int] = defaultdict(int)
    tag_workspaces: dict[str, set[str]] = defaultdict(set)
    canonical_types = CANONICAL_TYPES if registry is None else registry.canonical_types()

    for entry in entries:
        raw = (entry.type or "").strip()
        if raw:
            canonical = canonical_type(raw, registry=registry)
            if canonical == raw:
                types[raw] += 1
            else:
                record = drift.setdefault(
                    raw, {"suggested": canonical, "paths": []}
                )
                record["paths"].append(entry.path_key)
        # A tag repeated within one note's frontmatter list is the same note
        # using it, not independent usage: one note with
        # `tags: [research, research, research]` must not inflate the count to
        # three or turn a repeated typo into a non-singleton. Count each tag at
        # most once per note.
        for tag in dict.fromkeys(entry.tags):
            tags[tag] += 1
            tag_workspaces[tag].add(entry.workspace)

    for record in drift.values():
        record["paths"].sort()
    return {
        "types": dict(sorted(types.items())),
        "type_drift": dict(sorted(drift.items())),
        "tags": dict(sorted(tags.items())),
        "tag_workspaces": {
            tag: sorted(names) for tag, names in sorted(tag_workspaces.items())
        },
        "unused_canonical_types": sorted(canonical_types - set(types)),
    }


def format_vocabulary(
    entries: list[Entry], *, registry: EntityTypeRegistry | None = None
) -> str:
    """Render the vocabulary as the agent-facing `VOCABULARY.md` body.

    Types are a closed set, so they are listed with counts and any drift is
    called out with its target. Tags stay open, so they are stratified by use:
    an established tag should be reused, a one-off is a merge candidate or a
    typo. Advice for tags, enforcement for types.

    ``registry`` is the same optional view :func:`vocabulary_report` takes, and
    it has to be threaded to both: the report counts against one closed set and
    the list below is rendered from another, and a file whose Types section
    omitted a category the drift section had already resolved to it would
    recommend a rename into a type the file does not offer.
    """
    report = vocabulary_report(entries, registry=registry)
    tags: dict[str, int] = report["tags"]
    workspaces: dict[str, list[str]] = report["tag_workspaces"]
    canonical_types = CANONICAL_TYPES if registry is None else registry.canonical_types()
    lines: list[str] = []
    established = DEFAULT_PROMOTION_THRESHOLD

    lines.append("## Types (canonical — choose one of these)\n")
    for name in sorted(canonical_types):
        count = report["types"].get(name, 0)
        lines.append(f"- `{name}` ({count})")

    if report["type_drift"]:
        lines.append("\n## Types (drift — not canonical, rename these)\n")
        for name, record in report["type_drift"].items():
            target = record["suggested"] or "no canonical equivalent — decide"
            lines.append(f"- `{name}` → `{target}`")
            for path in record["paths"]:
                lines.append(f"  - {path}")

    def _tier(title: str, hint: str, keep) -> None:
        picked = sorted(tag for tag, count in tags.items() if keep(count))
        if not picked:
            return
        lines.append(f"\n## {title}\n")
        lines.append(f"{hint}\n")
        for tag in picked:
            where = ", ".join(workspaces.get(tag, []))
            suffix = f" — {where}" if where else ""
            lines.append(f"- `{tag}` ({tags[tag]}){suffix}")

    _tier(
        "Tags (established)",
        f"{established} or more uses. Prefer one of these over inventing a new tag.",
        lambda count: count >= established,
    )
    _tier(
        "Tags (emerging)",
        f"Two to {established - 1} uses. Reuse when it fits; these are becoming "
        "conventions.",
        lambda count: 2 <= count < established,
    )
    _tier(
        "Tags (candidates)",
        "Used once — a merge candidate or a typo, not yet a convention.",
        lambda count: count == 1,
    )
    return "\n".join(lines).rstrip() + "\n"


def entity_types_section(registry: EntityTypeRegistry) -> str:
    """The vault's categories, as a `## Categories` block for VOCABULARY.md.

    The file the memory-writing agent reads before it writes frontmatter, so it names
    the categories the vault is *configured* with — which is not the same list
    as the types its notes happen to use, and is the one a reader needs in order
    to know what a new category would be called. One line per enabled entry:
    the `type:` value first (that is what a note carries), then the label, the
    folder it infers and what the category is for. A disabled entry is left out
    rather than struck through: it is not a `type:` any note should take.

    Deterministic, like the rest of this file: entries in registry order (stock
    order, then the user's own additions) and no timestamp, so a rebuild that
    changed nothing dirties nothing in git.
    """
    lines = [
        "## Categories\n",
        "The categories this vault is configured with, from `entity-types.yaml` "
        "in the vault root. A note's `type:` is one of the ids below.\n",
    ]
    for entry in registry.entries():
        if not entry.enabled:
            continue
        line = f"- `{entry.id}` ({entry.label})"
        if entry.folder:
            line += f" → {entry.folder}"
        if entry.description:
            line += f" — {entry.description}"
        lines.append(line)
    return "\n".join(lines) + "\n"


def write_vocabulary_file(
    entries: list[Entry], dest: Path, *, registry: EntityTypeRegistry | None = None
) -> None:
    """Write `VOCABULARY.md`.

    Deliberately carries no generated-at timestamp, unlike ``INDEX.md``: this
    file is read before the agent writes frontmatter, and a
    timestamp would dirty it in git on every rebuild even when the vocabulary
    itself never moved.

    *registry*, when given, is the vault's category list, and it drives the
    whole file: the `## Categories` section above the type census, and the
    census and drift below it. One registry, one list of types — a Categories
    section naming a category the Types list did not offer, or counting against
    a different closed set than the drift beside it, would hand the agent two
    vocabularies. It is a keyword argument defaulting to ``None`` so every
    existing caller — the CLI's ``--write``, and the writers the memory pass
    makes — renders byte-for-byte what it rendered before,
    which is what keeps the registry's adoption a separate, reviewable change.
    """
    header = (
        "<!-- generated by ciao vault-index, do not edit by hand -->\n\n"
        "# Vault Vocabulary\n\n"
        "The categories this vault already uses. Pick `type:` from the "
        "canonical list — it is a closed set. Prefer an existing tag over a new "
        "one; when a new tag is genuinely needed, use `namespace/value` form "
        "(e.g. `project/active`, `product/barcode-capture`).\n\n"
    )
    sections = [format_vocabulary(entries, registry=registry)]
    if registry is not None:
        sections.insert(0, entity_types_section(registry))
    dest.write_text(header + "\n".join(sections), encoding="utf-8", newline="")


def ensure_vocabulary_file(vault_root: Path) -> Path | None:
    """Write ``VOCABULARY.md`` for *vault_root* only when the file is missing.

    Setup calls this so a new workspace can type its first note: the memory pass
    reads the Categories section of this file, and before the first vault index
    run there is no file to read. The body is what ``vault-index --write`` would
    produce for the same vault (same registry, same scan). Missing-only because a
    rerun of setup must not rescan a large adopted vault, and the weekly
    ``--write`` keeps an existing file current. Returns the path when it wrote the
    file, ``None`` when one was already there.
    """
    dest = vault_root / "VOCABULARY.md"
    if dest.exists():
        return None
    registry = load_entity_types(vault_root)
    entries = scan_vault(vault_root, registry=registry)
    write_vocabulary_file(entries, dest, registry=registry)
    return dest


# ---- CLI -------------------------------------------------------------------


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--workspace", default="all")
    p.add_argument(
        "--vault-root",
        type=Path,
        default=None,
        help="Vault root. Defaults to CIAO_VAULT_ROOT or ./memory-vault.",
    )
    p.add_argument("--type", dest="types", action="append", default=[])
    p.add_argument("--tag", dest="tags", action="append", default=[])
    p.add_argument("--name", default=None)
    p.add_argument("--related-to", dest="related_to", default=None,
                   help="List direct neighbors of the given entry path.")
    p.add_argument("--neighbors", default=None,
                   help="Walk the graph from the given entry up to --depth hops.")
    p.add_argument("--depth", type=int, default=2)
    p.add_argument("--format", choices=["tsv", "md", "json", "category-review"], default="tsv")
    p.add_argument("--write", action="store_true",
                   help="Regenerate memory-vault/INDEX.md (ignores other filters).")
    ownership = p.add_mutually_exclusive_group()
    ownership.add_argument(
        "--claim-ownership", action="store_true",
        help="Record that Ciao owns this vault's INDEX.md, then exit.",
    )
    ownership.add_argument(
        "--declare-external", action="store_true",
        help="Record that this vault's INDEX.md is externally owned, then exit.",
    )
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    if args.write and args.vault_root is None:
        refused = refuse_conflicting_vault_write()
        if refused is not None:
            return refused
    from ciao.config import configured_connected_workspace, configured_runtime_root, installed_workspace_env
    from ciao.fts_search import ConnectedRegistration, ConnectedWorkspaceChanged

    runtime = configured_runtime_root(os.environ)
    registration = ConnectedRegistration.capture(runtime)
    vault_root = (args.vault_root or default_vault_root()).resolve()
    if args.claim_ownership or args.declare_external:
        from ciao.setup_marker import record_vault_index_ownership

        owner = "ciao" if args.claim_ownership else "external"
        record_vault_index_ownership(runtime, vault_root, owner=owner)
        print(f"recorded {owner} ownership for {vault_root / 'INDEX.md'}", file=sys.stderr)
        return 0

    def refresh_done(rows: list[Entry]) -> int:
        if args.format == "category-review":
            selected = filter_entries(rows, workspace=args.workspace, types=args.types,
                                      tags=args.tags, name=args.name)
            print(json.dumps(category_review(selected), ensure_ascii=False))
        return 0

    connected = configured_connected_workspace(os.environ, vault_root)
    try:
        registration.verify()
    except ConnectedWorkspaceChanged as exc:
        print(str(exc), file=sys.stderr)
        return 1
    if connected:
        vault_root = connected.root
        from ciao.fts_search import ConnectedIndexBusy, lookup_connected_entries

        base = Path(installed_workspace_env(os.environ).get("CIAO_WORKSPACE") or runtime.parent).resolve()
        try:
            entries = lookup_connected_entries(vault_root, connected.name, runtime, base,
                                               refresh=args.write, source_roots=connected.source_roots,
                                               registration=registration, vault_base=connected.vault_base, link=connected.link)
        except (ConnectedIndexBusy, ConnectedWorkspaceChanged) as exc:
            print(str(exc), file=sys.stderr)
            return 1
        if args.write:
            print(f"Updated local index for {connected.name} ({len(entries)} entries)", file=sys.stderr)
            return refresh_done(entries)
    else:
        registry = load_entity_types(vault_root)
        entries = scan_vault(vault_root, registry=registry, strict=args.write)

    if args.write:
        dest = vault_root / "INDEX.md"

        explicit_target = args.vault_root is not None

        def may_publish() -> bool:
            from ciao.config import (
                INDEX_OWNERSHIP_AMBIGUOUS,
                INDEX_OWNERSHIP_CIAO,
                configured_vault_index_ownership,
            )

            decision = configured_vault_index_ownership(os.environ, vault_root)
            return decision == INDEX_OWNERSHIP_CIAO or (
                explicit_target and decision == INDEX_OWNERSHIP_AMBIGUOUS
            )

        replace_existing = may_publish()
        if not replace_existing:
            from ciao.fts_search import lookup_connected_entries

            base = Path(
                installed_workspace_env(os.environ).get("CIAO_WORKSPACE")
                or runtime.parent
            ).resolve()
            workspace_name = str(
                os.environ.get("CIAO_ACTIVE_WORKSPACE") or "personal"
            )
            try:
                entries = lookup_connected_entries(
                    vault_root, workspace_name, runtime, base,
                    refresh=True, registration=registration,
                )
            except OSError as exc:
                print(str(exc), file=sys.stderr)
                return 1
            print(
                f"updated private index for {workspace_name} "
                f"({len(entries)} entries); preserved {dest}",
                file=sys.stderr,
            )
            return refresh_done(entries)

        write_index_file(
            entries,
            dest,
            replace_existing=replace_existing,
            authorize=may_publish,
            ownership_runtime=runtime,
            registration_runtime=runtime,
        )
        print(f"wrote {dest} ({len(entries)} entries)", file=sys.stderr)
        # Same parsed frontmatter, no extra I/O: the vocabulary is a second
        # rendering of the entries already in hand.
        vocabulary = vault_root / "VOCABULARY.md"
        write_vocabulary_file(entries, vocabulary, registry=registry)
        drift = vocabulary_report(entries, registry=registry)["type_drift"]
        print(
            f"wrote {vocabulary} ({len(drift)} non-canonical type"
            f"{'' if len(drift) == 1 else 's'})",
            file=sys.stderr,
        )
        return refresh_done(entries)

    reference = args.related_to or args.neighbors
    if reference:
        path = Path(reference)
        if connected and path.is_absolute() and path.is_relative_to(vault_root):
            start = path.relative_to(vault_root).as_posix()
        else:
            start = _normalize_path_arg(reference)
        hopped = neighbors(entries, start, depth=1 if args.related_to else args.depth)
    else:
        hopped = None

    if hopped is not None:
        # Apply filters on top of graph walk results
        filtered = filter_entries(
            [e for _, e in hopped],
            workspace=args.workspace,
            types=args.types,
            tags=args.tags,
            name=args.name,
        )
        # Preserve hop metadata only for entries that survived filtering
        kept_paths = {e.path_key for e in filtered}
        hop_pairs = [(h, e) for h, e in hopped if e.path_key in kept_paths]
        ents = [e for _, e in hop_pairs]
        hops = [h for h, _ in hop_pairs]
    else:
        ents = filter_entries(
            entries,
            workspace=args.workspace,
            types=args.types,
            tags=args.tags,
            name=args.name,
        )
        hops = None

    if args.format == "category-review":
        print(json.dumps(category_review(ents), ensure_ascii=False))
    elif args.format == "tsv":
        sys.stdout.write(format_tsv(ents, include_hops=hops))
    elif args.format == "json":
        sys.stdout.write(format_json(ents, hops=hops))
    else:  # md
        sys.stdout.write(format_md(ents))
    return 0


if __name__ == "__main__":
    sys.exit(main())
