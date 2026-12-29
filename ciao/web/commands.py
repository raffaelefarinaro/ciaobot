"""Slash-command discovery for the PWA.

Scans project-level (``.claude/commands/``) and user-level
(``~/.claude/commands/``) markdown files and returns a small JSON list
the frontend can render as a picker.

Keeps the result shape flat so the Vue side can render without a schema
library: ``{name, description, argument_hint, source, path}``.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Iterable

import yaml
from markdown_it import MarkdownIt
from starlette.requests import Request
from starlette.responses import JSONResponse

from ciao import provider_registry
from ciao.care_report import list_vault_folder, read_vault_file
from ciao.frontmatter import split_frontmatter, unquote_scalar
from ciao.skills_inventory import build_skill_inventory
from ciao.web.memory_pass import is_memory_pass_chat, is_memory_pass_project
from ciao.workspaces import agent_root_for

logger = logging.getLogger(__name__)


_FRONTMATTER_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?", re.DOTALL)
_PROVIDER_SKILLS_TTL_SECONDS = 60.0
_provider_skills_cache: dict[str, tuple[float, tuple[str, ...]]] = {}


@dataclass(slots=True)
class Command:
    name: str
    description: str
    argument_hint: str
    source: str  # "project", "user", or "skill"
    path: str


@dataclass(frozen=True, slots=True)
class RepoSkillScope:
    workspace_root: Path
    provider: str
    repo: str
    project_id: str
    workspace_lifetime: str
    project_identity: int


def _parse_frontmatter(text: str) -> dict[str, str]:
    """Tiny YAML-ish frontmatter parser: `key: value` per line, no nesting."""
    match = _FRONTMATTER_RE.match(text)
    if not match:
        return {}
    result: dict[str, str] = {}
    for line in match.group(1).splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if ":" not in line:
            continue
        key, _, value = line.partition(":")
        result[key.strip()] = unquote_scalar(value)
    return result


def _iter_command_files(root: Path, source: str) -> Iterable[Command]:
    if not root.exists() or not root.is_dir():
        return
    for md_path in sorted(root.glob("*.md")):
        try:
            text = md_path.read_text(encoding="utf-8")
        except OSError:
            continue
        fm = _parse_frontmatter(text)
        name = md_path.stem
        yield Command(
            name=name,
            description=fm.get("description", "").strip(),
            argument_hint=fm.get("argument-hint", "").strip(),
            source=source,
            path=str(md_path),
        )


def list_commands(workspace_root: Path) -> list[Command]:
    """Merge project + user commands; project wins on name collision."""
    project = {c.name.casefold(): c for c in _iter_command_files(workspace_root / ".claude" / "commands", "project")}
    user = {c.name.casefold(): c for c in _iter_command_files(Path.home() / ".claude" / "commands", "user")}
    merged: dict[str, Command] = {}
    merged.update(user)
    merged.update(project)  # project overrides on collision
    return sorted(merged.values(), key=lambda c: c.name)


def _provider_command_dir(workspace_root: Path, provider: str) -> Path | None:
    """Native command directory a provider's own CLI loads, if it has one.

    Claude reads ``.claude/commands/`` (already the canonical Ciaobot source),
    and opencode reads ``.opencode/commands/``.
    """
    target = provider.strip().lower()
    if target == "opencode":
        return workspace_root / ".opencode" / "commands"
    if target == "claude":
        return workspace_root / ".claude" / "commands"
    return None


def list_provider_command_entries(workspace_root: Path, provider: str) -> list[Command]:
    """Commands the provider's own CLI loads from its native command dir."""
    root = _provider_command_dir(workspace_root, provider)
    if root is None:
        return []
    return list(_iter_command_files(root, "provider"))


def list_skill_entries(workspace_root: Path, provider: str = "") -> list[Command]:
    """Return skills installed for a provider in the slash-picker shape.

    The inventory accounts for native discovery and workspace manifests.
    Keep the picker limited to skills the selected provider can load.
    """
    target = provider.strip().lower()
    inventory = build_skill_inventory(workspace_root, include_content=False)
    entries: list[Command] = []
    for skill in inventory.get("skills", []):
        if not isinstance(skill, dict):
            continue
        targets = skill.get("installed_targets") or []
        if target and target not in targets:
            continue
        name = str(skill.get("name") or "").strip()
        if not name:
            continue
        entries.append(
            Command(
                name=name,
                description=str(skill.get("description") or "").strip(),
                argument_hint="",
                source="skill",
                path=str(skill.get("source") or ""),
            )
        )
    return sorted(entries, key=lambda item: item.name)


def _discover_provider_skill_names(provider: str) -> list[str]:
    """Use the same provider-owned skill discovery shown in Settings."""
    target = provider.strip().lower()
    now = time.monotonic()
    cached = _provider_skills_cache.get(target)
    if cached is not None and now - cached[0] < _PROVIDER_SKILLS_TTL_SECONDS:
        return list(cached[1])

    descriptor = provider_registry.get(target)
    names = descriptor.system_skills() if descriptor is not None else []

    normalized = tuple(sorted({str(name).strip() for name in names if str(name).strip()}))
    _provider_skills_cache[target] = (now, normalized)
    return list(normalized)


def list_provider_skill_entries(provider: str, names: Iterable[str]) -> list[Command]:
    """Render provider-owned skills in the slash-picker command shape."""
    target = provider.strip().lower()
    descriptor = provider_registry.get(target)
    provider_label = (
        descriptor.cli_label if descriptor is not None else (target or "provider")
    )
    entries = {
        str(name).strip(): Command(
            name=str(name).strip(),
            description=f"Loaded by {provider_label}",
            argument_hint="",
            source="skill",
            path=f"provider:{target}",
        )
        for name in names
        if str(name).strip()
    }
    return sorted(entries.values(), key=lambda item: item.name)


_REPO_NAME = r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}"
_REPO_TOKEN = re.compile(rf"(?<!\S)/({_REPO_NAME})(?=[,.;:!?)]?(?:\s|$))")
_TOKEN_MARK = "\ue000"
_MARKED_TOKEN = re.compile(rf"{_TOKEN_MARK}({_REPO_NAME}){_TOKEN_MARK}")
_REPO_SKILL_BYTES = 64 * 1024
_REPO_TURN_BYTES = 128 * 1024
_REPO_MAX_TOKENS = 32
_REFERENCE = re.compile(r"<(user-comment-reference|quoted-text|reference-source)>.*?(?:</\1>|\Z)", re.S)
_MARKDOWN = MarkdownIt("commonmark").disable(["entity", "escape"])


def _authored_tokens(prompt: str) -> Iterable[str]:
    """Check boundaries in the original message and prose eligibility per occurrence."""
    # Markdown splits `$repo`/pr into code and a text node starting with /pr.
    # Mark only genuine tokens before any split or removal can create a boundary.
    # Literal marks are never trusted; entity and escape decoding are disabled.
    if _TOKEN_MARK in prompt:
        return
    text, count = _REPO_TOKEN.subn(rf"{_TOKEN_MARK}\1{_TOKEN_MARK}", prompt)
    if not count:
        return
    text = _REFERENCE.sub("\n\n", text)
    text = re.split(r"(?m)^Attached files:\r?\n- ", text, maxsplit=1)[0]
    quoted = 0
    for block in _MARKDOWN.parse(text):
        if block.type == "blockquote_open":
            quoted += 1
        elif block.type == "blockquote_close":
            quoted -= 1
        elif not quoted and block.type == "inline":
            for token in block.children or ():
                if token.type == "text":
                    for match in _MARKED_TOKEN.finditer(token.content):
                        yield match[1].casefold()


def _repo_skill_metadata(raw: str) -> dict[str, str] | None:
    """Read scalar fields without constructing YAML objects or applying merges."""
    try:
        root = yaml.compose(raw, Loader=yaml.SafeLoader)
    except (yaml.YAMLError, ValueError, RecursionError):
        return None
    if root is None:
        return {}
    if not isinstance(root, yaml.MappingNode):
        return None
    fields: dict[str, str] = {}
    for key, value in root.value:
        if not isinstance(key, yaml.ScalarNode) or key.value == "<<":
            return None
        if key.value not in {"name", "description", "argument-hint", "user-invocable"}:
            continue
        if key.value in fields or not isinstance(value, yaml.ScalarNode):
            return None
        fields[key.value] = value.value
    if fields.get("user-invocable", "true").lower() != "true":
        return None
    return fields


def _repo_skills(repo: str, wanted: set[str] | None = None) -> Iterable[tuple[Command, str]]:
    """Read only immediate skills in the confirmed checkout, including on a relink.

    Walk from the filesystem anchor so even a replaced checkout or ancestor
    goes through the same no-follow checks as the skill itself.
    """
    root = Path(repo)
    if not root.is_absolute() or ".." in root.parts or root == root.parent:
        return
    anchor = Path(root.anchor)
    folder = (*root.parts[1:], "skills")
    try:
        names = sorted(list_vault_folder(anchor, folder))
    except (ValueError, OSError):
        return
    for name in names:
        if not re.fullmatch(_REPO_NAME, name) or (wanted is not None and name.casefold() not in wanted):
            continue
        parts = (*folder, name, "SKILL.md")
        try:
            status, raw, _ = read_vault_file(anchor, parts, limit=_REPO_SKILL_BYTES)
            if status != "ok":
                continue
            text = raw.decode("utf-8-sig").replace("\r\n", "\n")
        except (ValueError, OSError):
            continue
        frontmatter = split_frontmatter(text)
        if frontmatter is None and text.partition("\n")[0].rstrip() == "---":
            continue
        header, body = frontmatter or ("", text)
        fm = _repo_skill_metadata(header)
        if fm is None or fm.get("name", name) != name:
            continue
        body = body.strip()
        if body:
            yield Command(name, fm.get("description", ""), fm.get("argument-hint", ""),
                          "skill", str(anchor.joinpath(*parts))), body


def _local_entries(workspace_root: Path, provider: str) -> tuple[list[Command], list[Command], set[str]]:
    """Return commands and installed workspace skills ahead of repo and system skills.

    Commands merge the canonical Ciaobot commands (``.claude/commands/``) with
    the provider's own native command dir (e.g. ``.opencode/commands/``), so
    each provider's own slash entries surface in the picker too.
    """
    commands = list_commands(workspace_root)
    seen = {command.name.casefold() for command in commands}
    for command in list_provider_command_entries(workspace_root, provider):
        key = command.name.casefold()
        if key in seen:
            continue
        seen.add(key)
        commands.append(command)
    commands.sort(key=lambda item: item.name.casefold())

    skills: list[Command] = []
    for skill in list_skill_entries(workspace_root, provider):
        key = skill.name.casefold()
        if key in seen:
            continue
        seen.add(key)
        skills.append(skill)
    return commands, skills, seen


def list_picker_entries(workspace_root: Path, provider: str, repo: str = "") -> tuple[list[Command], list[Command]]:
    commands, skills, seen = _local_entries(workspace_root, provider)
    for skill in [
        *(entry for entry, _ in _repo_skills(repo)),
        *list_provider_skill_entries(provider, _discover_provider_skill_names(provider)),
    ]:
        if skill.name.casefold() not in seen:
            seen.add(skill.name.casefold())
            skills.append(skill)
    return commands, sorted(skills, key=lambda item: item.name.casefold())


_MAX_REPLY = 120
_MAX_DESCRIPTION = 256


def validate_reply_items(items: object, *, stored: bool = False) -> list[dict[str, str]]:
    """Never trim or rewrite a reply: what the person sees is what they send."""
    if not isinstance(items, list) or not 1 <= len(items) <= 3:
        raise ValueError("Expected one to three suggestions.")
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            raise ValueError("Invalid suggestion.")
        if set(item) == {"reply"}:
            value = item["reply"]
            if (not isinstance(value, str) or not 1 <= len(value) <= _MAX_REPLY
                    or value.strip() != value or not value.isprintable()
                    or re.search(r"(?:^|\s)/|[<>]|\u2800|\u3164|\uffa0", value)):
                raise ValueError("Expected plain reply text.")
        elif set(item) == ({"command", "description"} if stored else {"command"}):
            name = item["command"]
            if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", name):
                raise ValueError("Invalid command name.")
            value = "/" + name
            if stored:
                description = item["description"]
                if (not isinstance(description, str) or not description.strip() or not description.isprintable()
                        or len(description) > _MAX_DESCRIPTION):
                    raise ValueError("Invalid description.")
        else:
            raise ValueError("Expected reply or command.")
        if value.casefold() in seen:
            raise ValueError("Duplicate suggestion.")
        seen.add(value.casefold())
    return items


def stored_reply_suggestions(value: object) -> dict[str, Any] | None:
    if (isinstance(value, dict) and isinstance(value.get("revision"), str)
            and re.fullmatch(r"[0-9a-f]{32}", value["revision"])):
        try:
            return {"revision": value["revision"], "items": validate_reply_items(value.get("items"), stored=True)}
        except ValueError:
            pass
    return None


async def resolve_reply_items(scope: RepoSkillScope, items: list[dict[str, str]]) -> list[dict[str, str]]:
    if not any("command" in item for item in items):
        return items
    commands, skills = await asyncio.to_thread(list_picker_entries, scope.workspace_root, scope.provider, scope.repo)
    descriptions = {entry.name: entry.description for entry in (*commands, *skills)}
    resolved = []
    for item in items:
        if "command" in item:
            name = item["command"]
            if name not in descriptions:
                raise ValueError("Command unavailable.")
            item = {"command": name, "description": descriptions[name]}
        resolved.append(item)
    return validate_reply_items(resolved, stored=True)


def repo_skill_instructions(workspace_root: Path, provider: str, repo: str, prompts: tuple[str, ...]) -> str:
    """Resolve explicit tokens from the original message, never from expanded files."""
    tokens: dict[str, None] = {}
    for prompt in prompts:
        for name in _authored_tokens(prompt):
            tokens[name] = None
            if len(tokens) > _REPO_MAX_TOKENS:
                return ""
    if not tokens:
        return ""
    matches: dict[str, tuple[Command, str]] = {}
    for entry, body in _repo_skills(repo, set(tokens)):
        matches.setdefault(entry.name.casefold(), (entry, body))
    if not matches:
        return ""
    _, _, reserved = _local_entries(workspace_root, provider)
    header = "Apply these skills as requested in the message below:\n\n"
    footer = "User message:\n"
    remaining = _REPO_TURN_BYTES - len(header) - len(footer)
    blocks = []
    for key in tokens:
        if key in matches and key not in reserved:
            entry, body = matches[key]
            block = f"Linked repository skill /{entry.name} ({entry.path}):\n{body}\n\n"
            remaining -= len(block.encode())
            if remaining < 0:
                break
            blocks.append(block)
    if not blocks:
        return ""
    return header + "".join(blocks) + footer


def _picker_repo(request: Request) -> str:
    params = request.query_params
    chat_id, project_id = params.get("chat_id"), params.get("project_id")
    if not chat_id and not project_id:
        return ""
    state = request.app.state
    manager = state.project_chat_manager
    chat = manager.get_chat(chat_id) if chat_id else None
    if chat_id:
        if not chat or chat.archived or (project_id and project_id != chat.project_id):
            return ""
        project_id = chat.project_id
    project = manager.get_project(project_id)
    workspace = params.get("workspace") or state.config.primary_workspace()
    if (not project or project.workspace != workspace or not manager._is_known_workspace(workspace)
            or is_memory_pass_project(project)):
        return ""
    if chat and is_memory_pass_chat(chat, project):
        return ""
    return str(project.repo_path or "")


def _workspace_root(request: Request) -> Path:
    """Resolve the agent root for the picker's caller.

    ``config.workspace_root`` is the bare install root, which after the
    per-workspace re-rooting migration holds none of a workspace's own
    ``skills/`` — those moved to ``agent_root(name)``. The picker must match
    the root a chat's own provider CLI actually runs from
    (see ``ProjectChatService._agent_root_for_chat``), or workspace-local
    skills silently vanish from the slash picker.
    """
    config = request.app.state.config
    workspace = request.query_params.get("workspace", "") or config.primary_workspace()
    return agent_root_for(config, workspace)


async def list_commands_endpoint(request: Request) -> JSONResponse:
    """GET /api/commands — return available slash commands for the UI picker."""
    try:
        workspace_root = _workspace_root(request)
        provider = request.query_params.get("provider", "")
        if not provider_registry.is_enabled(request.app.state.config, provider):
            provider = ""
        repo = _picker_repo(request)
        commands, skills = await asyncio.to_thread(list_picker_entries, workspace_root, provider, repo)
        if repo and _picker_repo(request) != repo:
            return JSONResponse({"commands": [], "skills": []})
    except Exception:  # noqa: BLE001 — never 500 the picker
        logger.exception("listing commands failed")
        return JSONResponse({"commands": [], "skills": []})
    return JSONResponse({
        "commands": [asdict(command) for command in commands],
        "skills": [asdict(skill) for skill in skills],
    })
