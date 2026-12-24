"""The needs-you action contract: what a chat's transient action may carry.

A chat action is a card the engine or the agent puts in front of the user when
something needs them: an MCP server wants a sign-in, a command has to be run in
the user's own terminal. It is transient and held in memory only: a restart, an archive, a new session, a handover or a
dismissal ends it, and it never reaches the chat registry.

This module is the *text and shape* half and it is deliberately pure: it
validates params per kind, computes the dedupe key, builds the payload and
bounds free text. It knows nothing about chats, events, persistence or the wire.

Params are validated per kind. A refusal carries a closed reason from
:data:`ChatActionErrorReason` and never echoes the rejected value, because a
sign-in URL or a command can carry a credential. Ids are random per new action.
"""

from __future__ import annotations

import json
import re
import secrets
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Literal, get_args
from urllib.parse import urlsplit

from ciao.execution_modes import MODE_RANK

ActionKind = Literal[
    "command",
    "permission_mode",
    "device_code",
    "system_setting",
    "restart",
    "limit",
    "request_input",
    "provider_settings",
    "mail_draft_handoff",
]
ActionState = Literal["open", "working", "waiting", "done", "failed"]
ActionOrigin = Literal["engine", "agent"]

ACTION_KINDS: tuple[str, ...] = get_args(ActionKind)

#: The kinds an agent may raise with `chat_needs_action`. `limit` is the
#: engine's own and is never agent-raisable.
AGENT_ACTION_KINDS: frozenset[str] = frozenset(
    {"command", "permission_mode", "device_code", "system_setting", "restart"}
)

ChatActionErrorReason = Literal[
    "invalid_kind",          # not one of ACTION_KINDS
    "unsupported_kind",      # a known kind with no validator/handler registered yet
    "invalid_type",          # a param value (or the body) has the wrong type
    "invalid_encoding",      # E1 command: not valid UTF-8 text
    "missing_param", "unknown_param",   # unknown_param also covers an engine-only key raised by the agent
    "invalid_param",         # the generic bad value: a str outside a kind's closed set (provider, mode, setting, reason, tool, ...)
    "empty",                 # E1 command: empty after normalization
    "too_long", "invalid_characters", "invalid_url",
    "invalid_body",          # a start body the kind does not accept (E1 command steps)
    "invalid_state",         # start/continue in the wrong state
    "dismissed",             # the user previously declined this command
    "not_local",             # J: a host-only start from a non-loopback caller
]

#: Free-text bounds.
_SESSION_ID_MAX = 64
_NOTE_MAX = 200
_ERROR_MAX = 300

#: The id is an identifier, not a credential: 16 random bytes (128 bits).
_ACTION_ID_BYTES = 16


class ChatActionError(ValueError):
    """A typed refusal from the chat-action contract.

    ``reason`` is one of :data:`ChatActionErrorReason`. The message is the
    reason and nothing else, so the rejected value never reaches a log line.
    """

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


@dataclass(frozen=True, slots=True)
class InputChoice:
    id: str
    label: str


@dataclass(frozen=True, slots=True)
class InputField:
    id: str
    label: str
    kind: str
    required: bool
    choices: tuple[InputChoice, ...] = ()
    minimum: int = 0
    maximum: int = 0


@dataclass(frozen=True, slots=True)
class InputRequest:
    question: str
    fields: tuple[InputField, ...]


@dataclass(frozen=True, slots=True)
class MailDraft:
    from_account: str
    to: tuple[str, ...]
    cc: tuple[str, ...]
    bcc: tuple[str, ...]
    subject: str
    body: str
    attachments: tuple[str, ...]


def _mail_text(value: object, limit: int, *, body: bool = False) -> str:
    if not isinstance(value, str):
        raise ChatActionError("invalid_type")
    try:
        if len(value.encode("utf-8")) > limit:
            raise ChatActionError("too_long")
    except UnicodeEncodeError:
        raise ChatActionError("invalid_encoding") from None
    if body:
        value = value.replace("\r\n", "\n")
    if any(not c.isprintable() and not (body and c == "\n") for c in value):
        raise ChatActionError("invalid_characters")
    if not value.strip():
        raise ChatActionError("empty")
    return value


_MAILBOX = re.compile(
    r"[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*"
    r"@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+"
    r"[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?"
)


def validate_mail_draft(raw: object) -> MailDraft:
    """Validate a closed transient draft; refusals never include draft content."""
    if not isinstance(raw, dict):
        raise ChatActionError("invalid_type")
    if set(raw) - {"from_account", "to", "cc", "bcc", "subject", "body", "attachments"}:
        raise ChatActionError("unknown_param")
    if not {"from_account", "to", "subject", "body"} <= set(raw):
        raise ChatActionError("missing_param")

    def mailbox(value: object) -> str:
        text = _mail_text(value, 254)
        if _MAILBOX.fullmatch(text) is None:
            raise ChatActionError("invalid_param")
        return text

    def recipients(name: str) -> tuple[str, ...]:
        values = raw.get(name, [])
        if not isinstance(values, list):
            raise ChatActionError("invalid_type")
        if len(values) > 20:
            raise ChatActionError("too_long")
        return tuple(mailbox(value) for value in values)

    sender = mailbox(raw["from_account"])
    to, cc, bcc = recipients("to"), recipients("cc"), recipients("bcc")
    if not to:
        raise ChatActionError("missing_param")
    if len(to) + len(cc) + len(bcc) > 20:
        raise ChatActionError("too_long")
    names = raw.get("attachments", [])
    if not isinstance(names, list):
        raise ChatActionError("invalid_type")
    if len(names) > 10:
        raise ChatActionError("too_long")
    attachments = tuple(_mail_text(name, 255) for name in names)
    if any(name in (".", "..") or "/" in name or "\\" in name for name in attachments):
        raise ChatActionError("invalid_param")
    return MailDraft(sender, to, cc, bcc, _mail_text(raw["subject"], 256),
                     _mail_text(raw["body"], 12000, body=True), attachments)


def _input_id(value: object) -> str:
    if not isinstance(value, str) or re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value) is None:
        raise ChatActionError("invalid_param")
    return value


def _input_label(value: object, limit: int) -> str:
    result = _printable_text(value, limit=limit)
    if not result:
        raise ChatActionError("missing_param")
    return result


def validate_input_request(question: object, fields: object) -> InputRequest:
    """Copy and validate a closed, bounded form without retaining caller objects."""
    try:
        encoded = json.dumps({"question": question, "fields": fields}, ensure_ascii=False).encode("utf-8")
    except (TypeError, ValueError, UnicodeError, RecursionError):
        raise ChatActionError("invalid_type") from None
    if len(encoded) > 32768:
        raise ChatActionError("too_long")
    title = _input_label(question, 512)
    if not isinstance(fields, list) or not 1 <= len(fields) <= 8:
        raise ChatActionError("invalid_param")
    result: list[InputField] = []
    ids: set[str] = set()
    for raw in fields:
        if not isinstance(raw, dict):
            raise ChatActionError("invalid_type")
        kind = raw.get("kind")
        if kind not in ("single", "multi", "text"):
            raise ChatActionError("invalid_param")
        allowed = {"id", "label", "kind", "required"}
        if kind != "text":
            allowed.add("choices")
        if kind == "multi":
            allowed.update({"min", "max"})
        if set(raw) - allowed:
            raise ChatActionError("unknown_param")
        field_id = _input_id(raw.get("id"))
        if field_id in ids:
            raise ChatActionError("invalid_param")
        ids.add(field_id)
        label = _input_label(raw.get("label"), 256)
        required = raw.get("required")
        if not isinstance(required, bool):
            raise ChatActionError("invalid_type")
        choices: list[InputChoice] = []
        if kind != "text":
            raw_choices = raw.get("choices")
            if not isinstance(raw_choices, list) or not 2 <= len(raw_choices) <= 12:
                raise ChatActionError("invalid_param")
            choice_ids: set[str] = set()
            for choice in raw_choices:
                if not isinstance(choice, dict) or set(choice) != {"id", "label"}:
                    raise ChatActionError("invalid_param")
                choice_id = _input_id(choice["id"])
                if choice_id in choice_ids:
                    raise ChatActionError("invalid_param")
                choice_ids.add(choice_id)
                choices.append(InputChoice(choice_id, _input_label(choice["label"], 256)))
        minimum = raw.get("min", 1 if required else 0) if kind == "multi" else 0
        maximum = raw.get("max", len(choices)) if kind == "multi" else 0
        if type(minimum) is not int or type(maximum) is not int:
            raise ChatActionError("invalid_type")
        if not (0 <= minimum <= maximum <= len(choices)) or (kind == "multi" and required and minimum < 1):
            raise ChatActionError("invalid_param")
        result.append(InputField(field_id, label, kind, required, tuple(choices), minimum, maximum))
    return InputRequest(title, tuple(result))


def validate_input_answers(request: InputRequest, answers: object) -> dict[str, object]:
    """Validate and normalize answers; refusals never include user content."""
    if not isinstance(answers, dict):
        raise ChatActionError("invalid_type")
    if set(answers) - {field.id for field in request.fields}:
        raise ChatActionError("unknown_param")
    result: dict[str, object] = {}
    for field in request.fields:
        value = answers.get(field.id)
        if value is None and field.id not in answers:
            if field.required or (field.kind == "multi" and field.minimum):
                raise ChatActionError("missing_param")
            continue
        if field.kind == "text":
            text = _printable_text(value, limit=2000)
            if not text:
                if field.required:
                    raise ChatActionError("missing_param")
                continue
            result[field.id] = text
        elif field.kind == "single":
            if value == "" and not field.required:
                continue
            if not isinstance(value, str) or value not in {choice.id for choice in field.choices}:
                raise ChatActionError("invalid_param")
            result[field.id] = value
        else:
            if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
                raise ChatActionError("invalid_type")
            selected = set(value)
            if len(selected) != len(value) or not selected <= {choice.id for choice in field.choices}:
                raise ChatActionError("invalid_param")
            if not field.minimum <= len(selected) <= field.maximum:
                raise ChatActionError("invalid_param")
            if selected:
                result[field.id] = [choice.id for choice in field.choices if choice.id in selected]
    return result


@dataclass(frozen=True, slots=True)
class ChatAction:
    id: str
    kind: ActionKind
    origin: ActionOrigin
    state: ActionState
    params: Mapping[str, str]
    error: str = ""
    created_at: float = 0.0
    input_request: InputRequest | None = None
    revision: str = ""
    mail_draft: MailDraft | None = None


def _text(
    raw: Mapping[str, object],
    name: str,
    *,
    required: bool,
    limit: int,
) -> str | None:
    """Return the stripped text of ``raw[name]``, or ``None`` when an optional value is absent or empty."""
    if name not in raw:
        if required:
            raise ChatActionError("missing_param")
        return None
    value = raw[name]
    if not isinstance(value, str):
        raise ChatActionError("invalid_type")
    if len(value) > limit:
        raise ChatActionError("too_long")
    if not all(character.isprintable() for character in value):
        raise ChatActionError("invalid_characters")
    stripped = value.strip()
    if len(stripped) > limit:
        raise ChatActionError("too_long")
    if not stripped:
        if required:
            raise ChatActionError("missing_param")
        return None
    return stripped


#: The helper terminal's id for a device-code sign-in: the engine writes it, never the agent.
_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


#: The largest command accepted, in UTF-8 bytes, before and after
#: normalization: a command is a snippet, not a file.
COMMAND_MAX_BYTES = 4096
#: Besides printable text, a command may hold a line feed, a tab, and a
#: carriage return (normalized to a line feed).
_COMMAND_CONTROL_CHARACTERS = frozenset("\n\r\t")


def normalize_command(command: object) -> str:
    """Validate a model-written shell command and return the text a card may hold.

    CRLF and a bare CR become LF and the outer whitespace is stripped, so two
    spellings of the same command are the same command. The bound is counted
    in UTF-8 bytes, before and after normalization. Every other control or
    invisible character (C0/C1, DEL, ESC, bidi and format characters, line and
    paragraph separators) is refused: it would change what the user runs
    without changing what the card shows, and ESC could close the bracketed
    paste the PWA types the command in. A refusal is a closed reason and never
    quotes the text, which can carry a credential.
    """
    if not isinstance(command, str):
        raise ChatActionError("invalid_type")
    try:
        raw = command.encode("utf-8")
    except UnicodeEncodeError:
        # A lone surrogate: the text has no UTF-8 form, so it cannot be
        # copied into a shell or stored as bytes.
        raise ChatActionError("invalid_encoding") from None
    if len(raw) > COMMAND_MAX_BYTES:
        raise ChatActionError("too_long")
    for character in command:
        if character in _COMMAND_CONTROL_CHARACTERS:
            continue
        if not character.isprintable():
            # C0 and C1 controls, DEL, and every invisible or
            # direction-changing character (Bidi controls, format
            # characters, line and paragraph separators).
            raise ChatActionError("invalid_characters")
    normalized = command.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not normalized:
        raise ChatActionError("empty")
    if len(normalized.encode("utf-8")) > COMMAND_MAX_BYTES:
        raise ChatActionError("too_long")
    return normalized


def _validate_command(raw: Mapping[str, object]) -> dict[str, str]:
    """The `command` kind: a shell command the user reviews, then runs.

    The text is model-authored. The shared text contract refuses every
    control character (ESC included), so a command can never close a
    bracketed paste early when the PWA types it. A refusal names a reason
    and never the text.
    """
    if set(raw) - {"command", "note"}:
        raise ChatActionError("unknown_param")
    params = {"command": normalize_command(raw.get("command"))}
    if raw.get("note") is not None:
        params["note"] = normalize_note(raw["note"])
    return params


#: The restart reasons: a changed setting, or a staged update. Ciaobot has no
#: MCP restart: an MCP change is picked up by the `chat_reload` tool.
RESTART_REASONS: tuple[str, ...] = ("config", "update")


def _validate_restart(raw: Mapping[str, object]) -> dict[str, str]:
    """The `restart` kind: a card that points at the Settings control that restarts or updates."""
    if set(raw) - {"reason", "note"}:
        raise ChatActionError("unknown_param")
    if "reason" not in raw:
        raise ChatActionError("missing_param")
    reason = raw["reason"]
    if not isinstance(reason, str):
        raise ChatActionError("invalid_type")
    if reason not in RESTART_REASONS:
        raise ChatActionError("invalid_param")
    params = {"reason": reason}
    if raw.get("note") is not None:
        params["note"] = normalize_note(raw["note"])
    return params


def _validate_permission_mode(raw: Mapping[str, object]) -> dict[str, str]:
    """The `permission_mode` kind: a mode the user approves for this chat.

    The mode is a closed set (``MODE_RANK``). The PWA's ``manual`` is refused:
    an agent asks for ``normal``. The key is the kind alone, so one request
    is open per chat and a re-raise replaces it.
    """
    if set(raw) - {"mode", "note"}:
        raise ChatActionError("unknown_param")
    if "mode" not in raw:
        raise ChatActionError("missing_param")
    mode = raw["mode"]
    if not isinstance(mode, str):
        raise ChatActionError("invalid_type")
    if mode not in MODE_RANK:
        raise ChatActionError("invalid_param")
    params = {"mode": mode}
    if raw.get("note") is not None:
        params["note"] = normalize_note(raw["note"])
    return params


#: The macOS privacy panes a `system_setting` card may open. Each maps to a constant URL in the runtime.
SYSTEM_SETTINGS: tuple[str, ...] = (
    "full_disk_access", "calendars", "contacts", "reminders", "photos",
    "screen_recording", "accessibility", "automation", "camera", "microphone",
)


def _validate_system_setting(raw: Mapping[str, object]) -> dict[str, str]:
    """The `system_setting` kind: a macOS Privacy & Security pane, by name from a closed set."""
    if set(raw) - {"setting", "note"}:
        raise ChatActionError("unknown_param")
    if "setting" not in raw:
        raise ChatActionError("missing_param")
    setting = raw["setting"]
    if not isinstance(setting, str):
        raise ChatActionError("invalid_type")
    if setting not in SYSTEM_SETTINGS:  # exact case, no strip
        raise ChatActionError("invalid_param")
    params = {"setting": setting}
    if raw.get("note") is not None:
        params["note"] = normalize_note(raw["note"])
    return params


#: The device-code tools the card may sign in (a closed set; exact match).
_DEVICE_TOOLS = ("gh", "az")
_DEVICE_CODE_RE = re.compile(r"^[A-Z0-9-]{4,16}$")
_DEVICE_URL_MAX = 200


def _validate_device_code(raw: Mapping[str, object]) -> dict[str, str]:
    """The `device_code` kind: a CLI sign-in the user finishes on any device.

    ``tool`` is a closed set; the command and its arguments come from the
    engine's table, never from here. The engine-only keys are checked too,
    because ``update_action`` revalidates the merged params.
    """
    if set(raw) - {"tool", "note", "session_id", "code", "url", "entered"}:
        raise ChatActionError("unknown_param")
    if "tool" not in raw:
        raise ChatActionError("missing_param")
    tool = raw["tool"]
    if not isinstance(tool, str):
        raise ChatActionError("invalid_type")
    if tool not in _DEVICE_TOOLS:
        raise ChatActionError("invalid_param")
    params = {"tool": tool}
    if raw.get("note") is not None:
        params["note"] = normalize_note(raw["note"])
    session_id = _text(raw, "session_id", required=False, limit=_SESSION_ID_MAX)
    if session_id is not None:
        if not _SESSION_ID_RE.match(session_id):
            raise ChatActionError("invalid_param")
        params["session_id"] = session_id
    code = _text(raw, "code", required=False, limit=16)
    if code is not None:
        if not _DEVICE_CODE_RE.match(code):
            raise ChatActionError("invalid_param")
        params["code"] = code
    url = _text(raw, "url", required=False, limit=_DEVICE_URL_MAX)
    if url is not None:
        parts = urlsplit(url)
        if parts.scheme != "https" or not parts.netloc:
            raise ChatActionError("invalid_url")
        params["url"] = url
    entered = _text(raw, "entered", required=False, limit=1)
    if entered is not None:
        if entered != "1":
            raise ChatActionError("invalid_param")
        params["entered"] = entered
    return params


_VALIDATORS: dict[str, Callable[[Mapping[str, object]], dict[str, str]]] = {
    "command": _validate_command,
    "restart": _validate_restart,
    "permission_mode": _validate_permission_mode,
    "system_setting": _validate_system_setting,
    "device_code": _validate_device_code,
}
_KEY_PARAMS: dict[str, tuple[str, ...]] = {
    "system_setting": ("setting",),
    "device_code": ("tool",),
}

#: Params only the engine writes (through ``update_action``). The kind's
#: validator accepts them; an agent raise may never carry them.
ENGINE_ONLY_PARAMS: dict[str, frozenset[str]] = {
    "device_code": frozenset({"session_id", "code", "url", "entered"}),
}


def check_agent_params(kind: str, raw: Mapping[str, object]) -> None:
    """Refuse an agent raise that carries an engine-only param."""
    if set(raw) & ENGINE_ONLY_PARAMS.get(kind, frozenset()):
        raise ChatActionError("unknown_param")


def new_action_id() -> str:
    """A fresh random action id, never a counter."""
    return secrets.token_hex(_ACTION_ID_BYTES)


def validate_params(kind: str, raw: Mapping[str, object]) -> dict[str, str]:
    """Validate and normalize ``raw`` for ``kind``. Refuses before any state changes."""
    if kind not in ACTION_KINDS:
        raise ChatActionError("invalid_kind")
    validator = _VALIDATORS.get(kind)
    if validator is None:
        raise ChatActionError("unsupported_kind")
    return validator(raw)


def action_key(kind: str, params: Mapping[str, str]) -> str:
    """The dedupe key: the kind plus its key params, or the kind alone."""
    names = _KEY_PARAMS.get(kind, ())
    return ":".join([kind, *(params[name] for name in names)])


def action_dismissal_key(kind: str, params: Mapping[str, str]) -> str:
    """Remember the exact command without changing the single command slot."""
    if kind == "command":
        return f"command:{params['command']}"
    return action_key(kind, params)


def action_payload(action: ChatAction) -> dict[str, object]:
    """The wire shape of one action. A fresh dict and a fresh params dict."""
    payload: dict[str, object] = {
        "id": action.id,
        "kind": action.kind,
        "origin": action.origin,
        "state": action.state,
        "params": dict(action.params),
        "error": action.error,
        "created_at": action.created_at,
    }
    if action.input_request is not None:
        fields: list[dict[str, object]] = []
        for field in action.input_request.fields:
            item: dict[str, object] = {
                "id": field.id, "label": field.label, "kind": field.kind, "required": field.required,
            }
            if field.kind != "text":
                item["choices"] = [{"id": c.id, "label": c.label} for c in field.choices]
            if field.kind == "multi":
                item["min"] = field.minimum
                item["max"] = field.maximum
            fields.append(item)
        payload["input"] = {"question": action.input_request.question, "fields": fields}
        payload["revision"] = action.revision
    if action.mail_draft is not None:
        draft = action.mail_draft
        payload["draft"] = {
            "from_account": draft.from_account, "to": list(draft.to),
            "cc": list(draft.cc), "bcc": list(draft.bcc), "subject": draft.subject,
            "body": draft.body, "attachments": list(draft.attachments),
        }
        payload["revision"] = action.revision
    return payload


def _printable_text(text: object, *, limit: int) -> str:
    """Return ``text`` stripped, refusing non-text, invisible characters and overlong values."""
    if not isinstance(text, str):
        raise ChatActionError("invalid_type")
    if not all(character.isprintable() for character in text):
        raise ChatActionError("invalid_characters")
    stripped = text.strip()
    if len(stripped) > limit:
        raise ChatActionError("too_long")
    return stripped


def normalize_note(text: object) -> str:
    """A short user-visible note: empty is fine, otherwise printable and at most 200 characters."""
    return _printable_text(text, limit=_NOTE_MAX)


def normalize_error(text: str) -> str:
    """The first non-empty line of a failure message, printable and short.

    An error is one line on a card. Non-printable characters are dropped, runs of
    whitespace collapse, and anything longer than 300 characters is cut to 299
    characters plus an ellipsis.
    """
    first = next((line for line in text.splitlines() if line.strip()), "")
    printable = "".join(character for character in first if character.isprintable())
    collapsed = " ".join(printable.split())
    if len(collapsed) > _ERROR_MAX:
        return collapsed[: _ERROR_MAX - 1] + "…"
    return collapsed
