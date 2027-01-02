"""Public MCP vocabulary. Resolve to exactly one guarded operation before dispatch."""
from __future__ import annotations

from typing import Any

from mcp import types

from ciao.chat_actions import AGENT_ACTION_KINDS


def _verbs(domain: str, verbs: str) -> dict[str, str]:
    return {verb: f"{domain}_{verb}" for verb in verbs.split()}


# Keep the selector explicit: never accept an operation name from a nested argument.
_DOMAINS = {
    "chat": {
        "list": "chats_list",
        **_verbs("chat", "get create update send follow_up interaction suggest_replies suggest_archive dismiss_archive_suggestion archive continue stop handover reload retry delete"),
    },
    "task": {
        **_verbs("task", "list get create update delete delegate report add_update"),
        "link": "task_link_chat",
        "complete": "task_action",
        **dict.fromkeys(("stop", "resume", "retry", "detach"), "task_attempt_action"),
    },
    "project": {
        "list": "projects_list", "get": "project_get", "repo_candidates": "repo_candidates",
        **dict.fromkeys(("create", "update"), "project"),
        **dict.fromkeys(("complete", "delete"), "project_action"),
    },
    "artifact": _verbs("artifact", "list get create publish"),
    "schedule": {
        "list": "schedules_list", "draft": "schedule_draft",
        **dict.fromkeys(("preview", "create", "update"), "schedule"),
        **dict.fromkeys(("pause", "resume", "run", "delete"), "schedule_action"),
    },
    "loop": _verbs("loop", "list start stop"),
    "webhook": _verbs("webhook", "list create update rotate delete"),
    "memory": {
        "status": "memory_status", "ask": "memory_queue_question_ask",
        "get_question": "memory_queue_question_get",
        **dict.fromkeys(("add", "replace", "remove"), "memory_update"),
    },
    "vault": {
        "search": "vault_search", "create_note": "note_create", "related": "note_related",
        "brain_setup": "brain_setup", "brain_template": "brain_template", "brain_sync": "brain_sync",
        "brain_find": "brain_find",
        **{f"brain_{verb}": f"brain_{verb}" for verb in ("list", "create", "link", "scope", "unlink")},
    },
    "context": {
        "get": "context_get", "logs": "context_logs", "usage": "usage_stats", "workspaces": "workspaces_list",
    },
    "request_action": {
        **dict.fromkeys(sorted(AGENT_ACTION_KINDS), "chat_needs_action"),
        "provider_settings": "request_provider_settings",
    },
}
_GROUPED = {op for actions in _DOMAINS.values() for op in actions.values()}
_FORWARD_ACTION = {
    "task_action", "task_attempt_action", "project", "project_action", "schedule", "schedule_action", "memory_update",
}


def denied_operations(service: Any, claims: dict[str, Any]) -> set[str]:
    """Honor Claude workspace denials of either a domain or an individual operation."""
    if claims.get("provider") != "claude":
        return set()
    workspace = getattr(service.config, "workspace", None)
    settings = workspace(claims.get("workspace")) if workspace else None
    denied = getattr(settings, "disallowed_tools", None) or ()
    if "mcp__ciaobot" in denied:
        return set(service.operation_table)
    prefix = "mcp__ciaobot__"
    blocked: set[str] = set()
    for rule in denied:
        if rule.startswith(prefix):
            name = rule.removeprefix(prefix)
            if name in _DOMAINS:
                blocked.update(_DOMAINS[name].values())
            else:
                blocked.add(name)
    return blocked


def resolve_call(service: Any, name: str, arguments: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    actions = _DOMAINS.get(name)
    if actions is None:
        if name in _GROUPED or name not in service.operation_table:
            raise ValueError("Unknown tool")
        return name, arguments
    args = arguments.copy()
    action = args.pop("action", None)
    if not isinstance(action, str) or action not in actions:
        raise ValueError("Invalid action")
    op = actions[action]
    if op in _FORWARD_ACTION:
        args["action"] = action
    elif op == "chat_needs_action":
        if "kind" in args:
            raise ValueError("Invalid selector")
        args["kind"] = action
    elif op == "chat_retry" and "retry_action" in args:
        args["action"] = args.pop("retry_action")
    return op, args


def _merge_field(fields: dict[str, Any], key: str, field: dict[str, Any]) -> None:
    # The same field can be nullable for updates but required on creation.
    if key not in fields:
        fields[key] = field
    elif fields[key] != field:
        variants = []
        for schema in (fields[key], field):
            for item in schema.get("anyOf", [schema]):
                option = {k: v for k, v in item.items() if k not in ("title", "default")}
                if option not in variants:
                    variants.append(option)
        fields[key] = variants[0] if len(variants) == 1 else {"anyOf": variants}


def domain_tools(service: Any, *, claims: dict[str, Any] | None = None) -> list[types.Tool]:
    """Use a flat object for clients that reject root unions; validate per action at dispatch."""
    tools = []
    blocked = denied_operations(service, claims or {})
    for name, routes in _DOMAINS.items():
        actions = {verb: op for verb, op in routes.items() if op not in blocked}
        if not actions:
            continue
        fields: dict[str, Any] = {"action": {"type": "string", "enum": list(actions)}}
        required_by: dict[str, list[str]] = {}
        optional_by: dict[str, list[str]] = {}
        definitions: dict[str, Any] = {}
        descriptions = []
        hints = []
        for op in dict.fromkeys(actions.values()):
            tool = service.tool_for(service.operation_table[op])
            hints.append(tool.annotations)
            schema = tool.parameters
            for key, definition in schema.get("$defs", {}).items():
                if definitions.setdefault(key, definition) != definition:
                    raise ValueError("Conflicting schema definitions")
            params = []
            verbs = [verb for verb, target in actions.items() if target == op]
            for key, field in schema["properties"].items():
                if (key == "action" and op in _FORWARD_ACTION) or (key == "kind" and op == "chat_needs_action"):
                    continue
                public = "retry_action" if op == "chat_retry" and key == "action" else key
                required = key in schema.get("required", [])
                params.append(public if required else public + "?")
                (required_by if required else optional_by).setdefault(public, []).extend(verbs)
                # Defaults belong to the operation. A client filling them on a
                # different action can send invalid fields or overwrite data.
                _merge_field(fields, public, {k: v for k, v in field.items() if k not in ("title", "default")})
            descriptions.append(f"{'|'.join(verbs)}({', '.join(params)}): {tool.description}")
        for key, required_verbs in required_by.items():
            hint = f"Required for: {', '.join(required_verbs)}."
            if key in optional_by:
                hint += f" Optional for: {', '.join(optional_by[key])}."
            fields[key]["description"] = (hint + " Omit otherwise. " + fields[key].get("description", "")).strip()
        combined: dict[str, Any] = {
            "type": "object", "properties": fields, "required": ["action"], "additionalProperties": False,
        }
        if definitions:
            combined["$defs"] = definitions
        tools.append(types.Tool(
            name=name, input_schema=combined,
            description="Pass action and only its fields (? optional). Omit unused fields; never invent placeholders.\n"
            + "\n\n".join(descriptions),
            annotations=types.ToolAnnotations(
                read_only_hint=all(h.read_only_hint for h in hints),
                destructive_hint=any(h.destructive_hint for h in hints),
                idempotent_hint=all(h.idempotent_hint for h in hints),
                open_world_hint=any(h.open_world_hint for h in hints),
            ),
            _meta={"anthropic/alwaysLoad": True} if name == "request_action" else None,
        ))
    for op, operation in service.operation_table.items():
        if op not in _GROUPED and op not in blocked:
            tool = service.tool_for(operation)
            tools.append(types.Tool(
                name=op, description=tool.description, input_schema=tool.parameters, annotations=tool.annotations,
            ))
    return tools
